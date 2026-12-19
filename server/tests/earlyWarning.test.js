// server/tests/earlyWarning.test.js
'use strict';
require('dotenv').config();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const {
  buildEarlyWarningObservations,
} = require('../scripts/exportEarlyWarningDataset');

const EXPORTS_DIR = path.resolve(__dirname, '../exports');
const AUDIT_V1_DIR = path.resolve(__dirname, '../exports/audit_early_warning');
const AUDIT_V2_DIR = path.resolve(__dirname, '../exports/audit_early_warning_v2');
const ML_ARTIFACTS_V2_DIR = path.resolve(__dirname, '../../ml/artifacts_v2');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function readCsv(dir, filename) {
  const content = fs.readFileSync(path.join(dir, filename), 'utf8').replace(/\r\n/g, '\n').trim();
  const lines = content.split('\n');
  const headers = parseCsvLine(lines[0]);
  return {
    headers,
    rows: lines.slice(1).map((line) => {
      const cols = parseCsvLine(line);
      const obj = {};
      headers.forEach((h, i) => { obj[h] = cols[i]; });
      return obj;
    }),
  };
}

function makeMockLoan({
  id = 'loan-1',
  customerId = 'cust-1',
  createdAt = '2026-01-01T00:00:00.000Z',
  installments = [],
  repayments = [],
  scheduleHistories = [],
} = {}) {
  return {
    id,
    createdAt: new Date(createdAt),
    customer: { id: customerId },
    scheduleHistories,
    installments,
    repayments,
  };
}

test('Target integrity: backdated repayments, delayed allocations, and schedule changes after horizonEnd cannot alter earlier labels', () => {
  const refEnd = new Date('2026-08-01T00:00:00.000Z');
  // T_obs = 2026-01-31 -> horizonEnd = 2026-05-01
  // Inst #1 due 2026-02-15 ($100). Paid via backdated repayment: paymentDate 2026-02-20, createdAt 2026-05-10 (> horizonEnd!).
  const lateRecordedRep = {
    id: 'r-late-rec',
    amount: 100,
    paymentDate: new Date('2026-02-20T00:00:00.000Z'),
    createdAt: new Date('2026-05-10T00:00:00.000Z'),
  };
  // Inst #2 due 2026-03-15 ($100). Repayment recorded on time (2026-03-15) but allocated 2026-05-05 (> horizonEnd!).
  const onTimeRepLateAlloc = {
    id: 'r-late-alloc',
    amount: 100,
    paymentDate: new Date('2026-03-15T00:00:00.000Z'),
    createdAt: new Date('2026-03-15T00:00:00.000Z'),
  };

  const loan = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-02-15T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-03-15T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      {
        id: 'i1',
        installmentNumber: 1,
        dueDate: new Date('2026-02-15T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          {
            allocatedAmount: 100,
            createdAt: new Date('2026-05-10T00:00:00.000Z'),
            repayment: lateRecordedRep,
          },
        ],
      },
      {
        id: 'i2',
        installmentNumber: 2,
        dueDate: new Date('2026-03-15T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          {
            allocatedAmount: 100,
            createdAt: new Date('2026-05-05T00:00:00.000Z'),
            repayment: onTimeRepLateAlloc,
          },
        ],
      },
    ],
    repayments: [lateRecordedRep, onTimeRepLateAlloc],
  });

  const res = buildEarlyWarningObservations([loan], refEnd);
  const obs1 = res.rows.find((r) => r.observation_date === '2026-01-31');
  // Because both allocations were recorded/created AFTER horizonEnd (2026-05-01),
  // both installments were unpaid at 2026-05-01 -> target MUST be 1!
  assert.equal(obs1.future_deterioration_90d, 1);

  // Schedule modified AFTER horizonEnd (2026-05-15) pushing due dates to 2026-06-15 must not change obs1 label!
  const loanWithFutureSchedEdit = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-02-15T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-03-15T00:00:00.000Z', dueAmount: 100 },
        ],
      },
      {
        action: 'UPDATED',
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-06-15T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-07-15T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      { id: 'i1', installmentNumber: 1, dueDate: new Date('2026-06-15T00:00:00.000Z'), dueAmount: 100, allocations: [] },
      { id: 'i2', installmentNumber: 2, dueDate: new Date('2026-07-15T00:00:00.000Z'), dueAmount: 100, allocations: [] },
    ],
  });
  const resSched = buildEarlyWarningObservations([loanWithFutureSchedEdit], refEnd);
  const obs1Sched = resSched.rows.find((r) => r.observation_date === '2026-01-31');
  assert.equal(obs1Sched.future_deterioration_90d, 1);
  assert.equal(obs1Sched.installment_count, 2);
});

