// server/src/services/repaymentService.js
const { Prisma } = require('@prisma/client');
const prisma = require('../config/prismaClient');
const { agentDenied } = require('../utils/access');
const { createHttpError } = require('./scheduleService');

function parsePositiveAmount(value, fieldName) {
  let dec;
  try {
    dec = new Prisma.Decimal(value);
  } catch {
    throw createHttpError(400, `${fieldName} must be a valid number.`);
  }
  if (!dec.isFinite() || dec.isNaN() || dec.lte(0)) {
    throw createHttpError(400, `${fieldName} must be greater than 0.`);
  }
  return dec;
}

function normalizeAllocations(rawAllocations) {
  if (!Array.isArray(rawAllocations) || rawAllocations.length === 0) {
    throw createHttpError(400, 'allocations must be a non-empty array.');
  }

  const seenInstallments = new Set();
  const normalized = [];

  for (let i = 0; i < rawAllocations.length; i += 1) {
    const entry = rawAllocations[i] || {};
    const installmentId = entry.installmentId;
    const rawAmount = entry.amount !== undefined ? entry.amount : entry.allocatedAmount;

    if (!installmentId || typeof installmentId !== 'string') {
      throw createHttpError(400, `allocations[${i}].installmentId is required.`);
    }

    if (seenInstallments.has(installmentId)) {
      throw createHttpError(400, `Duplicate installmentId in allocations: ${installmentId}.`);
    }
    seenInstallments.add(installmentId);

    if (rawAmount === undefined || rawAmount === null) {
      throw createHttpError(400, `allocations[${i}].amount is required.`);
    }

    const amountDecimal = parsePositiveAmount(rawAmount, `allocations[${i}].amount`);
    normalized.push({ installmentId, amountDecimal });
  }

  return normalized;
}

async function applyAllocationsInTx(tx, {
  loanId,
  repaymentId,
  maxAllocatableDecimal,
  normalizedAllocations,
  paidAtDate,
}) {
  const totalRequested = normalizedAllocations.reduce(
    (sum, item) => sum.add(item.amountDecimal),
    new Prisma.Decimal(0),
  );

  if (totalRequested.gt(maxAllocatableDecimal)) {
    throw createHttpError(
      400,
      'Total allocated amount exceeds available repayment amount.',
    );
  }

  const installmentIds = normalizedAllocations.map((a) => a.installmentId);

  const [installments, existingAllocations] = await Promise.all([
    tx.installment.findMany({
      where: {
        loanId,
        id: { in: installmentIds },
      },
    }),
    tx.repaymentAllocation.findMany({
      where: {
        repaymentId,
        installmentId: { in: installmentIds },
      },
    }),
  ]);

  if (installments.length !== installmentIds.length) {
    throw createHttpError(400, 'One or more installments do not belong to this loan.');
  }

  if (existingAllocations.length > 0) {
    throw createHttpError(
      409,
      'Repayment is already allocated to one or more of these installments.',
    );
  }

  const installmentMap = new Map(installments.map((inst) => [inst.id, inst]));
  const createdAllocations = [];

  for (const item of normalizedAllocations) {
    const inst = installmentMap.get(item.installmentId);
    const remainingBalance = inst.dueAmount.sub(inst.paidAmount);

    if (item.amountDecimal.gt(remainingBalance)) {
      throw createHttpError(
        400,
        `Allocated amount exceeds remaining balance for installment #${inst.installmentNumber}.`,
      );
    }

    const newPaidAmount = inst.paidAmount.add(item.amountDecimal);
    const isFullyPaid = newPaidAmount.gte(inst.dueAmount);
    const newStatus = isFullyPaid ? 'PAID' : 'PARTIALLY_PAID';
    const newPaidAt = isFullyPaid ? (paidAtDate || new Date()) : null;

    const allocation = await tx.repaymentAllocation.create({
      data: {
        repaymentId,
        installmentId: inst.id,
        allocatedAmount: item.amountDecimal,
      },
    });

    await tx.installment.update({
      where: { id: inst.id },
      data: {
        paidAmount: newPaidAmount,
        status: newStatus,
        paidAt: newPaidAt,
      },
    });

    createdAllocations.push(allocation);
  }

  return createdAllocations;
}

