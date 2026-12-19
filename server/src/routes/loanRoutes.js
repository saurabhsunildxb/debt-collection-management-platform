// server/src/routes/loanRoutes.js
const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const {
  listLoans,
  getLoan,
  createLoan,
  updateLoan,
  deleteLoan,
} = require('../controllers/loanController');
const {
  listLoanInstallments,
  getInstallment,
  generateSchedule,
  updateSchedule,
  getScheduleHistory,
  backfillLoanSchedules,
} = require('../controllers/installmentController');
const { getLoanRisk } = require('../controllers/riskController');

router.use(authenticate);

router.post('/backfill-schedules', authorize('ADMIN'), backfillLoanSchedules);
router.get('/', authorize('ADMIN', 'MANAGER', 'COLLECTION_AGENT'), listLoans);
router.get('/:id', authorize('ADMIN', 'MANAGER', 'COLLECTION_AGENT'), getLoan);
router.post('/', authorize('ADMIN', 'MANAGER'), createLoan);
router.patch('/:id', authorize('ADMIN', 'MANAGER'), updateLoan);
router.delete('/:id', authorize('ADMIN', 'MANAGER'), deleteLoan);

// Installment & Schedule routes
router.get('/:id/installments', authorize('ADMIN', 'MANAGER', 'COLLECTION_AGENT'), listLoanInstallments);
router.get('/:id/installments/:installmentId', authorize('ADMIN', 'MANAGER', 'COLLECTION_AGENT'), getInstallment);
router.post('/:id/schedule', authorize('ADMIN', 'MANAGER'), generateSchedule);
router.put('/:id/schedule', authorize('ADMIN', 'MANAGER'), updateSchedule);
router.patch('/:id/schedule', authorize('ADMIN', 'MANAGER'), updateSchedule);
router.get('/:id/schedule-history', authorize('ADMIN', 'MANAGER', 'COLLECTION_AGENT'), getScheduleHistory);
router.get('/:id/risk', authorize('ADMIN', 'MANAGER', 'COLLECTION_AGENT'), getLoanRisk);

module.exports = router;
