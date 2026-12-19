// server/tests/phase1.test.js
'use strict';
require('dotenv').config();

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const prisma = require('../src/config/prismaClient');

let server;
let baseUrl;

const createdIds = {
  users: [],
  customers: [],
};

function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  );
}

async function apiRequest(method, path, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

let adminUser;
let managerUser;
let agentA;
let agentB;
let adminToken;
let managerToken;
let agentAToken;
let agentBToken;

let customerA;
let customerB;

test.before(async () => {
  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
      resolve();
    });
  });

  const suffix = Date.now();
  adminUser = await prisma.user.create({
    data: {
      name: 'Test Admin',
      email: `test-admin-${suffix}@collecta.test`,
      password: 'hashed-password-placeholder',
      role: 'ADMIN',
    },
  });
  managerUser = await prisma.user.create({
    data: {
      name: 'Test Manager',
      email: `test-manager-${suffix}@collecta.test`,
      password: 'hashed-password-placeholder',
      role: 'MANAGER',
    },
  });
  agentA = await prisma.user.create({
    data: {
      name: 'Test Agent A',
      email: `test-agent-a-${suffix}@collecta.test`,
      password: 'hashed-password-placeholder',
      role: 'COLLECTION_AGENT',
    },
  });
  agentB = await prisma.user.create({
    data: {
      name: 'Test Agent B',
      email: `test-agent-b-${suffix}@collecta.test`,
      password: 'hashed-password-placeholder',
      role: 'COLLECTION_AGENT',
    },
  });

  createdIds.users.push(adminUser.id, managerUser.id, agentA.id, agentB.id);

  adminToken = signToken(adminUser);
  managerToken = signToken(managerUser);
  agentAToken = signToken(agentA);
  agentBToken = signToken(agentB);

  customerA = await prisma.customer.create({
    data: {
      fullName: 'Phase1 Customer A',
      phone: '555-0101',
      assignedAgentId: agentA.id,
    },
  });
  customerB = await prisma.customer.create({
    data: {
      fullName: 'Phase1 Customer B',
      phone: '555-0102',
      assignedAgentId: agentB.id,
    },
  });

  createdIds.customers.push(customerA.id, customerB.id);
});

test.after(async () => {
  if (createdIds.customers.length > 0) {
    await prisma.customer.deleteMany({
      where: { id: { in: createdIds.customers } },
    });
  }
  if (createdIds.users.length > 0) {
    await prisma.user.deleteMany({
      where: { id: { in: createdIds.users } },
    });
  }
  await prisma.$disconnect();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Monthly schedule generation with rounding and month-end clamping', async () => {
  const createRes = await apiRequest('POST', '/loans', {
    token: managerToken,
    body: {
      customerId: customerA.id,
      principalAmount: 1000,
      interestRate: 0,
      totalAmount: 1000,
      dueDate: '2027-03-31',
    },
  });
  assert.equal(createRes.status, 201);
  const loanId = createRes.data.loan.id;

  const schedRes = await apiRequest('POST', `/loans/${loanId}/schedule`, {
    token: managerToken,
    body: {
      installmentFrequency: 'MONTHLY',
      installmentCount: 3,
      firstDueDate: '2027-01-31',
      reason: 'Initial monthly schedule',
    },
  });
  assert.equal(schedRes.status, 201);
  assert.equal(schedRes.data.loan.installmentFrequency, 'MONTHLY');
  assert.equal(schedRes.data.loan.installmentCount, 3);
  assert.ok(schedRes.data.loan.scheduleGeneratedAt);
  assert.equal(schedRes.data.installments.length, 3);

  const amounts = schedRes.data.installments.map((i) => i.dueAmount);
  assert.deepEqual(amounts, [333.33, 333.33, 333.34]);

  const dates = schedRes.data.installments.map((i) => i.dueDate.slice(0, 10));
  assert.deepEqual(dates, ['2027-01-31', '2027-02-28', '2027-03-31']);

  assert.equal(schedRes.data.scheduleHistory.action, 'GENERATED');
  assert.equal(schedRes.data.scheduleHistory.changedById, managerUser.id);
});

test('Weekly schedule generation', async () => {
  const createRes = await apiRequest('POST', '/loans', {
    token: adminToken,
    body: {
      customerId: customerA.id,
      principalAmount: 400,
      interestRate: 0,
      totalAmount: 400,
      dueDate: '2027-02-01',
    },
  });
  assert.equal(createRes.status, 201);
  const loanId = createRes.data.loan.id;

  const schedRes = await apiRequest('POST', `/loans/${loanId}/schedule`, {
    token: adminToken,
    body: {
      installmentFrequency: 'WEEKLY',
      installmentCount: 4,
      firstDueDate: '2027-01-01',
    },
  });
  assert.equal(schedRes.status, 201);
  assert.equal(schedRes.data.installments.length, 4);
  assert.deepEqual(
    schedRes.data.installments.map((i) => i.dueAmount),
    [100, 100, 100, 100],
  );
  assert.deepEqual(
    schedRes.data.installments.map((i) => i.dueDate.slice(0, 10)),
    ['2027-01-01', '2027-01-08', '2027-01-15', '2027-01-22'],
  );
});

