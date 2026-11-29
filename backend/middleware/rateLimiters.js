const { ipKeyGenerator, rateLimit } = require('express-rate-limit');

const readPositiveInteger = (name, defaultValue) => {
  const rawValue = process.env[name];
  if (rawValue === undefined || rawValue === '') return defaultValue;

  const value = Number(rawValue);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
};

const keyGenerator = (req) => {
  const userId = req.user?._id;
  return userId ? `user:${userId}` : ipKeyGenerator(req.ip);
};

const createRateLimiter = (windowMs, limit, message) =>
  rateLimit({
    windowMs,
    limit,
    keyGenerator,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) =>
      res.status(429).json({ success: false, message }),
  });

const matchRateLimiter = createRateLimiter(
  readPositiveInteger('MATCH_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
  readPositiveInteger('MATCH_RATE_LIMIT_MAX', 20),
  'Too many matching requests. Please try again later.',
);

const jobSearchRateLimiter = createRateLimiter(
  readPositiveInteger('JOB_SEARCH_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
  readPositiveInteger('JOB_SEARCH_RATE_LIMIT_MAX', 60),
  'Too many job search requests. Please try again later.',
);

module.exports = { jobSearchRateLimiter, matchRateLimiter };