test('Audit 1 & 2: Backdated repayment and post-T_obs allocation do not leak into earlier features', () => {
  const refEnd = new Date('2026-07-01T00:00:00.000Z');
  const backdatedRep = {
    id: 'rep-backdated',
    amount: 100,
    paymentDate: new Date('2026-01-25T00:00:00.000Z'),
    createdAt: new Date('2026-02-15T00:00:00.000Z'),
  };
  const earlyRep = {
    id: 'rep-early',
    amount: 50,
    paymentDate: new Date('2026-01-20T00:00:00.000Z'),
    createdAt: new Date('2026-01-20T00:00:00.000Z'),
  };

  const loan = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-01-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-02-25T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      {
        id: 'i1',
        installmentNumber: 1,
        dueDate: new Date('2026-01-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          { allocatedAmount: 100, createdAt: new Date('2026-02-15T00:00:00.000Z'), repayment: backdatedRep },
        ],
      },
      {
        id: 'i2',
        installmentNumber: 2,
        dueDate: new Date('2026-02-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          { allocatedAmount: 50, createdAt: new Date('2026-02-10T00:00:00.000Z'), repayment: earlyRep },
        ],
      },
    ],
    repayments: [backdatedRep, earlyRep],
  });

  const res = buildEarlyWarningObservations([loan], refEnd);
  const obs1 = res.rows.find((r) => r.observation_date === '2026-01-31');
  const obs2 = res.rows.find((r) => r.observation_date === '2026-03-02');

  assert.equal(obs1.amount_paid_to_date, 0);
  assert.equal(obs1.outstanding_balance_at_obs, 200);
  assert.equal(obs1.repayment_count_to_date, 0);
  assert.equal(obs1.installments_paid_full_to_date, 0);
  assert.equal(obs1.installments_overdue_at_obs, 1);

  assert.equal(obs2.amount_paid_to_date, 150);
  assert.equal(obs2.outstanding_balance_at_obs, 50);
  assert.equal(obs2.repayment_count_to_date, 2);
  assert.equal(obs2.installments_paid_full_to_date, 1);
  assert.equal(obs2.installments_partial_to_date, 1);
});

test('Reconciliation: repayment created before T_obs but allocated after T_obs does not reduce historical outstanding balance', () => {
  const refEnd = new Date('2026-07-01T00:00:00.000Z');
  // Repayment paid and recorded 2026-01-20 (before T_obs = 2026-01-31),
  // but allocated 2026-02-10 (after T_obs = 2026-01-31).
  const rep = {
    id: 'r-pre-obs-late-alloc',
    amount: 50,
    paymentDate: new Date('2026-01-20T00:00:00.000Z'),
    createdAt: new Date('2026-01-20T00:00:00.000Z'),
  };

  const loan = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-02-15T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-03-15T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      {
        id: 'i1',
        installmentNumber: 1,
        dueDate: new Date('2026-02-15T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          {
            id: 'a-late',
            allocatedAmount: 50,
            createdAt: new Date('2026-02-10T00:00:00.000Z'),
            repayment: rep,
          },
        ],
      },
      {
        id: 'i2',
        installmentNumber: 2,
        dueDate: new Date('2026-03-15T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [],
      },
    ],
    repayments: [rep],
  });

  const res = buildEarlyWarningObservations([loan], refEnd);
  const obs1 = res.rows.find((r) => r.observation_date === '2026-01-31');
  const obs2 = res.rows.find((r) => r.observation_date === '2026-03-02');

  // At T_obs = 2026-01-31: allocation has NOT happened yet
  assert.equal(obs1.amount_paid_to_date, 0);
  assert.equal(obs1.outstanding_balance_at_obs, 200);
  assert.equal(obs1.repayment_count_to_date, 0);
  assert.equal(obs1.installments_paid_full_to_date, 0);
  assert.equal(obs1.installments_partial_to_date, 0);

  // At T_obs = 2026-03-02: allocation IS recorded <= T_obs
  assert.equal(obs2.amount_paid_to_date, 50);
  assert.equal(obs2.outstanding_balance_at_obs, 150);
  assert.equal(obs2.repayment_count_to_date, 1);
  assert.equal(obs2.installments_partial_to_date, 1);
});

