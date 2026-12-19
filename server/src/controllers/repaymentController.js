// server/src/controllers/repaymentController.js
const prisma = require('../config/prismaClient');
const { getPagination, paginationMeta } = require('../utils/pagination');
const { repaymentAccessWhere, agentDenied } = require('../utils/access');
const { handlePrismaError, serializeRepayment, serializeLoan } = require('../utils/prismaErrors');
const { recordRepayment, allocateExistingRepayment } = require('../services/repaymentService');

const repaymentInclude = {
  loan: {
    include: {
      customer: {
        select: { id: true, fullName: true, phone: true, assignedAgentId: true },
      },
    },
  },
};

/**
 * GET /api/v1/repayments
 * Query: page, limit
 */
async function listRepayments(req, res) {
  try {
    const { page, limit, skip } = getPagination(req.query);
    const where = { ...repaymentAccessWhere(req.user) };

    const [repayments, total] = await Promise.all([
      prisma.repayment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { paymentDate: 'desc' },
        include: repaymentInclude,
      }),
      prisma.repayment.count({ where }),
    ]);

    return res.status(200).json({
      repayments: repayments.map(serializeRepayment),
      pagination: paginationMeta(page, limit, total),
    });
  } catch (err) {
    console.error('List repayments error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * GET /api/v1/repayments/:id
 */
async function getRepayment(req, res) {
  try {
    const repayment = await prisma.repayment.findUnique({
      where: { id: req.params.id },
      include: {
        ...repaymentInclude,
        allocations: {
          include: { installment: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!repayment) {
      return res.status(404).json({ message: 'Repayment not found.' });
    }

    if (agentDenied(repayment.loan.customer.assignedAgentId, req.user)) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    return res.status(200).json({ repayment: serializeRepayment(repayment) });
  } catch (err) {
    console.error('Get repayment error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * POST /api/v1/repayments
 * Body: { loanId, amount, paymentDate?, notes?, allocations?: [{ installmentId, amount }] }
 * Updates the loan's amountPaid, outstandingBalance, and status when fully paid.
 */
async function createRepayment(req, res) {
  try {
    const { loanId, amount, paymentDate, notes, allocations } = req.body;
    const result = await recordRepayment({
      loanId,
      amount,
      paymentDate,
      notes,
      allocations,
      user: req.user,
    });

    return res.status(201).json({
      repayment: serializeRepayment({ ...result.repayment, loan: result.loan }),
      loan: serializeLoan(result.loan),
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ message: err.message });
    }
    if (handlePrismaError(err, res)) return;
    console.error('Create repayment error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

/**
 * POST /api/v1/repayments/:id/allocations
 * Body: { allocations: [{ installmentId, amount }] } or { installmentId, amount }
 */
async function allocateRepayment(req, res) {
  try {
    const result = await allocateExistingRepayment({
      repaymentId: req.params.id,
      rawBody: req.body,
      user: req.user,
    });

    return res.status(201).json({
      repayment: serializeRepayment(result.repayment),
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ message: err.message });
    }
    if (handlePrismaError(err, res)) return;
    console.error('Allocate repayment error:', err);
    return res.status(500).json({ message: 'Internal server error.' });
  }
}

module.exports = {
  listRepayments,
  getRepayment,
  createRepayment,
  allocateRepayment,
};
