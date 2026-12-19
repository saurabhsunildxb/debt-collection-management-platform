// server/src/services/scheduleService.js
const { Prisma } = require('@prisma/client');
const prisma = require('../config/prismaClient');
const { INSTALLMENT_FREQUENCIES } = require('../utils/access');

const MAX_INSTALLMENTS = 360;

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parsePositiveDecimal(value, fieldName) {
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

function decimalToCents(dec) {
  return new Prisma.Decimal(dec).mul(100).round().toNumber();
}

function centsToDecimal(cents) {
  return new Prisma.Decimal(cents).div(100);
}

function formatCents(cents) {
  return (cents / 100).toFixed(2);
}

function parseValidDate(value, fieldName) {
  if (value === undefined || value === null || value === '') {
    throw createHttpError(400, `${fieldName} is required.`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw createHttpError(400, `${fieldName} must be a valid date.`);
  }
  return date;
}

function addDaysUTC(date, days) {
  return new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + days,
  ));
}

function addMonthsUTC(date, months) {
  const targetMonth = date.getUTCMonth() + months;
  const targetYear = date.getUTCFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const daysInMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const day = Math.min(date.getUTCDate(), daysInMonth);
  return new Date(Date.UTC(targetYear, normalizedMonth, day));
}

function buildScheduleItems(loan, payload) {
  const {
    installmentFrequency,
    installmentCount,
    firstDueDate,
    startDate,
    installments,
  } = payload;

  if (!installmentFrequency || !INSTALLMENT_FREQUENCIES.includes(installmentFrequency)) {
    throw createHttpError(
      400,
      `Invalid installmentFrequency. Allowed values: ${INSTALLMENT_FREQUENCIES.join(', ')}.`,
    );
  }

  const loanTotalCents = decimalToCents(loan.totalAmount);
  if (loanTotalCents <= 0) {
    throw createHttpError(400, 'Loan totalAmount must be greater than 0 to generate a schedule.');
  }

  if (installmentFrequency === 'WEEKLY' || installmentFrequency === 'MONTHLY') {
    const count = Number(installmentCount);
    if (!Number.isInteger(count) || count < 1 || count > MAX_INSTALLMENTS) {
      throw createHttpError(
        400,
        `installmentCount must be an integer between 1 and ${MAX_INSTALLMENTS}.`,
      );
    }

    const anchorDate = parseValidDate(firstDueDate ?? startDate, 'firstDueDate');
    const baseCents = Math.floor(loanTotalCents / count);
    const remainderCents = loanTotalCents % count;

    if (baseCents <= 0) {
      throw createHttpError(
        400,
        `Loan totalAmount (${formatCents(loanTotalCents)}) is too small to split into ${count} installments.`,
      );
    }

    const items = [];
    for (let i = 0; i < count; i += 1) {
      const dueCents = i === count - 1 ? baseCents + remainderCents : baseCents;
      const dueDate = installmentFrequency === 'WEEKLY'
        ? addDaysUTC(anchorDate, i * 7)
        : addMonthsUTC(anchorDate, i);

      items.push({
        installmentNumber: i + 1,
        dueDate,
        dueAmount: centsToDecimal(dueCents),
      });
    }

    return { items, count, frequency: installmentFrequency };
  }

  // CUSTOM schedule
  if (!Array.isArray(installments) || installments.length === 0) {
    throw createHttpError(400, 'installments array is required for CUSTOM schedules.');
  }

  if (installments.length > MAX_INSTALLMENTS) {
    throw createHttpError(400, `Cannot exceed ${MAX_INSTALLMENTS} installments.`);
  }

  const seenNumbers = new Set();
  let sumCents = 0;
  const items = [];

  for (let i = 0; i < installments.length; i += 1) {
    const entry = installments[i] || {};
    const num = entry.installmentNumber !== undefined ? Number(entry.installmentNumber) : i + 1;

    if (!Number.isInteger(num) || num < 1) {
      throw createHttpError(400, 'Each installmentNumber must be a positive integer.');
    }
    if (seenNumbers.has(num)) {
      throw createHttpError(400, `Duplicate installmentNumber: ${num}.`);
    }
    seenNumbers.add(num);

    const dueDate = parseValidDate(entry.dueDate, `installments[${i}].dueDate`);
    const dueDec = parsePositiveDecimal(entry.dueAmount, `installments[${i}].dueAmount`);
    const dueCents = decimalToCents(dueDec);

    if (dueCents <= 0) {
      throw createHttpError(400, `installments[${i}].dueAmount must be at least 0.01.`);
    }

    sumCents += dueCents;
    items.push({
      installmentNumber: num,
      dueDate,
      dueAmount: centsToDecimal(dueCents),
    });
  }

  if (sumCents !== loanTotalCents) {
    throw createHttpError(
      400,
      `Installment amounts (${formatCents(sumCents)}) must equal loan totalAmount (${formatCents(loanTotalCents)}).`,
    );
  }

  items.sort((a, b) => a.installmentNumber - b.installmentNumber);
  return { items, count: items.length, frequency: 'CUSTOM' };
}