test('Data quality: missing allocation.createdAt or repayment.createdAt are excluded and reported (never defaulted)', () => {
  const refEnd = new Date('2026-07-01T00:00:00.000Z');
  const repMissingCreatedAt = {
    id: 'r-no-created',
    amount: 100,
    paymentDate: new Date('2026-01-10T00:00:00.000Z'),
    createdAt: null,
  };
  const repValid = {
    id: 'r-valid',
    amount: 100,
    paymentDate: new Date('2026-01-15T00:00:00.000Z'),
    createdAt: new Date('2026-01-15T00:00:00.000Z'),
  };

  const loan = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-01-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-02-25T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      {
        id: 'i1',
        installmentNumber: 1,
        dueDate: new Date('2026-01-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          {
            id: 'a-no-rep-created',
            allocatedAmount: 100,
            createdAt: new Date('2026-01-10T00:00:00.000Z'),
            repayment: repMissingCreatedAt,
          },
        ],
      },
      {
        id: 'i2',
        installmentNumber: 2,
        dueDate: new Date('2026-02-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          {
            id: 'a-no-alloc-created',
            allocatedAmount: 100,
            createdAt: undefined,
            repayment: repValid,
          },
        ],
      },
    ],
    repayments: [repMissingCreatedAt, repValid],
  });

  const res = buildEarlyWarningObservations([loan], refEnd);
  const obs1 = res.rows.find((r) => r.observation_date === '2026-01-31');

  assert.equal(obs1.amount_paid_to_date, 0);
  assert.equal(obs1.outstanding_balance_at_obs, 200);
  assert.equal(obs1.repayment_count_to_date, 0);
  assert.equal(res.dataQualityExclusions.missingAllocationCreatedAt, 1);
  assert.equal(res.dataQualityExclusions.missingRepaymentCreatedAt, 1);
  assert.equal(res.dataQualityExclusions.missingRepaymentPaymentDate, 0);
});

test('Target policy: schedule updated between T_obs and horizonEnd evaluates outcome against active horizonEnd schedule', () => {
  const refEnd = new Date('2026-08-01T00:00:00.000Z');
  // T_obs = 2026-01-31 -> horizonEnd = 2026-05-01.
  // Original schedule (2026-01-01): due 2026-02-15 ($100) and 2026-03-15 ($100).
  // Restructured on 2026-02-20 (between T_obs and horizonEnd, zero prior payments):
  // new due dates 2026-05-15 ($100) and 2026-06-15 ($100).
  // Target uses the contractual schedule active at horizonEnd (2026-05-01),
  // so neither restructured installment is due yet -> future_deterioration_90d === 0.
  const loan = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-02-15T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-03-15T00:00:00.000Z', dueAmount: 100 },
        ],
      },
      {
        action: 'UPDATED',
        createdAt: new Date('2026-02-20T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-05-15T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-06-15T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      { id: 'i1', installmentNumber: 1, dueDate: new Date('2026-05-15T00:00:00.000Z'), dueAmount: 100, allocations: [] },
      { id: 'i2', installmentNumber: 2, dueDate: new Date('2026-06-15T00:00:00.000Z'), dueAmount: 100, allocations: [] },
    ],
  });

  const res = buildEarlyWarningObservations([loan], refEnd);
  const obs1 = res.rows.find((r) => r.observation_date === '2026-01-31');

  // Features at T_obs still reflect the original schedule active on 2026-01-31
  assert.equal(obs1.installment_count, 2);
  assert.equal(obs1.total_amount, 200);
  // Target at horizonEnd (2026-05-01) reflects the restructured schedule active on 2026-05-01
  assert.equal(obs1.future_deterioration_90d, 0);
});

