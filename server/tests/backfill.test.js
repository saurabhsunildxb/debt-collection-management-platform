// server/tests/backfill.test.js
'use strict';
require('dotenv').config();

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const prisma = require('../src/config/prismaClient');
const { backfillSchedules } = require('../src/services/backfillService');

let server;
let baseUrl;
const created = { users: [], customers: [] };
let adminUser, managerUser, agentUser;
let adminToken, managerToken, agentToken;
let testCustomer;
let activeUnscheduledLoan, closedUnscheduledLoan, alreadyScheduledLoan;

function signToken(user) {
  return jwt.sign({ id: user.id, email: user.email, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

test.before(async () => {
  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
      resolve();
    });
  });

  const suffix = Date.now();
  adminUser = await prisma.user.create({
    data: { name: 'BF Admin', email: `bf-admin-${suffix}@test.local`, password: 'x', role: 'ADMIN' },
  });
  managerUser = await prisma.user.create({
    data: { name: 'BF Mgr', email: `bf-mgr-${suffix}@test.local`, password: 'x', role: 'MANAGER' },
  });
  agentUser = await prisma.user.create({
    data: { name: 'BF Agent', email: `bf-agent-${suffix}@test.local`, password: 'x', role: 'COLLECTION_AGENT' },
  });
  created.users.push(adminUser.id, managerUser.id, agentUser.id);

  adminToken = signToken(adminUser);
  managerToken = signToken(managerUser);
  agentToken = signToken(agentUser);

  testCustomer = await prisma.customer.create({
    data: { fullName: 'BF Customer', phone: '555-8800', assignedAgentId: agentUser.id },
  });
  created.customers.push(testCustomer.id);

  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  const dueDate = new Date('2026-04-01T00:00:00.000Z'); // ~3 months

  // 1. Eligible active unscheduled loan ($300 total, $150 paid across 2 repayments)
  activeUnscheduledLoan = await prisma.loan.create({
    data: {
      customerId: testCustomer.id,
      principalAmount: 300,
      interestRate: 0,
      totalAmount: 300,
      amountPaid: 150,
      outstandingBalance: 150,
      dueDate,
      status: 'ACTIVE',
      createdAt,
    },
  });
  await prisma.repayment.createMany({
    data: [
      { loanId: activeUnscheduledLoan.id, amount: 100, paymentDate: new Date('2026-02-01T00:00:00.000Z'), notes: 'Legacy 1' },
      { loanId: activeUnscheduledLoan.id, amount: 50, paymentDate: new Date('2026-03-01T00:00:00.000Z'), notes: 'Legacy 2' },
    ],
  });

  // 2. Closed unscheduled loan (must be skipped)
  closedUnscheduledLoan = await prisma.loan.create({
    data: {
      customerId: testCustomer.id,
      principalAmount: 200,
      interestRate: 0,
      totalAmount: 200,
      amountPaid: 200,
      outstandingBalance: 0,
      dueDate,
      status: 'CLOSED',
      createdAt,
    },
  });

  // 3. Already-scheduled loan (must be skipped)
  alreadyScheduledLoan = await prisma.loan.create({
    data: {
      customerId: testCustomer.id,
      principalAmount: 100,
      interestRate: 0,
      totalAmount: 100,
      amountPaid: 0,
      outstandingBalance: 100,
      dueDate,
      status: 'ACTIVE',
      installmentFrequency: 'MONTHLY',
      installmentCount: 1,
      scheduleGeneratedAt: createdAt,
      createdAt,
    },
  });
  await prisma.installment.create({
    data: {
      loanId: alreadyScheduledLoan.id,
      installmentNumber: 1,
      dueDate,
      dueAmount: 100,
      paidAmount: 0,
      status: 'PENDING',
    },
  });
});