test('Custom schedule generation, update, and ScheduleHistory tracking', async () => {
  const createRes = await apiRequest('POST', '/loans', {
    token: managerToken,
    body: {
      customerId: customerA.id,
      principalAmount: 500,
      interestRate: 10,
      totalAmount: 550,
      dueDate: '2027-06-01',
    },
  });
  assert.equal(createRes.status, 201);
  const loanId = createRes.data.loan.id;

  const genRes = await apiRequest('POST', `/loans/${loanId}/schedule`, {
    token: managerToken,
    body: {
      installmentFrequency: 'CUSTOM',
      installments: [
        { installmentNumber: 1, dueDate: '2027-03-01', dueAmount: 200 },
        { installmentNumber: 2, dueDate: '2027-04-01', dueAmount: 350 },
      ],
      reason: 'Custom initial terms',
    },
  });
  assert.equal(genRes.status, 201);
  assert.equal(genRes.data.installments.length, 2);

  // Duplicate POST should fail with 409
  const dupGenRes = await apiRequest('POST', `/loans/${loanId}/schedule`, {
    token: managerToken,
    body: {
      installmentFrequency: 'MONTHLY',
      installmentCount: 2,
      firstDueDate: '2027-03-01',
    },
  });
  assert.equal(dupGenRes.status, 409);

  // Update schedule with PUT
  const updRes = await apiRequest('PUT', `/loans/${loanId}/schedule`, {
    token: adminToken,
    body: {
      installmentFrequency: 'CUSTOM',
      installments: [
        { installmentNumber: 1, dueDate: '2027-03-15', dueAmount: 150 },
        { installmentNumber: 2, dueDate: '2027-04-15', dueAmount: 200 },
        { installmentNumber: 3, dueDate: '2027-05-15', dueAmount: 200 },
      ],
      reason: 'Restructured into 3 payments',
    },
  });
  assert.equal(updRes.status, 200);
  assert.equal(updRes.data.installments.length, 3);
  assert.equal(updRes.data.scheduleHistory.action, 'UPDATED');
  assert.equal(updRes.data.scheduleHistory.previousSchedule.length, 2);
  assert.equal(updRes.data.scheduleHistory.newSchedule.length, 3);

  const histRes = await apiRequest('GET', `/loans/${loanId}/schedule-history`, {
    token: agentAToken,
  });
  assert.equal(histRes.status, 200);
  assert.equal(histRes.data.scheduleHistory.length, 2);
});

test('Invalid schedule rejection', async () => {
  const createRes = await apiRequest('POST', '/loans', {
    token: managerToken,
    body: {
      customerId: customerA.id,
      principalAmount: 300,
      interestRate: 0,
      totalAmount: 300,
      dueDate: '2027-05-01',
    },
  });
  const loanId = createRes.data.loan.id;

  // Sum mismatch
  const badSum = await apiRequest('POST', `/loans/${loanId}/schedule`, {
    token: managerToken,
    body: {
      installmentFrequency: 'CUSTOM',
      installments: [
        { installmentNumber: 1, dueDate: '2027-02-01', dueAmount: 100 },
        { installmentNumber: 2, dueDate: '2027-03-01', dueAmount: 150 },
      ],
    },
  });
  assert.equal(badSum.status, 400);

  // Duplicate installmentNumber
  const dupNum = await apiRequest('POST', `/loans/${loanId}/schedule`, {
    token: managerToken,
    body: {
      installmentFrequency: 'CUSTOM',
      installments: [
        { installmentNumber: 1, dueDate: '2027-02-01', dueAmount: 150 },
        { installmentNumber: 1, dueDate: '2027-03-01', dueAmount: 150 },
      ],
    },
  });
  assert.equal(dupNum.status, 400);

  // Invalid date
  const badDate = await apiRequest('POST', `/loans/${loanId}/schedule`, {
    token: managerToken,
    body: {
      installmentFrequency: 'MONTHLY',
      installmentCount: 3,
      firstDueDate: 'not-a-date',
    },
  });
  assert.equal(badDate.status, 400);

  // Negative amount
  const negAmt = await apiRequest('POST', `/loans/${loanId}/schedule`, {
    token: managerToken,
    body: {
      installmentFrequency: 'CUSTOM',
      installments: [
        { installmentNumber: 1, dueDate: '2027-02-01', dueAmount: -50 },
        { installmentNumber: 2, dueDate: '2027-03-01', dueAmount: 350 },
      ],
    },
  });
  assert.equal(negAmt.status, 400);
});

