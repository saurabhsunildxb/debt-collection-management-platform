// server/src/controllers/riskController.js
'use strict';

const {
  predictLoanRisk,
  predictPortfolioRisk,
  checkMlServiceHealth,
} = require('../services/riskPredictionService');

/**
 * GET /api/v1/loans/:id/risk
 * GET /api/v1/risk/loans/:id
 */
async function getLoanRisk(req, res) {
  try {
    const result = await predictLoanRisk({
      loanId: req.params.id,
      user: req.user,
    });
    return res.status(200).json({ risk: result });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({
        message: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
    }
    console.error('Get loan risk error:', err.message);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * GET /api/v1/risk/portfolio
 * Query: limit (default 50, max 200)
 */
async function getPortfolioRisk(req, res) {
  try {
    const result = await predictPortfolioRisk({
      user: req.user,
      limit: req.query.limit,
    });
    return res.status(200).json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({
        message: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
    }
    console.error('Get portfolio risk error:', err.message);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * GET /api/v1/risk/health
 */
async function getMlHealth(req, res) {
  try {
    const health = await checkMlServiceHealth();
    const statusCode = health.ready ? 200 : 503;
    return res.status(statusCode).json({ mlService: health });
  } catch (err) {
    console.error('Get ML health error:', err.message);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

module.exports = {
  getLoanRisk,
  getPortfolioRisk,
  getMlHealth,
};