test('CSV parser handles quoted values, commas, and escaped quotes', () => {
  const tmpFile = path.join(AUDIT_V2_DIR, '_tmp_csv_parser_test.csv');
  fs.mkdirSync(AUDIT_V2_DIR, { recursive: true });
  fs.writeFileSync(tmpFile, 'id,label,note\n1,"a, b","he said ""hi"""\n2,plain,\n', 'utf8');
  try {
    const parsed = readCsv(AUDIT_V2_DIR, '_tmp_csv_parser_test.csv');
    assert.deepEqual(parsed.headers, ['id', 'label', 'note']);
    assert.equal(parsed.rows.length, 2);
    assert.deepEqual(parsed.rows[0], { id: '1', label: 'a, b', note: 'he said "hi"' });
    assert.deepEqual(parsed.rows[1], { id: '2', label: 'plain', note: '' });
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

test('Audit 3 & 4: Multiple allocations per installment, ratio cap, and historical ScheduleHistory reconstruction', () => {
  const refEnd = new Date('2026-07-01T00:00:00.000Z');
  const rep1 = { id: 'r1', amount: 40, paymentDate: new Date('2026-01-10T00:00:00.000Z'), createdAt: new Date('2026-01-10T00:00:00.000Z') };
  const rep2 = { id: 'r2', amount: 60, paymentDate: new Date('2026-01-20T00:00:00.000Z'), createdAt: new Date('2026-01-20T00:00:00.000Z') };
  const repAdvance = { id: 'r3', amount: 100, paymentDate: new Date('2026-01-25T00:00:00.000Z'), createdAt: new Date('2026-01-25T00:00:00.000Z') };

  const loan = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-01-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-02-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 3, dueDate: '2026-03-25T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      {
        id: 'i1',
        installmentNumber: 1,
        dueDate: new Date('2026-01-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          { allocatedAmount: 40, createdAt: new Date('2026-01-10T00:00:00.000Z'), repayment: rep1 },
          { allocatedAmount: 60, createdAt: new Date('2026-01-20T00:00:00.000Z'), repayment: rep2 },
        ],
      },
      {
        id: 'i2',
        installmentNumber: 2,
        dueDate: new Date('2026-02-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          { allocatedAmount: 100, createdAt: new Date('2026-01-25T00:00:00.000Z'), repayment: repAdvance },
        ],
      },
      { id: 'i3', installmentNumber: 3, dueDate: new Date('2026-03-25T00:00:00.000Z'), dueAmount: 100, allocations: [] },
    ],
    repayments: [rep1, rep2, repAdvance],
  });

  const res = buildEarlyWarningObservations([loan], refEnd);
  const obs1 = res.rows[0];
  assert.equal(obs1.installments_paid_full_to_date, 2);
  assert.equal(obs1.installments_partial_to_date, 0);
  assert.equal(obs1.payment_completion_ratio, 1);
});

