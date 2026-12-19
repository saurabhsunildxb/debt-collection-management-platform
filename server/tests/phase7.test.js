// server/tests/phase7.test.js
'use strict';
require('dotenv').config();

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const prisma = require('../src/config/prismaClient');
const authRoutes = require('../src/routes/authRoutes');

let server;
let baseUrl;
const created = { users: [], customers: [] };
let testUser;
let testToken;
let synCustomer;
let synLoan;

function signToken(user) {
  return jwt.sign({ id: user.id, email: user.email, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

test.before(async () => {
  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  const suffix = Date.now();
  testUser = await prisma.user.create({
    data: {
      name: 'Phase7 User',
      email: `phase7-${suffix}@test.local`,
      password: 'hashed-password',
      role: 'MANAGER',
      isActive: true,
    },
  });
  created.users.push(testUser.id);
  testToken = signToken(testUser);

  synCustomer = await prisma.customer.create({
    data: {
      fullName: 'Phase7 Synthetic Cust',
      phone: '555-7777',
      isSynthetic: true,
      syntheticKey: `P7-CUST-${suffix}`,
      syntheticRiskProfile: 'HIGH_RISK',
    },
  });
  created.customers.push(synCustomer.id);

  synLoan = await prisma.loan.create({
    data: {
      customerId: synCustomer.id,
      principalAmount: 1000,
      interestRate: 10,
      totalAmount: 1100,
      amountPaid: 0,
      outstandingBalance: 1100,
      dueDate: new Date(Date.now() + 30 * 86_400_000),
      status: 'ACTIVE',
      isSynthetic: true,
      syntheticKey: `P7-LOAN-${suffix}`,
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

test('Security headers are present on API responses', async () => {
  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('Customer and Loan endpoints strip internal synthetic metadata', async () => {
  const custRes = await fetch(`${baseUrl}/api/v1/customers/${synCustomer.id}`, {
    headers: { Authorization: `Bearer ${testToken}` },
  });
  assert.equal(custRes.status, 200);
  const custBody = await custRes.json();
  assert.equal(custBody.customer.isSynthetic, undefined);
  assert.equal(custBody.customer.syntheticKey, undefined);
  assert.equal(custBody.customer.syntheticRiskProfile, undefined);
  assert.equal(custBody.customer.loans[0].isSynthetic, undefined);
  assert.equal(custBody.customer.loans[0].syntheticKey, undefined);

  const loanRes = await fetch(`${baseUrl}/api/v1/loans/${synLoan.id}`, {
    headers: { Authorization: `Bearer ${testToken}` },
  });
  assert.equal(loanRes.status, 200);
  const loanBody = await loanRes.json();
  assert.equal(loanBody.loan.isSynthetic, undefined);
  assert.equal(loanBody.loan.syntheticKey, undefined);
});

test('Authenticate enforces live user isActive and live role changes immediately', async () => {
  // 1. Deactivate user in DB while JWT is still valid
  await prisma.user.update({ where: { id: testUser.id }, data: { isActive: false } });
  const deactRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
    headers: { Authorization: `Bearer ${testToken}` },
  });
  assert.equal(deactRes.status, 403);

  // 2. Reactivate but demote to COLLECTION_AGENT -> portfolio risk must immediately return 403
  await prisma.user.update({ where: { id: testUser.id }, data: { isActive: true, role: 'COLLECTION_AGENT' } });
  const demotedRes = await fetch(`${baseUrl}/api/v1/risk/portfolio`, {
    headers: { Authorization: `Bearer ${testToken}` },
  });
  assert.equal(demotedRes.status, 403);

  // Restore MANAGER role
  await prisma.user.update({ where: { id: testUser.id }, data: { role: 'MANAGER' } });
});

test('Login endpoint enforces rate limiting (429)', async () => {
  authRoutes.clearLoginRateLimit();
  try {
    let lastStatus = 0;
    for (let i = 0; i < 35; i += 1) {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@test.local', password: 'wrong' }),
      });
      lastStatus = res.status;
      if (lastStatus === 429) break;
    }
    assert.equal(lastStatus, 429);
  } finally {
    authRoutes.clearLoginRateLimit();
  }
});
