const express = require("express");
const router = express.Router();

const { searchJobs, smartMatch } = require("../controllers/jobController");
const optionalAuth = require('../middleware/optionalAuthMiddleware');
const { jobSearchRateLimiter, matchRateLimiter } = require('../middleware/rateLimiters');

// GET /api/jobs?keyword=...&location=...
router.get("/", jobSearchRateLimiter, searchJobs);

// GET /api/jobs/status?keyword=...&location=...
router.get("/status", jobSearchRateLimiter, require("../controllers/jobController").statusJobs);

// POST /api/jobs/smart-match
router.post("/smart-match", optionalAuth, matchRateLimiter, smartMatch);

module.exports = router;