test('Accounting: one repayment split across multiple installments sums allocations and counts repayment once', () => {
  const refEnd = new Date('2026-07-01T00:00:00.000Z');
  const bundledRep = {
    id: 'r-bundled',
    amount: 160,
    paymentDate: new Date('2026-01-20T00:00:00.000Z'),
    createdAt: new Date('2026-01-20T00:00:00.000Z'),
  };

  const loan = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-01-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-02-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 3, dueDate: '2026-03-25T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      {
        id: 'i1',
        installmentNumber: 1,
        dueDate: new Date('2026-01-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          {
            id: 'a-b1',
            allocatedAmount: 100,
            createdAt: new Date('2026-01-20T00:00:00.000Z'),
            repayment: bundledRep,
          },
        ],
      },
      {
        id: 'i2',
        installmentNumber: 2,
        dueDate: new Date('2026-02-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          {
            id: 'a-b2',
            allocatedAmount: 60,
            createdAt: new Date('2026-01-20T00:00:00.000Z'),
            repayment: bundledRep,
          },
        ],
      },
      {
        id: 'i3',
        installmentNumber: 3,
        dueDate: new Date('2026-03-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [],
      },
    ],
  });

  const res = buildEarlyWarningObservations([loan], refEnd);
  const obs1 = res.rows.find((r) => r.observation_date === '2026-01-31');

  assert.equal(obs1.amount_paid_to_date, 160);
  assert.equal(obs1.outstanding_balance_at_obs, 140);
  assert.equal(obs1.repayment_count_to_date, 1);
  assert.equal(obs1.installments_paid_full_to_date, 1);
  assert.equal(obs1.installments_partial_to_date, 1);
  assert.equal(res.dataQualityExclusions.allocationExceedsRepaymentAmount, 0);
});

test('Data quality: zero, negative, NaN, and infinite allocation amounts are excluded and reported', () => {
  const refEnd = new Date('2026-07-01T00:00:00.000Z');
  const rep = {
    id: 'r-bad-amounts',
    amount: 200,
    paymentDate: new Date('2026-01-15T00:00:00.000Z'),
    createdAt: new Date('2026-01-15T00:00:00.000Z'),
  };

  const loan = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-01-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-02-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 3, dueDate: '2026-03-25T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      {
        id: 'i1',
        installmentNumber: 1,
        dueDate: new Date('2026-01-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          { id: 'a-zero', allocatedAmount: 0, createdAt: new Date('2026-01-15T00:00:00.000Z'), repayment: rep },
          { id: 'a-neg', allocatedAmount: -25, createdAt: new Date('2026-01-15T00:00:00.000Z'), repayment: rep },
          { id: 'a-nan', allocatedAmount: NaN, createdAt: new Date('2026-01-15T00:00:00.000Z'), repayment: rep },
          { id: 'a-inf', allocatedAmount: Infinity, createdAt: new Date('2026-01-15T00:00:00.000Z'), repayment: rep },
          { id: 'a-ninf', allocatedAmount: -Infinity, createdAt: new Date('2026-01-15T00:00:00.000Z'), repayment: rep },
        ],
      },
      { id: 'i2', installmentNumber: 2, dueDate: new Date('2026-02-25T00:00:00.000Z'), dueAmount: 100, allocations: [] },
      { id: 'i3', installmentNumber: 3, dueDate: new Date('2026-03-25T00:00:00.000Z'), dueAmount: 100, allocations: [] },
    ],
  });

  const res = buildEarlyWarningObservations([loan], refEnd);
  const obs1 = res.rows.find((r) => r.observation_date === '2026-01-31');

  assert.equal(obs1.amount_paid_to_date, 0);
  assert.equal(obs1.outstanding_balance_at_obs, 300);
  assert.equal(obs1.repayment_count_to_date, 0);
  assert.equal(res.dataQualityExclusions.invalidAllocationAmount, 5);
});

