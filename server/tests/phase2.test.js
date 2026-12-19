// server/tests/phase2.test.js
'use strict';
require('dotenv').config();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

test.after(async () => {
  await prisma.$disconnect();
});

test('Dataset target counts and distributions report', async () => {
  const [
    users,
    customers,
    loans,
    installments,
    repayments,
    allocations,
    scheduleHistories,
    activities,
  ] = await Promise.all([
    prisma.user.count(),
    prisma.customer.count(),
    prisma.loan.count(),
    prisma.installment.count(),
    prisma.repayment.count(),
    prisma.repaymentAllocation.count(),
    prisma.scheduleHistory.count(),
    prisma.collectionActivity.count(),
  ]);

  console.log('=== Actual Record Counts ===', {
    users,
    customers,
    loans,
    installments,
    repayments,
    allocations,
    scheduleHistories,
    activities,
  });

  assert.equal(customers, 750);
  assert.equal(loans, 1500);
  assert.ok(installments >= 12000 && installments <= 18000, `Installments ${installments} out of 12k-18k`);
  assert.ok(repayments >= 8000 && repayments <= 12000, `Repayments ${repayments} out of 8k-12k`);
  assert.ok(activities >= 5000 && activities <= 8000, `Activities ${activities} out of 5k-8k`);

  const [riskDist, loanStatusDist, instStatusDist, actOutcomeDist] = await Promise.all([
    prisma.customer.groupBy({ by: ['syntheticRiskProfile'], _count: true }),
    prisma.loan.groupBy({ by: ['status'], _count: true }),
    prisma.installment.groupBy({ by: ['status'], _count: true }),
    prisma.collectionActivity.groupBy({ by: ['outcome'], _count: true }),
  ]);

  console.log('=== Risk Profile Distribution ===', riskDist);
  console.log('=== Loan Status Distribution ===', loanStatusDist);
  console.log('=== Installment Status Distribution ===', instStatusDist);
  console.log('=== Activity Outcome Distribution ===', actOutcomeDist);
});

test('Financial reconciliation, temporal consistency, and referential integrity on synthetic loans', async () => {
  const synLoans = await prisma.loan.findMany({
    where: { isSynthetic: true },
    include: {
      customer: { select: { id: true, assignedAgentId: true, assignedAgent: { select: { role: true } } } },
      installments: {
        include: {
          allocations: {
            include: { repayment: { select: { id: true, paymentDate: true } } },
          },
        },
      },
      repayments: {
        include: { allocations: true },
      },
    },
  });

  assert.equal(synLoans.length, 1385);

  const repaymentAmounts = [];
  const paymentDelays = [];
  let partialInstCount = 0;
  let multiInstRepaymentCount = 0;

  let scheduleMismatches = 0;
  let loanBalanceMismatches = 0;
  let instBalanceMismatches = 0;
  let allocExceedsRepayment = 0;
  let temporalViolations = 0;
  let missingAgents = 0;

  for (const loan of synLoans) {
    if (!loan.customer.assignedAgentId || loan.customer.assignedAgent?.role !== 'COLLECTION_AGENT') {
      missingAgents += 1;
    }

    const totalCents = Math.round(Number(loan.totalAmount) * 100);
    const paidCents = Math.round(Number(loan.amountPaid) * 100);
    const outCents = Math.round(Number(loan.outstandingBalance) * 100);

    const schedSumCents = loan.installments.reduce((s, i) => s + Math.round(Number(i.dueAmount) * 100), 0);
    if (schedSumCents !== totalCents) scheduleMismatches += 1;

    const repSumCents = loan.repayments.reduce((s, r) => s + Math.round(Number(r.amount) * 100), 0);
    if (repSumCents !== paidCents || totalCents - paidCents !== outCents) {
      loanBalanceMismatches += 1;
    }

    for (const rep of loan.repayments) {
      const amt = Number(rep.amount);
      repaymentAmounts.push(amt);
      if (rep.paymentDate.getTime() < loan.createdAt.getTime()) temporalViolations += 1;

      const allocSum = rep.allocations.reduce((s, a) => s + Math.round(Number(a.allocatedAmount) * 100), 0);
      if (allocSum > Math.round(amt * 100)) allocExceedsRepayment += 1;
      if (rep.allocations.length > 1) multiInstRepaymentCount += 1;
    }

    for (const inst of loan.installments) {
      const instPaidCents = Math.round(Number(inst.paidAmount) * 100);
      const instDueCents = Math.round(Number(inst.dueAmount) * 100);
      const allocSum = inst.allocations.reduce((s, a) => s + Math.round(Number(a.allocatedAmount) * 100), 0);

      if (allocSum !== instPaidCents || instPaidCents > instDueCents) {
        instBalanceMismatches += 1;
      }
      if (inst.status === 'PARTIALLY_PAID' || inst.allocations.length > 1) {
        partialInstCount += 1;
      }
      for (const alloc of inst.allocations) {
        const delayDays = Math.round((alloc.repayment.paymentDate.getTime() - inst.dueDate.getTime()) / 86_400_000);
        paymentDelays.push(delayDays);
      }
    }
  }

  repaymentAmounts.sort((a, b) => a - b);
  paymentDelays.sort((a, b) => a - b);

  const earlyCount = paymentDelays.filter((d) => d < 0).length;
  const onTimeCount = paymentDelays.filter((d) => d === 0).length;
  const lateCount = paymentDelays.filter((d) => d > 0).length;

  console.log('=== Repayment Amount Distribution ===', {
    count: repaymentAmounts.length,
    min: repaymentAmounts[0],
    median: percentile(repaymentAmounts, 50),
    mean: Math.round((repaymentAmounts.reduce((a, b) => a + b, 0) / repaymentAmounts.length) * 100) / 100,
    p90: percentile(repaymentAmounts, 90),
    max: repaymentAmounts[repaymentAmounts.length - 1],
  });
  console.log('=== Payment Delay Distribution (days) ===', {
    earlyCount,
    onTimeCount,
    lateCount,
    min: paymentDelays[0],
    median: percentile(paymentDelays, 50),
    p90: percentile(paymentDelays, 90),
    max: paymentDelays[paymentDelays.length - 1],
  });
  console.log('=== Partial & Multi-Installment Stats ===', {
    partialOrSplitInstallments: partialInstCount,
    multiInstallmentRepayments: multiInstRepaymentCount,
  });
  console.log('=== Reconciliation & Integrity ===', {
    scheduleMismatches,
    loanBalanceMismatches,
    instBalanceMismatches,
    allocExceedsRepayment,
    temporalViolations,
    missingAgents,
  });

  assert.equal(scheduleMismatches, 0);
  assert.equal(loanBalanceMismatches, 0);
  assert.equal(instBalanceMismatches, 0);
  assert.equal(allocExceedsRepayment, 0);
  assert.equal(temporalViolations, 0);
  assert.equal(missingAgents, 0);
  assert.ok(partialInstCount > 0);
  assert.ok(multiInstRepaymentCount > 0);
});