async function recordRepayment({
  loanId,
  amount,
  paymentDate,
  notes,
  allocations,
  user,
}) {
  if (!loanId || amount === undefined) {
    throw createHttpError(400, 'loanId and amount are required.');
  }

  const amountDecimal = parsePositiveAmount(amount, 'amount');

  let parsedPaymentDate;
  if (paymentDate !== undefined && paymentDate !== null && paymentDate !== '') {
    parsedPaymentDate = new Date(paymentDate);
    if (Number.isNaN(parsedPaymentDate.getTime())) {
      throw createHttpError(400, 'paymentDate must be a valid date.');
    }
  }

  const hasAllocations = allocations !== undefined && allocations !== null && !(Array.isArray(allocations) && allocations.length === 0);
  const normalizedAllocations = hasAllocations ? normalizeAllocations(allocations) : [];

  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`SELECT id FROM "Loan" WHERE id = ${loanId} FOR UPDATE`;
    if (!locked || locked.length === 0) {
      throw createHttpError(404, 'Loan not found.');
    }

    const loan = await tx.loan.findUnique({
      where: { id: loanId },
      include: { customer: true },
    });

    if (!loan) {
      throw createHttpError(404, 'Loan not found.');
    }

    if (agentDenied(loan.customer.assignedAgentId, user)) {
      throw createHttpError(403, 'Access denied.');
    }

    if (amountDecimal.gt(loan.outstandingBalance)) {
      throw createHttpError(400, 'Payment amount exceeds outstanding balance.');
    }

    const repayment = await tx.repayment.create({
      data: {
        loanId,
        amount: amountDecimal,
        paymentDate: parsedPaymentDate,
        notes: notes ? String(notes) : null,
      },
    });

    if (normalizedAllocations.length > 0) {
      await applyAllocationsInTx(tx, {
        loanId,
        repaymentId: repayment.id,
        maxAllocatableDecimal: amountDecimal,
        normalizedAllocations,
        paidAtDate: parsedPaymentDate || repayment.paymentDate,
      });
    }

    const newPaid = loan.amountPaid.add(amountDecimal);
    const newOutstanding = loan.outstandingBalance.sub(amountDecimal);
    const newStatus = newOutstanding.lte(0) ? 'CLOSED' : loan.status;

    const updatedLoan = await tx.loan.update({
      where: { id: loan.id },
      data: {
        amountPaid: newPaid,
        outstandingBalance: newOutstanding,
        status: newStatus,
      },
      include: {
        customer: {
          select: { id: true, fullName: true, phone: true, assignedAgentId: true },
        },
      },
    });

    const fullRepayment = await tx.repayment.findUnique({
      where: { id: repayment.id },
      include: {
        allocations: {
          include: { installment: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    return { repayment: fullRepayment, loan: updatedLoan };
  });
}

async function allocateExistingRepayment({ repaymentId, rawBody, user }) {
  const rawAllocations = Array.isArray(rawBody?.allocations)
    ? rawBody.allocations
    : rawBody?.installmentId
      ? [{ installmentId: rawBody.installmentId, amount: rawBody.amount ?? rawBody.allocatedAmount }]
      : null;

  const normalizedAllocations = normalizeAllocations(rawAllocations);

  return prisma.$transaction(async (tx) => {
    const repayment = await tx.repayment.findUnique({
      where: { id: repaymentId },
      include: {
        loan: { include: { customer: true } },
        allocations: true,
      },
    });

    if (!repayment) {
      throw createHttpError(404, 'Repayment not found.');
    }

    await tx.$queryRaw`SELECT id FROM "Loan" WHERE id = ${repayment.loanId} FOR UPDATE`;

    if (agentDenied(repayment.loan.customer.assignedAgentId, user)) {
      throw createHttpError(403, 'Access denied.');
    }

    const alreadyAllocated = repayment.allocations.reduce(
      (sum, a) => sum.add(a.allocatedAmount),
      new Prisma.Decimal(0),
    );
    const remainingRepayment = repayment.amount.sub(alreadyAllocated);

    if (remainingRepayment.lte(0)) {
      throw createHttpError(400, 'Repayment is already fully allocated.');
    }

    await applyAllocationsInTx(tx, {
      loanId: repayment.loanId,
      repaymentId: repayment.id,
      maxAllocatableDecimal: remainingRepayment,
      normalizedAllocations,
      paidAtDate: repayment.paymentDate,
    });

    const updatedRepayment = await tx.repayment.findUnique({
      where: { id: repayment.id },
      include: {
        loan: {
          include: {
            customer: {
              select: { id: true, fullName: true, phone: true, assignedAgentId: true },
            },
          },
        },
        allocations: {
          include: { installment: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    return { repayment: updatedRepayment };
  });
}

module.exports = {
  recordRepayment,
  allocateExistingRepayment,
  applyAllocationsInTx,
};