test('Full payment, partial payment, multi-installment allocation, multi-repayment per installment, and overpayment rejection', async () => {
  const createRes = await apiRequest('POST', '/loans', {
    token: managerToken,
    body: {
      customerId: customerA.id,
      principalAmount: 300,
      interestRate: 0,
      totalAmount: 300,
      dueDate: '2027-04-01',
    },
  });
  const loanId = createRes.data.loan.id;

  const schedRes = await apiRequest('POST', `/loans/${loanId}/schedule`, {
    token: managerToken,
    body: {
      installmentFrequency: 'MONTHLY',
      installmentCount: 3,
      firstDueDate: '2027-01-01',
    },
  });
  const [inst1, inst2, inst3] = schedRes.data.installments;

  // 1. Partial payment on inst1 ($40 of $100)
  const pay1 = await apiRequest('POST', '/repayments', {
    token: agentAToken,
    body: {
      loanId,
      amount: 40,
      paymentDate: '2027-01-02',
      notes: 'Partial 1',
      allocations: [{ installmentId: inst1.id, amount: 40 }],
    },
  });
  assert.equal(pay1.status, 201);
  assert.equal(pay1.data.loan.amountPaid, 40);
  assert.equal(pay1.data.loan.outstandingBalance, 260);
  assert.equal(pay1.data.loan.status, 'ACTIVE');

  const inst1After1 = await apiRequest('GET', `/installments/${inst1.id}`, { token: agentAToken });
  assert.equal(inst1After1.status, 200);
  assert.equal(inst1After1.data.installment.paidAmount, 40);
  assert.equal(inst1After1.data.installment.status, 'PARTIALLY_PAID');
  assert.equal(inst1After1.data.installment.paidAt, null);

  // 2. Second payment ($160) allocated across inst1 ($60, completing it) and inst2 ($100, full payment)
  const pay2 = await apiRequest('POST', '/repayments', {
    token: agentAToken,
    body: {
      loanId,
      amount: 160,
      paymentDate: '2027-02-01',
      notes: 'Completes #1 and pays #2',
      allocations: [
        { installmentId: inst1.id, amount: 60 },
        { installmentId: inst2.id, amount: 100 },
      ],
    },
  });
  assert.equal(pay2.status, 201);
  assert.equal(pay2.data.loan.amountPaid, 200);
  assert.equal(pay2.data.loan.outstandingBalance, 100);

  const listInst = await apiRequest('GET', `/loans/${loanId}/installments`, { token: agentAToken });
  assert.equal(listInst.status, 200);
  const [u1, u2, u3] = listInst.data.installments;
  assert.equal(u1.status, 'PAID');
  assert.equal(u1.paidAmount, 100);
  assert.ok(u1.paidAt);
  assert.equal(u1.allocations.length, 2);

  assert.equal(u2.status, 'PAID');
  assert.equal(u2.paidAmount, 100);
  assert.ok(u2.paidAt);

  assert.equal(u3.status, 'PENDING');
  assert.equal(u3.paidAmount, 0);

  // 3. Overpayment rejections:
  // 3a. Exceeds loan outstandingBalance ($100 remaining)
  const overLoan = await apiRequest('POST', '/repayments', {
    token: agentAToken,
    body: { loanId, amount: 101 },
  });
  assert.equal(overLoan.status, 400);

  // 3b. Allocation exceeds repayment amount
  const overRepay = await apiRequest('POST', '/repayments', {
    token: agentAToken,
    body: {
      loanId,
      amount: 50,
      allocations: [{ installmentId: inst3.id, amount: 60 }],
    },
  });
  assert.equal(overRepay.status, 400);

  // 3c. Allocation exceeds remaining installment balance (inst1 is already PAID)
  const overInst = await apiRequest('POST', '/repayments', {
    token: agentAToken,
    body: {
      loanId,
      amount: 50,
      allocations: [{ installmentId: inst1.id, amount: 10 }],
    },
  });
  assert.equal(overInst.status, 400);

  // 3d. Duplicate installmentId in same request
  const dupAlloc = await apiRequest('POST', '/repayments', {
    token: agentAToken,
    body: {
      loanId,
      amount: 50,
      allocations: [
        { installmentId: inst3.id, amount: 25 },
        { installmentId: inst3.id, amount: 25 },
      ],
    },
  });
  assert.equal(dupAlloc.status, 400);

  // 3e. Replacing schedule after payments allocated is rejected
  const replaceAfterPay = await apiRequest('PUT', `/loans/${loanId}/schedule`, {
    token: adminToken,
    body: {
      installmentFrequency: 'MONTHLY',
      installmentCount: 2,
      firstDueDate: '2027-01-01',
    },
  });
  assert.equal(replaceAfterPay.status, 400);

  // 4. Existing workflow: repayment WITHOUT allocations does NOT auto-allocate, then explicit allocation works
  const unallocPay = await apiRequest('POST', '/repayments', {
    token: agentAToken,
    body: {
      loanId,
      amount: 100,
      paymentDate: '2027-03-01',
      notes: 'Unallocated final payment',
    },
  });
  assert.equal(unallocPay.status, 201);
  assert.equal(unallocPay.data.loan.outstandingBalance, 0);
  assert.equal(unallocPay.data.loan.status, 'CLOSED');

  // Verify inst3 is still PENDING because we didn't auto-allocate
  const inst3Before = await apiRequest('GET', `/loans/${loanId}/installments/${inst3.id}`, { token: agentAToken });
  assert.equal(inst3Before.data.installment.status, 'PENDING');

  // Now explicitly allocate that repayment to inst3
  const allocRes = await apiRequest('POST', `/repayments/${unallocPay.data.repayment.id}/allocations`, {
    token: agentAToken,
    body: {
      allocations: [{ installmentId: inst3.id, amount: 100 }],
    },
  });
  assert.equal(allocRes.status, 201);

  // Duplicate allocation on same repayment + installment must fail (400 or 409)
  const dupAllocExisting = await apiRequest('POST', `/repayments/${unallocPay.data.repayment.id}/allocations`, {
    token: agentAToken,
    body: {
      allocations: [{ installmentId: inst3.id, amount: 10 }],
    },
  });
  assert.ok([400, 409].includes(dupAllocExisting.status));

  const inst3After = await apiRequest('GET', `/loans/${loanId}/installments/${inst3.id}`, { token: agentAToken });
  assert.equal(inst3After.data.installment.status, 'PAID');
  assert.equal(inst3After.data.installment.paidAmount, 100);
});

