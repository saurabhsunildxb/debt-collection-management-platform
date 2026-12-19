// server/tests/riskIntegration.test.js
'use strict';
require('dotenv').config();

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const prisma = require('../src/config/prismaClient');
const {
  buildFeaturesForLoanAtObs,
  clearPredictionCache,
} = require('../src/services/riskPredictionService');

const PYTHON_BIN = 'C:\\Users\\saurabh\\AppData\\Local\\Programs\\Python\\Python313\\python.exe';
const ROOT_DIR = path.resolve(__dirname, '../..');

let expressServer;
let expressBaseUrl;
let fastapiProc;
let mlPort = 8019;

const created = { users: [], customers: [] };
let adminUser, managerUser, agentA, agentB;
let adminToken, managerToken, agentAToken, agentBToken;
let customerA, customerB;
let eligibleLoanA, noScheduleLoanA, closedLoanA, overdue30LoanA;

function signToken(user) {
  return jwt.sign({ id: user.id, email: user.email, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

async function apiRequest(method, urlPath, { token } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${expressBaseUrl}${urlPath}`, { method, headers });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function waitForMlReady(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/ready`);
      if (res.ok) return true;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

test.before(async () => {
  // Start Express app on ephemeral port
  await new Promise((resolve) => {
    expressServer = http.createServer(app);
    expressServer.listen(0, '127.0.0.1', () => {
      expressBaseUrl = `http://127.0.0.1:${expressServer.address().port}/api/v1`;
      resolve();
    });
  });

  // Start real FastAPI v3.0.0 service on local port 8019
  fastapiProc = spawn(
    PYTHON_BIN,
    ['-m', 'uvicorn', 'ml.api:app', '--host', '127.0.0.1', '--port', String(mlPort)],
    { cwd: ROOT_DIR, stdio: 'ignore' },
  );
  const mlUrl = `http://127.0.0.1:${mlPort}`;
  process.env.ML_SERVICE_URL = mlUrl;
  process.env.ML_SERVICE_TIMEOUT_MS = '5000';
  process.env.ML_PREDICTION_CACHE_TTL_MS = '30000';

  const ready = await waitForMlReady(mlUrl);
  assert.ok(ready, 'FastAPI v3 service failed to become ready');

  const suffix = Date.now();
  adminUser = await prisma.user.create({
    data: { name: 'Risk Admin', email: `risk-admin-${suffix}@test.local`, password: 'x', role: 'ADMIN' },
  });
  managerUser = await prisma.user.create({
    data: { name: 'Risk Manager', email: `risk-mgr-${suffix}@test.local`, password: 'x', role: 'MANAGER' },
  });
  agentA = await prisma.user.create({
    data: { name: 'Risk Agent A', email: `risk-ag-a-${suffix}@test.local`, password: 'x', role: 'COLLECTION_AGENT' },
  });
  agentB = await prisma.user.create({
    data: { name: 'Risk Agent B', email: `risk-ag-b-${suffix}@test.local`, password: 'x', role: 'COLLECTION_AGENT' },
  });
  created.users.push(adminUser.id, managerUser.id, agentA.id, agentB.id);

  adminToken = signToken(adminUser);
  managerToken = signToken(managerUser);
  agentAToken = signToken(agentA);
  agentBToken = signToken(agentB);

  customerA = await prisma.customer.create({
    data: { fullName: 'Risk Cust A', phone: '555-9901', assignedAgentId: agentA.id },
  });
  customerB = await prisma.customer.create({
    data: { fullName: 'Risk Cust B', phone: '555-9902', assignedAgentId: agentB.id },
  });
  created.customers.push(customerA.id, customerB.id);

  const now = new Date();
  const daysAgo = (d) => new Date(now.getTime() - d * 86_400_000);
  const daysAhead = (d) => new Date(now.getTime() + d * 86_400_000);

  // 1. Eligible loan for Customer A (1 installment due 10 days ahead, $0 paid, 0 overdue)
  eligibleLoanA = await prisma.loan.create({
    data: {
      customerId: customerA.id,
      principalAmount: 1000,
      interestRate: 10,
      totalAmount: 1100,
      amountPaid: 0,
      outstandingBalance: 1100,
      dueDate: daysAhead(60),
      status: 'ACTIVE',
      installmentFrequency: 'MONTHLY',
      installmentCount: 2,
      scheduleGeneratedAt: daysAgo(40),
      createdAt: daysAgo(40),
    },
  });
  await prisma.scheduleHistory.create({
    data: {
      loanId: eligibleLoanA.id,
      action: 'GENERATED',
      previousSchedule: [],
      newSchedule: [
        { installmentNumber: 1, dueDate: daysAhead(10).toISOString(), dueAmount: 550 },
        { installmentNumber: 2, dueDate: daysAhead(40).toISOString(), dueAmount: 550 },
      ],
      createdAt: daysAgo(40),
    },
  });
  await prisma.installment.createMany({
    data: [
      { loanId: eligibleLoanA.id, installmentNumber: 1, dueDate: daysAhead(10), dueAmount: 550, paidAmount: 0, status: 'PENDING' },
      { loanId: eligibleLoanA.id, installmentNumber: 2, dueDate: daysAhead(40), dueAmount: 550, paidAmount: 0, status: 'PENDING' },
    ],
  });

  // 2. Loan without schedule
  noScheduleLoanA = await prisma.loan.create({
    data: {
      customerId: customerA.id,
      principalAmount: 500,
      interestRate: 0,
      totalAmount: 500,
      amountPaid: 0,
      outstandingBalance: 500,
      dueDate: daysAhead(30),
      status: 'ACTIVE',
      createdAt: daysAgo(20),
    },
  });

  // 3. Already 30+ DPD loan
  overdue30LoanA = await prisma.loan.create({
    data: {
      customerId: customerA.id,
      principalAmount: 600,
      interestRate: 0,
      totalAmount: 600,
      amountPaid: 0,
      outstandingBalance: 600,
      dueDate: daysAgo(10),
      status: 'OVERDUE',
      installmentFrequency: 'MONTHLY',
      installmentCount: 2,
      scheduleGeneratedAt: daysAgo(80),
      createdAt: daysAgo(80),
    },
  });
  await prisma.scheduleHistory.create({
    data: {
      loanId: overdue30LoanA.id,
      action: 'GENERATED',
      previousSchedule: [],
      newSchedule: [
        { installmentNumber: 1, dueDate: daysAgo(45).toISOString(), dueAmount: 300 },
        { installmentNumber: 2, dueDate: daysAgo(15).toISOString(), dueAmount: 300 },
      ],
      createdAt: daysAgo(80),
    },
  });
  await prisma.installment.createMany({
    data: [
      { loanId: overdue30LoanA.id, installmentNumber: 1, dueDate: daysAgo(45), dueAmount: 300, paidAmount: 0, status: 'OVERDUE' },
      { loanId: overdue30LoanA.id, installmentNumber: 2, dueDate: daysAgo(15), dueAmount: 300, paidAmount: 0, status: 'OVERDUE' },
    ],
  });

  // 4. Closed loan
  closedLoanA = await prisma.loan.create({
    data: {
      customerId: customerA.id,
      principalAmount: 200,
      interestRate: 0,
      totalAmount: 200,
      amountPaid: 200,
      outstandingBalance: 0,
      dueDate: daysAgo(10),
      status: 'CLOSED',
      installmentFrequency: 'MONTHLY',
      installmentCount: 1,
      scheduleGeneratedAt: daysAgo(40),
      createdAt: daysAgo(40),
    },
  });
  await prisma.scheduleHistory.create({
    data: {
      loanId: closedLoanA.id,
      action: 'GENERATED',
      previousSchedule: [],
      newSchedule: [{ installmentNumber: 1, dueDate: daysAgo(10).toISOString(), dueAmount: 200 }],
      createdAt: daysAgo(40),
    },
  });
  const closedInst = await prisma.installment.create({
    data: { loanId: closedLoanA.id, installmentNumber: 1, dueDate: daysAgo(10), dueAmount: 200, paidAmount: 200, status: 'PAID', paidAt: daysAgo(12) },
  });
  const closedRep = await prisma.repayment.create({
    data: { loanId: closedLoanA.id, amount: 200, paymentDate: daysAgo(12), createdAt: daysAgo(12) },
  });
  await prisma.repaymentAllocation.create({
    data: { repaymentId: closedRep.id, installmentId: closedInst.id, allocatedAmount: 200, createdAt: daysAgo(12) },
  });
});

test.after(async () => {
  if (fastapiProc) {
    fastapiProc.kill();
  }
  if (created.customers.length > 0) {
    await prisma.customer.deleteMany({ where: { id: { in: created.customers } } });
  }
  if (created.users.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: created.users } } });
  }
  await prisma.$disconnect();
  if (expressServer) {
    await new Promise((resolve) => expressServer.close(resolve));
  }
});

