// server/src/services/backfillService.js
'use strict';

const { Prisma } = require('@prisma/client');
const prisma = require('../config/prismaClient');
const { applySchedule } = require('./scheduleService');
const { applyAllocationsInTx } = require('./repaymentService');

const DAY_MS = 86_400_000;

function addMonthsUTC(date, months) {
  const targetMonth = date.getUTCMonth() + months;
  const targetYear = date.getUTCFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const daysInMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const day = Math.min(date.getUTCDate(), daysInMonth);
  return new Date(Date.UTC(targetYear, normalizedMonth, day));
}

function deriveBackfillSchedulePayload(loan) {
  const createdAt = new Date(loan.createdAt);
  const dueDate = new Date(loan.dueDate);

  if (Number.isNaN(createdAt.getTime()) || Number.isNaN(dueDate.getTime()) || dueDate <= createdAt) {
    const fallbackDate = !Number.isNaN(dueDate.getTime()) ? dueDate : addMonthsUTC(createdAt, 1);
    return {
      installmentFrequency: 'MONTHLY',
      installmentCount: 1,
      firstDueDate: fallbackDate.toISOString(),
      reason: 'One-time backfill of missing installment schedule',
    };
  }

  const approxMonths = Math.round((dueDate.getTime() - createdAt.getTime()) / (30.4375 * DAY_MS));
  const installmentCount = Math.max(1, Math.min(60, approxMonths));
  const firstDueDate = installmentCount === 1
    ? dueDate
    : addMonthsUTC(createdAt, 1);

  return {
    installmentFrequency: 'MONTHLY',
    installmentCount,
    firstDueDate: firstDueDate.toISOString(),
    reason: 'One-time backfill of missing installment schedule',
  };
}

function buildFifoAllocationsForRepayment(repayment, installmentState) {
  const alreadyAllocated = (repayment.allocations || []).reduce(
    (sum, a) => sum.add(a.allocatedAmount),
    new Prisma.Decimal(0),
  );
  let remainingRep = new Prisma.Decimal(repayment.amount).sub(alreadyAllocated);
  if (remainingRep.lte(0)) return [];

  const allocations = [];
  for (const inst of installmentState) {
    if (remainingRep.lte(0)) break;
    const instRemaining = inst.dueAmount.sub(inst.paidAmount);
    if (instRemaining.lte(0)) continue;

    const toAllocate = remainingRep.lte(instRemaining) ? remainingRep : instRemaining;
    allocations.push({
      installmentId: inst.id,
      amountDecimal: toAllocate,
    });
    inst.paidAmount = inst.paidAmount.add(toAllocate);
    remainingRep = remainingRep.sub(toAllocate);
  }

  return allocations;
}

async function allocateExistingRepaymentsForLoan(loanId, now = new Date()) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Loan" WHERE id = ${loanId} FOR UPDATE`;

    const installments = await tx.installment.findMany({
      where: { loanId },
      orderBy: { installmentNumber: 'asc' },
    });

    const repayments = await tx.repayment.findMany({
      where: { loanId },
      orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }],
      include: { allocations: true },
    });

    const instState = installments.map((inst) => ({
      id: inst.id,
      dueDate: inst.dueDate,
      dueAmount: new Prisma.Decimal(inst.dueAmount),
      paidAmount: new Prisma.Decimal(inst.paidAmount),
    }));

    let allocationsCreated = 0;

    for (const rep of repayments) {
      const normalizedAllocations = buildFifoAllocationsForRepayment(rep, instState);
      if (normalizedAllocations.length === 0) continue;

      const alreadyAllocated = (rep.allocations || []).reduce(
        (sum, a) => sum.add(a.allocatedAmount),
        new Prisma.Decimal(0),
      );
      const maxAllocatableDecimal = new Prisma.Decimal(rep.amount).sub(alreadyAllocated);

      const created = await applyAllocationsInTx(tx, {
        loanId,
        repaymentId: rep.id,
        maxAllocatableDecimal,
        normalizedAllocations,
        paidAtDate: rep.paymentDate,
      });
      allocationsCreated += created.length;
    }

    // Mark past-due completely unpaid installments as OVERDUE
    for (const inst of instState) {
      if (inst.paidAmount.eq(0) && inst.dueDate < now) {
        await tx.installment.update({
          where: { id: inst.id },
          data: { status: 'OVERDUE' },
        });
      }
    }

    return allocationsCreated;
  });
}

async function backfillSchedules({ dryRun = true, userId = null, loanIds = null } = {}) {
  const where = {
    ...(Array.isArray(loanIds) && loanIds.length > 0 ? { id: { in: loanIds } } : {}),
  };

  const loans = await prisma.loan.findMany({
    where,
    orderBy: { createdAt: 'asc' },
    include: {
      installments: { select: { id: true } },
      scheduleHistories: { select: { id: true } },
      repayments: {
        orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }],
        include: { allocations: true },
      },
    },
  });

  const summary = {
    dryRun: Boolean(dryRun),
    totalScanned: loans.length,
    eligibleCount: 0,
    backfilledCount: 0,
    skippedCount: 0,
    allocationsCreated: 0,
    skippedReasons: {},
    backfilledLoanIds: [],
    errors: [],
  };

  const skip = (reason) => {
    summary.skippedCount += 1;
    summary.skippedReasons[reason] = (summary.skippedReasons[reason] || 0) + 1;
  };

  for (const loan of loans) {
    if (loan.installments.length > 0 || loan.scheduleHistories.length > 0) {
      skip('ALREADY_SCHEDULED');
      continue;
    }
    if (loan.status === 'CLOSED' || new Prisma.Decimal(loan.outstandingBalance).lte(0)) {
      skip('CLOSED_OR_ZERO_BALANCE');
      continue;
    }
    const totalDec = new Prisma.Decimal(loan.totalAmount);
    if (totalDec.lte(0)) {
      skip('INVALID_TOTAL_AMOUNT');
      continue;
    }

    const totalRepayments = loan.repayments.reduce(
      (sum, r) => sum.add(r.amount),
      new Prisma.Decimal(0),
    );
    if (totalRepayments.gt(totalDec)) {
      skip('REPAYMENTS_EXCEED_TOTAL');
      continue;
    }

    summary.eligibleCount += 1;
    const payload = deriveBackfillSchedulePayload(loan);

    if (dryRun) {
      summary.backfilledLoanIds.push(loan.id);
      continue;
    }

    try {
      await applySchedule({
        loanId: loan.id,
        payload,
        userId,
        mode: 'GENERATE',
      });
      const allocCount = await allocateExistingRepaymentsForLoan(loan.id);
      summary.backfilledCount += 1;
      summary.allocationsCreated += allocCount;
      summary.backfilledLoanIds.push(loan.id);
    } catch (err) {
      if (err.status === 409) {
        skip('ALREADY_SCHEDULED');
      } else {
        summary.errors.push({ loanId: loan.id, message: err.message });
      }
    }
  }

  return summary;
}

module.exports = {
  backfillSchedules,
  deriveBackfillSchedulePayload,
};