test('Role-based access control on installments, schedules, and repayments', async () => {
  const createRes = await apiRequest('POST', '/loans', {
    token: managerToken,
    body: {
      customerId: customerB.id,
      principalAmount: 200,
      interestRate: 0,
      totalAmount: 200,
      dueDate: '2027-04-01',
    },
  });
  const loanBId = createRes.data.loan.id;

  // Collection agent cannot generate or update schedules
  const agentGen = await apiRequest('POST', `/loans/${loanBId}/schedule`, {
    token: agentBToken,
    body: {
      installmentFrequency: 'MONTHLY',
      installmentCount: 2,
      firstDueDate: '2027-02-01',
    },
  });
  assert.equal(agentGen.status, 403);

  // Manager generates schedule for Customer B's loan
  const mgrGen = await apiRequest('POST', `/loans/${loanBId}/schedule`, {
    token: managerToken,
    body: {
      installmentFrequency: 'MONTHLY',
      installmentCount: 2,
      firstDueDate: '2027-02-01',
    },
  });
  assert.equal(mgrGen.status, 201);
  const instB1Id = mgrGen.data.installments[0].id;

  // Agent A (not assigned to Customer B) is denied access to Customer B's loan installments, history, and repayments
  const aList = await apiRequest('GET', `/loans/${loanBId}/installments`, { token: agentAToken });
  assert.equal(aList.status, 403);

  const aDetail = await apiRequest('GET', `/installments/${instB1Id}`, { token: agentAToken });
  assert.equal(aDetail.status, 403);

  const aHist = await apiRequest('GET', `/loans/${loanBId}/schedule-history`, { token: agentAToken });
  assert.equal(aHist.status, 403);

  const aPay = await apiRequest('POST', '/repayments', {
    token: agentAToken,
    body: {
      loanId: loanBId,
      amount: 50,
      allocations: [{ installmentId: instB1Id, amount: 50 }],
    },
  });
  assert.equal(aPay.status, 403);

  // Agent B (assigned to Customer B) is allowed
  const bList = await apiRequest('GET', `/loans/${loanBId}/installments`, { token: agentBToken });
  assert.equal(bList.status, 200);
  assert.equal(bList.data.installments.length, 2);

  const bPay = await apiRequest('POST', '/repayments', {
    token: agentBToken,
    body: {
      loanId: loanBId,
      amount: 100,
      allocations: [{ installmentId: instB1Id, amount: 100 }],
    },
  });
  assert.equal(bPay.status, 201);

  // Agent A cannot allocate Agent B's repayment
  const aAlloc = await apiRequest('POST', `/repayments/${bPay.data.repayment.id}/allocations`, {
    token: agentAToken,
    body: { allocations: [{ installmentId: mgrGen.data.installments[1].id, amount: 10 }] },
  });
  assert.equal(aAlloc.status, 403);
});
