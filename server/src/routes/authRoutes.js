// server/src/routes/authRoutes.js
const express = require('express');
const router = express.Router();
const { login, getMe } = require('../controllers/authController');
const authenticate = require('../middleware/authenticate');

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = Number(process.env.AUTH_RATE_LIMIT_MAX || 30);
const loginAttempts = new Map();

function loginRateLimiter(req, res, next) {
  const key = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const entry = loginAttempts.get(key);

  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return next();
  }

  entry.count += 1;
  if (entry.count > LOGIN_MAX_ATTEMPTS) {
    return res.status(429).json({
      message: 'Too many login attempts. Please try again later.',
    });
  }

  return next();
}

// POST /api/v1/auth/login  — public (rate-limited)
router.post('/login', loginRateLimiter, login);

// GET /api/v1/auth/me  — protected
router.get('/me', authenticate, getMe);

router.clearLoginRateLimit = () => loginAttempts.clear();

module.exports = router;