test('Feature generation produces exact 16 features with zero PII or syntheticRiskProfile', async () => {
  const loan = await prisma.loan.findUnique({
    where: { id: eligibleLoanA.id },
    include: {
      customer: { select: { id: true, assignedAgentId: true } },
      scheduleHistories: { orderBy: { createdAt: 'asc' } },
      installments: {
        orderBy: { installmentNumber: 'asc' },
        include: { allocations: { include: { repayment: true } } },
      },
    },
  });

  const result = buildFeaturesForLoanAtObs(loan, new Date());
  assert.equal(result.eligible, true);
  assert.equal(Object.keys(result.features).length, 16);
  assert.equal(result.features.total_amount, 1100);
  assert.equal(result.features.installment_frequency, 'MONTHLY');
  assert.equal(result.features.installment_count, 2);
  assert.equal(result.features.outstanding_balance_at_obs, 1100);
  assert.equal(result.features.syntheticRiskProfile, undefined);
  assert.equal(result.features.email, undefined);
  assert.equal(result.features.fullName, undefined);
});

test('End-to-end prediction returns model_version 3.0.0 and threshold 0.45 for authorized roles', async () => {
  clearPredictionCache();

  // Admin
  const adminRes = await apiRequest('GET', `/loans/${eligibleLoanA.id}/risk`, { token: adminToken });
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.data.risk.prediction.model_version, '3.0.0');
  assert.equal(adminRes.data.risk.prediction.threshold_used, 0.45);
  assert.ok([0, 1].includes(adminRes.data.risk.prediction.predicted_class));
  assert.ok(adminRes.data.risk.prediction.probability >= 0 && adminRes.data.risk.prediction.probability <= 1);

  // Manager
  const mgrRes = await apiRequest('GET', `/risk/loans/${eligibleLoanA.id}`, { token: managerToken });
  assert.equal(mgrRes.status, 200);
  assert.equal(mgrRes.data.risk.prediction.model_version, '3.0.0');

  // Assigned Collection Agent A
  const agARes = await apiRequest('GET', `/loans/${eligibleLoanA.id}/risk`, { token: agentAToken });
  assert.equal(agARes.status, 200);
  assert.equal(agARes.data.risk.prediction.model_version, '3.0.0');

  // Health endpoint for ADMIN/MANAGER
  const healthRes = await apiRequest('GET', '/risk/health', { token: adminToken });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.data.mlService.ready, true);
  assert.equal(healthRes.data.mlService.model_version, '3.0.0');
});