function snapshotSchedule(installments) {
  return (installments || []).map((inst) => ({
    installmentNumber: inst.installmentNumber,
    dueDate: inst.dueDate instanceof Date ? inst.dueDate.toISOString() : inst.dueDate,
    dueAmount: Number(inst.dueAmount),
    paidAmount: Number(inst.paidAmount),
    status: inst.status,
  }));
}

async function applySchedule({ loanId, payload, userId, mode }) {
  const { reason } = payload || {};

  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`SELECT id FROM "Loan" WHERE id = ${loanId} FOR UPDATE`;
    if (!locked || locked.length === 0) {
      throw createHttpError(404, 'Loan not found.');
    }

    const loan = await tx.loan.findUnique({
      where: { id: loanId },
      include: {
        installments: { orderBy: { installmentNumber: 'asc' } },
      },
    });

    if (mode === 'GENERATE' && loan.installments.length > 0) {
      throw createHttpError(
        409,
        'Schedule already exists for this loan. Use PUT or PATCH to update the schedule.',
      );
    }

    if (mode === 'UPDATE') {
      const hasPaidInstallments = loan.installments.some(
        (inst) => new Prisma.Decimal(inst.paidAmount).gt(0),
      );
      if (hasPaidInstallments) {
        throw createHttpError(
          400,
          'Cannot replace schedule after installment payments have been allocated.',
        );
      }
    }

    const { items, count, frequency } = buildScheduleItems(loan, payload);
    const previousSchedule = snapshotSchedule(loan.installments);

    if (loan.installments.length > 0) {
      await tx.installment.deleteMany({ where: { loanId } });
    }

    await tx.installment.createMany({
      data: items.map((item) => ({
        loanId,
        installmentNumber: item.installmentNumber,
        dueDate: item.dueDate,
        dueAmount: item.dueAmount,
        paidAmount: new Prisma.Decimal(0),
        status: 'PENDING',
      })),
    });

    const createdInstallments = await tx.installment.findMany({
      where: { loanId },
      orderBy: { installmentNumber: 'asc' },
    });

    const updatedLoan = await tx.loan.update({
      where: { id: loanId },
      data: {
        installmentFrequency: frequency,
        installmentCount: count,
        scheduleGeneratedAt: new Date(),
      },
    });

    const history = await tx.scheduleHistory.create({
      data: {
        loanId,
        action: mode === 'UPDATE' ? 'UPDATED' : 'GENERATED',
        previousSchedule,
        newSchedule: snapshotSchedule(createdInstallments),
        reason: reason ? String(reason) : null,
        changedById: userId || null,
      },
    });

    return {
      loan: updatedLoan,
      installments: createdInstallments,
      history,
    };
  });
}

module.exports = {
  buildScheduleItems,
  applySchedule,
  createHttpError,
};
