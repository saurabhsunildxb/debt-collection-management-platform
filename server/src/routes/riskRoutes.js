// server/src/routes/riskRoutes.js
'use strict';

const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const {
  getLoanRisk,
  getPortfolioRisk,
  getMlHealth,
} = require('../controllers/riskController');

router.use(authenticate);

router.get('/health', authorize('ADMIN', 'MANAGER'), getMlHealth);
router.get('/portfolio', authorize('ADMIN', 'MANAGER'), getPortfolioRisk);
router.get('/loans/:id', authorize('ADMIN', 'MANAGER', 'COLLECTION_AGENT'), getLoanRisk);

module.exports = router;
