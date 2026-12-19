// server/src/controllers/installmentController.js
const prisma = require('../config/prismaClient');
const {
  agentDenied,
  agentSelect,
  INSTALLMENT_STATUSES,
} = require('../utils/access');
const {
  handlePrismaError,
  serializeInstallment,
  serializeLoan,
} = require('../utils/prismaErrors');
const { applySchedule } = require('../services/scheduleService');
const { backfillSchedules } = require('../services/backfillService');

/**
 * GET /api/v1/loans/:id/installments
 * Optional query: status
 */
async function listLoanInstallments(req, res) {
  try {
    const loan = await prisma.loan.findUnique({
      where: { id: req.params.id },
      include: { customer: { select: { id: true, assignedAgentId: true } } },
    });

    if (!loan) {
      return res.status(404).json({ message: 'Loan not found.' });
    }

    if (agentDenied(loan.customer.assignedAgentId, req.user)) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    const where = { loanId: loan.id };
    if (req.query.status) {
      const status = String(req.query.status).toUpperCase();
      if (!INSTALLMENT_STATUSES.includes(status)) {
        return res.status(400).json({
          message: `Invalid status. Allowed values: ${INSTALLMENT_STATUSES.join(', ')}.`,
        });
      }
      where.status = status;
    }

    const installments = await prisma.installment.findMany({
      where,
      orderBy: { installmentNumber: 'asc' },
      include: {
        allocations: {
          include: {
            repayment: {
              select: { id: true, amount: true, paymentDate: true, notes: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    return res.status(200).json({
      installments: installments.map(serializeInstallment),
    });
  } catch (err) {
    console.error('List loan installments error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * GET /api/v1/loans/:id/installments/:installmentId
 * GET /api/v1/installments/:id
 */
async function getInstallment(req, res) {
  try {
    const installmentId = req.params.installmentId || req.params.id;
    const loanId = req.params.installmentId ? req.params.id : null;

    const installment = await prisma.installment.findUnique({
      where: { id: installmentId },
      include: {
        loan: {
          include: {
            customer: {
              select: { id: true, fullName: true, phone: true, assignedAgentId: true },
            },
          },
        },
        allocations: {
          include: {
            repayment: {
              select: { id: true, amount: true, paymentDate: true, notes: true, createdAt: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!installment || (loanId && installment.loanId !== loanId)) {
      return res.status(404).json({ message: 'Installment not found.' });
    }

    if (agentDenied(installment.loan.customer.assignedAgentId, req.user)) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    return res.status(200).json({
      installment: serializeInstallment(installment),
    });
  } catch (err) {
    console.error('Get installment error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * POST /api/v1/loans/:id/schedule
 */
async function generateSchedule(req, res) {
  try {
    const result = await applySchedule({
      loanId: req.params.id,
      payload: req.body,
      userId: req.user.id,
      mode: 'GENERATE',
    });

    return res.status(201).json({
      loan: serializeLoan(result.loan),
      installments: result.installments.map(serializeInstallment),
      scheduleHistory: result.history,
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ message: err.message });
    }
    if (handlePrismaError(err, res)) return;
    console.error('Generate schedule error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * PUT/PATCH /api/v1/loans/:id/schedule
 */
async function updateSchedule(req, res) {
  try {
    const result = await applySchedule({
      loanId: req.params.id,
      payload: req.body,
      userId: req.user.id,
      mode: 'UPDATE',
    });

    return res.status(200).json({
      loan: serializeLoan(result.loan),
      installments: result.installments.map(serializeInstallment),
      scheduleHistory: result.history,
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ message: err.message });
    }
    if (handlePrismaError(err, res)) return;
    console.error('Update schedule error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * GET /api/v1/loans/:id/schedule-history
 */
async function getScheduleHistory(req, res) {
  try {
    const loan = await prisma.loan.findUnique({
      where: { id: req.params.id },
      include: { customer: { select: { id: true, assignedAgentId: true } } },
    });

    if (!loan) {
      return res.status(404).json({ message: 'Loan not found.' });
    }

    if (agentDenied(loan.customer.assignedAgentId, req.user)) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    const scheduleHistory = await prisma.scheduleHistory.findMany({
      where: { loanId: loan.id },
      orderBy: { createdAt: 'desc' },
      include: {
        changedBy: { select: agentSelect },
      },
    });

    return res.status(200).json({ scheduleHistory });
  } catch (err) {
    console.error('Get schedule history error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * POST /api/v1/loans/backfill-schedules
 * Admin-only one-time backfill for eligible unscheduled loans.
 * Body: { dryRun?: boolean, loanIds?: string[] }
 */
async function backfillLoanSchedules(req, res) {
  try {
    const { dryRun = true, loanIds = null } = req.body || {};
    const summary = await backfillSchedules({
      dryRun: Boolean(dryRun),
      userId: req.user.id,
      loanIds: Array.isArray(loanIds) ? loanIds : null,
    });
    return res.status(200).json({ backfill: summary });
  } catch (err) {
    console.error('Backfill schedules error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

module.exports = {
  listLoanInstallments,
  getInstallment,
  generateSchedule,
  updateSchedule,
  getScheduleHistory,
  backfillLoanSchedules,
};