test('RBAC: unassigned agent, portfolio endpoint, and unauthenticated requests are rejected', async () => {
  const unauth = await apiRequest('GET', `/loans/${eligibleLoanA.id}/risk`);
  assert.equal(unauth.status, 401);

  // Unassigned Agent B denied on Agent A's loan
  const agBRes = await apiRequest('GET', `/loans/${eligibleLoanA.id}/risk`, { token: agentBToken });
  assert.equal(agBRes.status, 403);

  // Collection agents denied portfolio risk and ML health endpoints
  const agPort = await apiRequest('GET', '/risk/portfolio', { token: agentAToken });
  assert.equal(agPort.status, 403);

  const agHealth = await apiRequest('GET', '/risk/health', { token: agentAToken });
  assert.equal(agHealth.status, 403);

  // Manager allowed portfolio risk
  const mgrPort = await apiRequest('GET', '/risk/portfolio?limit=10', { token: managerToken });
  assert.equal(mgrPort.status, 200);
  assert.ok(Array.isArray(mgrPort.data.predictions));
  assert.ok(Array.isArray(mgrPort.data.skipped));
});

test('Ineligible loans (no schedule, already 30+ DPD, closed) return 422 with clear reason codes', async () => {
  const rNoSched = await apiRequest('GET', `/loans/${noScheduleLoanA.id}/risk`, { token: adminToken });
  assert.equal(rNoSched.status, 422);
  assert.equal(rNoSched.data.code, 'NO_SCHEDULE');

  const r30 = await apiRequest('GET', `/loans/${overdue30LoanA.id}/risk`, { token: adminToken });
  assert.equal(r30.status, 422);
  assert.equal(r30.data.code, 'ALREADY_30_DPD');

  const rClosed = await apiRequest('GET', `/loans/${closedLoanA.id}/risk`, { token: adminToken });
  assert.equal(rClosed.status, 422);
  assert.equal(rClosed.data.code, 'LOAN_CLOSED');
});

test('ML service unavailability returns 503 without crashing Express', async () => {
  clearPredictionCache();
  const prevUrl = process.env.ML_SERVICE_URL;
  process.env.ML_SERVICE_URL = 'http://127.0.0.1:59999';
  process.env.ML_SERVICE_TIMEOUT_MS = '1000';
  try {
    const res = await apiRequest('GET', `/loans/${eligibleLoanA.id}/risk`, { token: adminToken });
    assert.equal(res.status, 503);
    assert.equal(res.data.code, 'ML_SERVICE_UNAVAILABLE');

    const healthRes = await apiRequest('GET', '/risk/health', { token: adminToken });
    assert.equal(healthRes.status, 503);
    assert.equal(healthRes.data.mlService.ready, false);
  } finally {
    process.env.ML_SERVICE_URL = prevUrl;
    process.env.ML_SERVICE_TIMEOUT_MS = '5000';
  }
});
