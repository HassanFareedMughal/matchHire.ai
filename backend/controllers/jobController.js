const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { getJobsCached, checkCacheStatus } = require("../services/jobService");

// ---------------------------------------------------------------------------
// GET /api/jobs/status?keyword=...&location=...
// Returns cache/db/refresh status for a given keyword+location key
// ---------------------------------------------------------------------------
const statusJobs = async (req, res) => {
    const { keyword = "developer", location = "remote" } = req.query;

    try {
        const status = await checkCacheStatus(keyword, location);
        return res.status(200).json({ success: true, status });
    } catch (err) {
        console.error('statusJobs error:', err.message);
        return res.status(500).json({ success: false, message: 'Failed to check status.' });
    }
};

// ---------------------------------------------------------------------------
// GET /api/jobs?keyword=developer&location=remote
// Returns a flat list of jobs — checks Redis → MongoDB → JSearch API
// ---------------------------------------------------------------------------
const searchJobs = async (req, res) => {
    const { keyword = "developer", location = "remote" } = req.query;

    try {
        const jobs = await getJobsCached(keyword, location);

        if (jobs.length === 0) {
            return res.status(404).json({
                success: false,
                message: "No jobs found for the given keyword and location.",
            });
        }

        res.status(200).json({
            success: true,
            count: jobs.length,
            jobs: jobs.map((j) => ({
                title: j.title,
                company: j.company,
                location: j.location_str,
                applyLink: j.applyLink,
            })),
        });
    } catch (error) {
        console.error("searchJobs error:", error.message);
        res.status(500).json({
            success: false,
            message: "Failed to fetch jobs. Please try again later.",
        });
    }
};

// ---------------------------------------------------------------------------
// POST /api/match  (called by the match route)
// POST /api/jobs/smart-match  (also reachable via jobs route)
//
// 1. Fetch jobs via 3-tier cache (Redis → MongoDB → JSearch)
// 2. Send resume + job descriptions to Python AI matcher
// 3. Merge AI scores back with full job data
// 4. Return top matches sorted by score
// ---------------------------------------------------------------------------
const PYTHON_PROGRESS_PREFIX = "MATCH_PROGRESS:";
const PYTHON_PROGRESS_STAGES = new Set(["semantic_matching", "skill_scoring"]);

const emitPythonProgress = (line, onProgress) => {
    if (!line.startsWith(PYTHON_PROGRESS_PREFIX)) return;

    let event;
    try {
        event = JSON.parse(line.slice(PYTHON_PROGRESS_PREFIX.length));
    } catch (_) {
        return;
    }

    if (
        event &&
        PYTHON_PROGRESS_STAGES.has(event.stage) &&
        (event.status === "started" || event.status === "completed")
    ) {
        onProgress(event);
    }
};

const runPythonMatcher = (pythonExecutable, scriptPath, payload, onProgress, signal) =>
    new Promise((resolve, reject) => {
        const python = spawn(pythonExecutable, [scriptPath]);
        let outputData = "";
        let errorData = "";
        let stderrBuffer = "";
        let settled = false;

        const cleanup = () => {
            signal?.removeEventListener("abort", onAbort);
        };
        const fail = (error) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (python.exitCode === null && !python.killed) python.kill();
            reject(error);
        };
        const onAbort = () => {
            const error = new Error("Matching request was cancelled.");
            error.name = "AbortError";
            fail(error);
        };
        const consumeStderrLine = (line) => {
            emitPythonProgress(line.endsWith("\r") ? line.slice(0, -1) : line, onProgress);
        };

        python.stdout.on("data", (chunk) => { outputData += chunk.toString(); });
        python.stderr.on("data", (chunk) => {
            const text = chunk.toString();
            errorData += text;
            stderrBuffer += text;
            let newlineIndex = stderrBuffer.indexOf("\n");
            while (newlineIndex !== -1) {
                consumeStderrLine(stderrBuffer.slice(0, newlineIndex));
                stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
                newlineIndex = stderrBuffer.indexOf("\n");
            }
        });
        python.stdin.on("error", fail);
        python.on("error", fail);
        python.on("close", (exitCode) => {
            if (stderrBuffer) consumeStderrLine(stderrBuffer);
            if (settled) return;
            settled = true;
            cleanup();

            if (exitCode !== 0) {
                console.error("Python error:\n", errorData, "\nOutput:\n", outputData);
                reject(new Error("Python script exited with an error. Output: " + outputData));
                return;
            }

            try {
                resolve(JSON.parse(outputData));
            } catch (_) {
                reject(new Error("Could not parse Python output."));
            }
        });

        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            python.stdin.write(JSON.stringify(payload));
            python.stdin.end();
        } catch (error) {
            fail(error);
        }
    });

