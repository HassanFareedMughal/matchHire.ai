const express = require("express");
const router = express.Router();

const { smartMatch, smartMatchStream } = require("../controllers/jobController");
const optionalAuth = require('../middleware/optionalAuthMiddleware');
const { matchRateLimiter } = require('../middleware/rateLimiters');

// POST /api/match
router.post("/", optionalAuth, matchRateLimiter, smartMatch);

// POST /api/match/stream
router.post("/stream", optionalAuth, matchRateLimiter, smartMatchStream);

module.exports = router;