test('Idempotency: re-running generator adds 0 records', () => {
  const out = execFileSync('node', ['scripts/generateSyntheticData.js'], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
  });
  assert.match(out, /already meets or exceeds/i);
});

test('ML CSV exports exist, contain no PII, and have zero borrower overlap across splits', () => {
  const exportsDir = path.resolve(__dirname, '../exports');
  const files = ['ml_dataset_all.csv', 'ml_dataset_train.csv', 'ml_dataset_val.csv', 'ml_dataset_test.csv'];

  for (const f of files) {
    assert.ok(fs.existsSync(path.join(exportsDir, f)), `Missing ${f}`);
  }

  function readRows(filename) {
    const lines = fs.readFileSync(path.join(exportsDir, filename), 'utf8').trim().split('\n');
    const headers = lines[0].split(',');
    return {
      headers,
      rows: lines.slice(1).map((line) => {
        const cols = line.split(',');
        const obj = {};
        headers.forEach((h, i) => { obj[h] = cols[i]; });
        return obj;
      }),
    };
  }

  const all = readRows('ml_dataset_all.csv');
  const train = readRows('ml_dataset_train.csv');
  const val = readRows('ml_dataset_val.csv');
  const testData = readRows('ml_dataset_test.csv');

  // No PII or leakage columns
  const forbidden = ['password', 'email', 'phone', 'nationalId', 'fullName', 'address', 'syntheticRiskProfile'];
  for (const col of forbidden) {
    assert.ok(!all.headers.includes(col), `Forbidden column ${col} found in CSV`);
  }

  // Zero borrower overlap
  const trainBorrowers = new Set(train.rows.map((r) => r.borrower_id));
  const valBorrowers = new Set(val.rows.map((r) => r.borrower_id));
  const testBorrowers = new Set(testData.rows.map((r) => r.borrower_id));

  for (const b of valBorrowers) assert.ok(!trainBorrowers.has(b), 'Borrower overlap train/val');
  for (const b of testBorrowers) {
    assert.ok(!trainBorrowers.has(b), 'Borrower overlap train/test');
    assert.ok(!valBorrowers.has(b), 'Borrower overlap val/test');
  }

  assert.equal(train.rows.length + val.rows.length + testData.rows.length, all.rows.length);

  // Every observation_date must be at least 90 days before 2026-12-14 (i.e. <= 2026-09-15)
  for (const r of all.rows) {
    assert.ok(r.observation_date <= '2026-09-15', `Leakage: observation_date ${r.observation_date} too recent`);
  }
});