const executeSmartMatch = async (req, { onProgress = () => {}, signal } = {}) => {
    const { resume, keyword = "developer", location = "remote" } = req.body;

    if (!resume || resume.trim() === "") {
        return {
            status: 400,
            body: { success: false, message: "Please provide a 'resume' in the request body." },
        };
    }
    onProgress({ stage: "resume_received", status: "completed" });

    // ------------------------------------------------------------------
    // Step 1 — Get jobs from cache (Redis → MongoDB → JSearch API)
    // ------------------------------------------------------------------
    let jobs;
    onProgress({ stage: "retrieving_opportunities", status: "started" });
    try {
        jobs = await getJobsCached(keyword, location);
    } catch (error) {
        console.error("Job fetch error:", error.message);
        return {
            status: 500,
            body: { success: false, message: "Failed to fetch jobs. Please try again later." },
        };
    }
    if (signal?.aborted) {
        const error = new Error("Matching request was cancelled.");
        error.name = "AbortError";
        throw error;
    }
    onProgress({ stage: "retrieving_opportunities", status: "completed" });

    if (!jobs || jobs.length === 0) {
        return {
            status: 404,
            body: { success: false, message: "No jobs found for the given keyword and location." },
        };
    }

    // ------------------------------------------------------------------
    // Step 2 — Build the payload for Python (needs title + description)
    // ------------------------------------------------------------------
    // _idx is a numeric index added so Python can echo it back unchanged.
    // This lets us merge AI results back with full job data even when
    // multiple jobs share the same title (e.g. two "Software Engineer" listings).
    const jobsForPython = jobs.map((job, index) => ({
        _idx: index,
        jobId: job.jobId,
        title: job.title,
        description: job.description || "",
        applyLink: job.applyLink,
        company: job.company,
        location: job.location_str,
    }));

    // ------------------------------------------------------------------
    // Step 3 — Spawn Python matcher, send via stdin, read from stdout
    // ------------------------------------------------------------------
    const scriptPath = path.join(__dirname, "../../ai-engine/matcher.py");

    // Always prefer the project AI-engine virtual environment when it exists.
    // This prevents the backend from falling back to the incompatible global
    // Python installation that does not match the project's tested runtime.
    const venvPythonExecutable =
        process.platform === "win32"
            ? path.resolve(__dirname, "../../ai-engine/.venv/Scripts/python.exe")
            : path.resolve(__dirname, "../../ai-engine/.venv/bin/python");

    const pythonExecutable =
        fs.existsSync(venvPythonExecutable)
            ? venvPythonExecutable
            : (process.env.PYTHON_PATH || (process.platform === "win32" ? "py" : "python3"));

    let pythonResult;
    try {
        pythonResult = await runPythonMatcher(
            pythonExecutable,
            scriptPath,
            { resume, jobs: jobsForPython },
            onProgress,
            signal,
        );
    } catch (error) {
        if (error.name === "AbortError") throw error;
        return {
            status: 500,
            body: { success: false, message: error.message },
        };
    }

    if (pythonResult.error) {
        return {
            status: 500,
            body: { success: false, message: pythonResult.error },
        };
    }

    // ------------------------------------------------------------------
    // Step 4 — Merge AI scores back with the full job data
    // ------------------------------------------------------------------
    // Key the map by _idx (unique numeric index) instead of title.
    // This is safe even when multiple jobs share the same title string.
    const jobMap = {};
    jobsForPython.forEach((job) => { jobMap[job._idx] = job; });

    const mergedResults = pythonResult.map((match) => {
        const original = jobMap[match._idx] ?? {};
        const semanticSimilarity = match.semantic_similarity ?? null;
        const semanticError = match.semantic_error ?? null;
        const improvedScoreSource =
            match.improved_score_source ??
            (match.improved_score != null && semanticSimilarity == null
                ? "tfidf_fallback"
                : null);

        return {
            jobId: original.jobId || original.applyLink || `${original.title}|${original.company}|${original.location}`,
            title: match.title,
            company: original.company || "N/A",
            location: original.location || "N/A",
            description: original.description || "",
            applyLink: original.applyLink || "N/A",
            // Preserve existing baseline score (FYP-I)
            score: match.score,
            semantic_similarity: semanticSimilarity,
            semantic_error: semanticError,
            improved_score_source: improvedScoreSource,
            score_breakdown: {
                ...(match.score_breakdown || {}),
                semantic_similarity: semanticSimilarity,
                semantic_error: semanticError,
            },
            // FYP-II Phase 3: improved score and components (optional fields)
            baseline_score: match.baseline_score ?? match.score,
            improved_score: match.improved_score ?? null,
            improved_score_components: match.improved_score_components ?? null,
        };
    });

    return {
        status: 200,
        body: {
            success: true,
            count: mergedResults.length,
            matches: mergedResults,
            user: req.user ? { id: req.user._id, email: req.user.email } : null,
        },
    };
};

const smartMatch = async (req, res) => {
    const result = await executeSmartMatch(req);
    return res.status(result.status).json(result.body);
};

const writeSseEvent = (res, eventName, data) => {
    if (res.destroyed || res.writableEnded) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
};

const smartMatchStream = async (req, res) => {
    const abortController = new AbortController();
    let clientDisconnected = false;
    const onClose = () => {
        if (!res.writableEnded) {
            clientDisconnected = true;
            abortController.abort();
        }
    };

    res.once("close", onClose);
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    try {
        const result = await executeSmartMatch(req, {
            signal: abortController.signal,
            onProgress: (event) => writeSseEvent(res, "progress", event),
        });
        if (clientDisconnected) return;

        if (result.status === 200) {
            writeSseEvent(res, "result", result.body);
        } else {
            writeSseEvent(res, "error", result.body);
        }
    } catch (error) {
        if (!clientDisconnected) {
            console.error("smartMatchStream error:", error.message);
            writeSseEvent(res, "error", {
                message: error.message || "Matching failed. Please try again later.",
            });
        }
    } finally {
        res.removeListener("close", onClose);
        if (!clientDisconnected && !res.writableEnded) res.end();
    }
};

module.exports = { searchJobs, smartMatch, smartMatchStream, statusJobs };