test.after(async () => {
  if (created.customers.length > 0) {
    await prisma.customer.deleteMany({ where: { id: { in: created.customers } } });
  }
  if (created.users.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: created.users } } });
  }
  await prisma.$disconnect();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Admin-only RBAC on POST /api/v1/loans/backfill-schedules', async () => {
  const scopeIds = [activeUnscheduledLoan.id, closedUnscheduledLoan.id, alreadyScheduledLoan.id];

  const mgrRes = await fetch(`${baseUrl}/loans/backfill-schedules`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun: true, loanIds: scopeIds }),
  });
  assert.equal(mgrRes.status, 403);

  const agRes = await fetch(`${baseUrl}/loans/backfill-schedules`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun: true, loanIds: scopeIds }),
  });
  assert.equal(agRes.status, 403);

  const adminDry = await fetch(`${baseUrl}/loans/backfill-schedules`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun: true, loanIds: scopeIds }),
  });
  assert.equal(adminDry.status, 200);
  const dryBody = await adminDry.json();
  assert.equal(dryBody.backfill.dryRun, true);
  assert.equal(dryBody.backfill.eligibleCount, 1);
  assert.equal(dryBody.backfill.backfilledCount, 0);
  assert.equal(dryBody.backfill.skippedCount, 2);
});

test('Backfill generates schedule, allocates existing repayments FIFO, preserves balances, and is idempotent', async () => {
  const scopeIds = [activeUnscheduledLoan.id, closedUnscheduledLoan.id, alreadyScheduledLoan.id];

  // Execute backfill via ADMIN API endpoint
  const res = await fetch(`${baseUrl}/loans/backfill-schedules`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun: false, loanIds: scopeIds }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.backfill.dryRun, false);
  assert.equal(body.backfill.eligibleCount, 1);
  assert.equal(body.backfill.backfilledCount, 1);
  assert.equal(body.backfill.allocationsCreated, 2);
  assert.equal(body.backfill.skippedCount, 2);

  // Verify generated installments & FIFO allocations
  const loanAfter = await prisma.loan.findUnique({
    where: { id: activeUnscheduledLoan.id },
    include: {
      installments: { orderBy: { installmentNumber: 'asc' }, include: { allocations: true } },
      scheduleHistories: true,
      repayments: true,
    },
  });

  // Balances & repayments preserved untouched
  assert.equal(Number(loanAfter.amountPaid), 150);
  assert.equal(Number(loanAfter.outstandingBalance), 150);
  assert.equal(loanAfter.status, 'ACTIVE');
  assert.equal(loanAfter.repayments.length, 2);

  // 3 monthly installments of $100 each
  assert.equal(loanAfter.installmentFrequency, 'MONTHLY');
  assert.equal(loanAfter.installmentCount, 3);
  assert.equal(loanAfter.installments.length, 3);
  assert.equal(loanAfter.scheduleHistories.length, 1);
  assert.equal(loanAfter.scheduleHistories[0].action, 'GENERATED');

  // Inst #1: $100 paid -> PAID; Inst #2: $50 paid -> PARTIALLY_PAID; Inst #3: $0 paid -> OVERDUE (past 2026-04-01)
  assert.equal(Number(loanAfter.installments[0].paidAmount), 100);
  assert.equal(loanAfter.installments[0].status, 'PAID');
  assert.equal(Number(loanAfter.installments[1].paidAmount), 50);
  assert.equal(loanAfter.installments[1].status, 'PARTIALLY_PAID');
  assert.equal(Number(loanAfter.installments[2].paidAmount), 0);
  assert.equal(loanAfter.installments[2].status, 'OVERDUE');

  // Idempotency: second run creates 0 schedules and 0 allocations
  const rerun = await backfillSchedules({ dryRun: false, userId: adminUser.id, loanIds: scopeIds });
  assert.equal(rerun.eligibleCount, 0);
  assert.equal(rerun.backfilledCount, 0);
  assert.equal(rerun.allocationsCreated, 0);
  assert.equal(rerun.skippedCount, 3);
});
