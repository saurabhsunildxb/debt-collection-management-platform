// server/src/routes/installmentRoutes.js
const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const { getInstallment } = require('../controllers/installmentController');

router.use(authenticate);

router.get('/:id', authorize('ADMIN', 'MANAGER', 'COLLECTION_AGENT'), getInstallment);

module.exports = router;