test('Data quality: allocations exceeding repayment amount are reported and capped to prevent overcounting', () => {
  const refEnd = new Date('2026-07-01T00:00:00.000Z');
  const rep = {
    id: 'r-over-alloc',
    amount: 120,
    paymentDate: new Date('2026-01-15T00:00:00.000Z'),
    createdAt: new Date('2026-01-15T00:00:00.000Z'),
  };

  const loan = makeMockLoan({
    scheduleHistories: [
      {
        action: 'GENERATED',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        newSchedule: [
          { installmentNumber: 1, dueDate: '2026-01-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 2, dueDate: '2026-02-25T00:00:00.000Z', dueAmount: 100 },
          { installmentNumber: 3, dueDate: '2026-03-25T00:00:00.000Z', dueAmount: 100 },
        ],
      },
    ],
    installments: [
      {
        id: 'i1',
        installmentNumber: 1,
        dueDate: new Date('2026-01-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          { id: 'a-1', allocatedAmount: 100, createdAt: new Date('2026-01-15T00:00:00.000Z'), repayment: rep },
        ],
      },
      {
        id: 'i2',
        installmentNumber: 2,
        dueDate: new Date('2026-02-25T00:00:00.000Z'),
        dueAmount: 100,
        allocations: [
          // 100 + 80 = 180 > repayment.amount (120) -> must cap at 20 and report violation
          { id: 'a-2', allocatedAmount: 80, createdAt: new Date('2026-01-15T00:00:00.000Z'), repayment: rep },
        ],
      },
      { id: 'i3', installmentNumber: 3, dueDate: new Date('2026-03-25T00:00:00.000Z'), dueAmount: 100, allocations: [] },
    ],
  });

  const res = buildEarlyWarningObservations([loan], refEnd);
  const obs1 = res.rows.find((r) => r.observation_date === '2026-01-31');

  assert.equal(obs1.amount_paid_to_date, 120);
  assert.equal(obs1.outstanding_balance_at_obs, 180);
  assert.equal(obs1.repayment_count_to_date, 1);
  assert.equal(obs1.installments_paid_full_to_date, 1);
  assert.equal(obs1.installments_partial_to_date, 1);
  assert.equal(res.dataQualityExclusions.allocationExceedsRepaymentAmount, 1);
});

test('Audit v2 Export: excludes mutable loan & empty customer features, preserves v1/artifacts_v2, deterministic', () => {
  const preservedFiles = [
    path.join(EXPORTS_DIR, 'ml_dataset_all.csv'),
    path.join(EXPORTS_DIR, 'ml_early_warning_all.csv'),
    path.join(AUDIT_V1_DIR, 'ml_early_warning_all.csv'),
    path.join(ML_ARTIFACTS_V2_DIR, 'model_pipeline.joblib'),
    path.join(ML_ARTIFACTS_V2_DIR, 'model_metadata.json'),
  ];
  const hashesBefore = Object.fromEntries(preservedFiles.map((p) => [p, sha256File(p)]));

  execFileSync('node', ['scripts/exportEarlyWarningDataset.js'], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
  });
  const v2Hash1 = sha256File(path.join(AUDIT_V2_DIR, 'ml_early_warning_all.csv'));

  execFileSync('node', ['scripts/exportEarlyWarningDataset.js'], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
  });
  assert.equal(sha256File(path.join(AUDIT_V2_DIR, 'ml_early_warning_all.csv')), v2Hash1);

  for (const [p, h] of Object.entries(hashesBefore)) {
    assert.equal(sha256File(p), h, `Preserved file ${p} was modified!`);
  }

  const all = readCsv(AUDIT_V2_DIR, 'ml_early_warning_all.csv');
  const train = readCsv(AUDIT_V2_DIR, 'ml_early_warning_train.csv');
  const val = readCsv(AUDIT_V2_DIR, 'ml_early_warning_val.csv');
  const testData = readCsv(AUDIT_V2_DIR, 'ml_early_warning_test.csv');

  assert.equal(train.rows.length + val.rows.length + testData.rows.length, all.rows.length);

  // Verify excluded mutable loan & permanently empty customer features are absent
  const excludedCols = [
    'principal_amount', 'interest_rate', 'loan_purpose',
    'monthly_income', 'employment_status', 'employment_tenure_months',
    'existing_monthly_obligations', 'debt_to_income_ratio',
    'password', 'email', 'phone', 'nationalId', 'fullName', 'address',
    'syntheticRiskProfile', 'syntheticKey', 'status', 'high_risk_90d',
    'activities_count_to_date', 'calls_count_to_date', 'visits_count_to_date',
    'no_answer_count_to_date', 'refused_count_to_date', 'promise_to_pay_count_to_date',
    'partial_payment_count_to_date',
  ];
  for (const col of excludedCols) {
    assert.ok(!all.headers.includes(col), `Excluded column ${col} still present`);
  }

  assert.equal(all.headers.length, 20); // 3 IDs + 16 features + 1 target
});
