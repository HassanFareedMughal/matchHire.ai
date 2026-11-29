const jwt = require('jsonwebtoken');
const User = require('../models/User');

// Allow public requests, but never treat an invalid supplied token as anonymous.
const optionalAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (!authHeader) return next();
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Missing or invalid Authorization header.' });
  }
  const token = authHeader.split(' ')[1];
  const jwtSecret = process.env.JWT_SECRET;
  if (typeof jwtSecret !== 'string' || !jwtSecret.trim()) {
    console.error('JWT_SECRET is not configured.');
    return res.status(500).json({ success: false, message: 'Server misconfiguration.' });
  }
  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret);
  } catch {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }

  if (!decoded?.id) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }

  let user;
  try {
    user = await User.findById(decoded.id).select('-password');
  } catch {
    console.error('Authentication user lookup failed.');
    return res.status(500).json({ success: false, message: 'Authentication could not be verified.' });
  }
  if (!user) return res.status(401).json({ success: false, message: 'User not found.' });
  req.user = user;
  return next();
};

module.exports = optionalAuth;
