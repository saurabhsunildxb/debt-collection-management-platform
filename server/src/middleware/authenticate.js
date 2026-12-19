// server/src/middleware/authenticate.js
const jwt = require('jsonwebtoken');
const prisma = require('../config/prismaClient');

/**
 * Middleware: Verifies the JWT Bearer token and checks live user status/role in DB.
 * On success, attaches req.user = { id, email, role } and calls next().
 * On failure, returns 401 or 403.
 */
async function authenticate(req, res, next) {
  const authHeader = req.headers['authorization'];

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'Authentication required. No token provided.' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: { id: true, email: true, role: true, isActive: true },
    });

    if (!user) {
      return res.status(401).json({ message: 'Invalid token. User no longer exists.' });
    }

    if (!user.isActive) {
      return res.status(403).json({ message: 'Your account has been deactivated. Contact an administrator.' });
    }

    req.user = { id: user.id, email: user.email, role: user.role };
    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Token expired. Please log in again.' });
    }
    if (err.name === 'JsonWebTokenError') {
      return res.status(401).json({ message: 'Invalid token.' });
    }
    console.error('Authentication error:', err.message);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

module.exports = authenticate;
