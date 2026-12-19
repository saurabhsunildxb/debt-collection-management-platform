// server/scripts/generateSyntheticData.js
'use strict';
require('dotenv').config();

const crypto = require('node:crypto');
const { PrismaClient, Prisma } = require('@prisma/client');

const prisma = new PrismaClient();

// ─── Fixed Simulation Window ──────────────────────────────────────────────────
const SIM_START = new Date('2025-01-01T00:00:00.000Z');
const SIM_END = new Date('2026-12-14T00:00:00.000Z');
const DAY_MS = 86_400_000;

// ─── Seeded PRNG (Mulberry32) ─────────────────────────────────────────────────
class SeededRng {
  constructor(seed) {
    this.state = seed >>> 0;
  }

  next() {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(min, max) {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  float(min, max) {
    return min + this.next() * (max - min);
  }

  pick(arr) {
    return arr[Math.floor(this.next() * arr.length)];
  }

  weighted(items, weights) {
    const total = weights.reduce((a, b) => a + b, 0);
    let r = this.next() * total;
    for (let i = 0; i < items.length; i += 1) {
      r -= weights[i];
      if (r <= 0) return items[i];
    }
    return items[items.length - 1];
  }
}

function deterministicUuid(seed, label) {
  const hash = crypto.createHash('sha256').update(`${seed}:${label}`).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `4${hash.slice(13, 16)}`,
    `8${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join('-');
}

function toDecimal(cents) {
  return new Prisma.Decimal(cents).div(100);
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

function clampDate(date, minDate, maxDate) {
  const t = date.getTime();
  if (t < minDate.getTime()) return new Date(minDate.getTime());
  if (t > maxDate.getTime()) return new Date(maxDate.getTime());
  return date;
}

// ─── Fictional Identity Pools (Synthetic Only) ────────────────────────────────
const FIRST_NAMES = [
  'Aarav', 'Aditi', 'Akshay', 'Ananya', 'Arjun', 'Bhavna', 'Chirag', 'Deepak',
  'Divya', 'Esha', 'Farhan', 'Gaurav', 'Harsh', 'Ishaan', 'Jaya', 'Karan',
  'Kavita', 'Kunal', 'Lakshmi', 'Manish', 'Meera', 'Nikhil', 'Nisha', 'Omkar',
  'Pooja', 'Pranav', 'Priya', 'Rahul', 'Rashi', 'Rohan', 'Sakshi', 'Sanjay',
  'Shreya', 'Siddharth', 'Sneha', 'Suresh', 'Tanvi', 'Tarun', 'Varun', 'Vidya',
  'Liam', 'Noah', 'Oliver', 'Elijah', 'Maya', 'Zara', 'Elena', 'Marcus',
];

const LAST_NAMES = [
  'Agarwal', 'Banerjee', 'Bhat', 'Choudhary', 'Das', 'Desai', 'Deshpande', 'Dutta',
  'Ghosh', 'Gupta', 'Iyer', 'Jain', 'Joshi', 'Kapoor', 'Kulkarni', 'Kumar',
  'Malhotra', 'Mehta', 'Menon', 'Mishra', 'Nair', 'Patel', 'Pillai', 'Rao',
  'Reddy', 'Saxena', 'Shah', 'Sharma', 'Singh', 'Sinha', 'Thakur', 'Tiwari',
  'Verma', 'Yadav', 'Bennett', 'Carter', 'Foster', 'Hayes', 'Mitchell', 'Parker',
];

const CITIES = [
  'Mumbai', 'Delhi', 'Bengaluru', 'Hyderabad', 'Chennai', 'Pune', 'Kolkata',
  'Ahmedabad', 'Jaipur', 'Surat', 'Lucknow', 'Kochi', 'Indore', 'Chandigarh',
];

const LOAN_PURPOSES = [
  'PERSONAL', 'BUSINESS', 'EDUCATION', 'MEDICAL',
  'HOME_IMPROVEMENT', 'DEBT_CONSOLIDATION', 'VEHICLE', 'OTHER',
];

// ─── Risk Profile Configurations ──────────────────────────────────────────────
const RISK_PROFILES = {
  LOW_RISK: {
    weight: 0.35,
    incomeRange: [380000, 1200000], // cents ($3,800 - $12,000)
    employmentWeights: [
      ['EMPLOYED', 'SELF_EMPLOYED', 'RETIRED', 'PART_TIME', 'UNEMPLOYED'],
      [0.72, 0.16, 0.08, 0.04, 0.0],
    ],
    tenureRange: [24, 180],
    dtiRange: [0.05, 0.20],
    rateRange: [7.5, 13.5],
    pOnTime: 0.91,
    pLate: 0.06,
    pPartial: 0.02,
    pMiss: 0.01,
    pBundle: 0.12,
    lateDaysRange: [2, 10],
    earlyDaysRange: [-6, 1],
    activitiesPerLoan: [0, 2],
  },
  MEDIUM_RISK: {
    weight: 0.30,
    incomeRange: [220000, 650000],
    employmentWeights: [
      ['EMPLOYED', 'SELF_EMPLOYED', 'PART_TIME', 'RETIRED', 'UNEMPLOYED'],
      [0.52, 0.25, 0.15, 0.06, 0.02],
    ],
    tenureRange: [10, 96],
    dtiRange: [0.15, 0.35],
    rateRange: [11.5, 18.5],
    pOnTime: 0.63,
    pLate: 0.21,
    pPartial: 0.11,
    pMiss: 0.05,
    pBundle: 0.08,
    lateDaysRange: [4, 22],
    earlyDaysRange: [-3, 2],
    activitiesPerLoan: [2, 5],
  },
  HIGH_RISK: {
    weight: 0.22,
    incomeRange: [140000, 420000],
    employmentWeights: [
      ['EMPLOYED', 'SELF_EMPLOYED', 'PART_TIME', 'UNEMPLOYED', 'RETIRED'],
      [0.32, 0.28, 0.24, 0.12, 0.04],
    ],
    tenureRange: [2, 48],
    dtiRange: [0.25, 0.50],
    rateRange: [16.5, 25.5],
    pOnTime: 0.30,
    pLate: 0.35,
    pPartial: 0.20,
    pMiss: 0.15,
    pBundle: 0.04,
    lateDaysRange: [7, 45],
    earlyDaysRange: [-1, 2],
    activitiesPerLoan: [4, 8],
  },
  VERY_HIGH_RISK: {
    weight: 0.13,
    incomeRange: [90000, 280000],
    employmentWeights: [
      ['UNEMPLOYED', 'PART_TIME', 'SELF_EMPLOYED', 'EMPLOYED', 'RETIRED'],
      [0.35, 0.30, 0.20, 0.12, 0.03],
    ],
    tenureRange: [0, 24],
    dtiRange: [0.35, 0.65],
    rateRange: [22.0, 32.0],
    pOnTime: 0.12,
    pLate: 0.24,
    pPartial: 0.24,
    pMiss: 0.40,
    pBundle: 0.02,
    lateDaysRange: [15, 75],
    earlyDaysRange: [0, 2],
    activitiesPerLoan: [6, 12],
  },
};

function parseArgs(argv) {
  const opts = {
    seed: 20261214,
    customers: 750,
    loans: 1500,
    targetActivities: 6000,
    dryRun: false,
    allowNonLocal: false,
  };

  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--allow-non-local') opts.allowNonLocal = true;
    else if (arg.startsWith('--seed=')) opts.seed = Number(arg.split('=')[1]);
    else if (arg.startsWith('--customers=')) opts.customers = Number(arg.split('=')[1]);
    else if (arg.startsWith('--loans=')) opts.loans = Number(arg.split('=')[1]);
    else if (arg.startsWith('--target-activities=')) opts.targetActivities = Number(arg.split('=')[1]);
  }
  return opts;
}

function assertLocalDatabase(allowNonLocal) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error('DATABASE_URL is not set.');
  }
  const parsed = new URL(dbUrl);
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (!isLocal && !allowNonLocal) {
    throw new Error(
      `Refusing to run synthetic generator against non-local database host "${host}". Pass --allow-non-local to override.`,
    );
  }
  return { host, dbName: parsed.pathname.replace(/^\//, '') };
}

function buildInstallmentPlan(rng, totalCents, createdAt, frequency) {
  const items = [];
  if (frequency === 'MONTHLY') {
    const count = rng.pick([6, 9, 12, 15]);
    const firstDue = addMonthsUTC(createdAt, 1);
    const base = Math.floor(totalCents / count);
    const rem = totalCents % count;
    for (let i = 0; i < count; i += 1) {
      items.push({
        installmentNumber: i + 1,
        dueDate: addMonthsUTC(firstDue, i),
        dueCents: i === count - 1 ? base + rem : base,
      });
    }
    return { items, termMonths: count };
  }

  if (frequency === 'WEEKLY') {
    const count = rng.pick([8, 12, 16]);
    const firstDue = addDaysUTC(createdAt, 7);
    const base = Math.floor(totalCents / count);
    const rem = totalCents % count;
    for (let i = 0; i < count; i += 1) {
      items.push({
        installmentNumber: i + 1,
        dueDate: addDaysUTC(firstDue, i * 7),
        dueCents: i === count - 1 ? base + rem : base,
      });
    }
    return { items, termMonths: Math.max(1, Math.round(count / 4)) };
  }

  // CUSTOM: 5 to 10 installments with irregular intervals and varied proportions
  const count = rng.int(5, 10);
  const props = Array.from({ length: count }, () => rng.float(0.6, 1.5));
  const propSum = props.reduce((a, b) => a + b, 0);
  const dueCentsList = props.map((p) => Math.max(100, Math.round((p / propSum) * totalCents)));
  const headSum = dueCentsList.slice(0, -1).reduce((a, b) => a + b, 0);
  dueCentsList[count - 1] = Math.max(100, totalCents - headSum);

  // If rounding caused headSum >= totalCents, adjust proportionally
  const actualSum = dueCentsList.reduce((a, b) => a + b, 0);
  if (actualSum !== totalCents) {
    dueCentsList[count - 1] += (totalCents - actualSum);
  }

  let cursor = createdAt;
  for (let i = 0; i < count; i += 1) {
    cursor = addDaysUTC(cursor, rng.int(15, 42));
    items.push({
      installmentNumber: i + 1,
      dueDate: cursor,
      dueCents: dueCentsList[i],
    });
  }
  const spanDays = Math.round((cursor.getTime() - createdAt.getTime()) / DAY_MS);
  return { items, termMonths: Math.max(1, Math.round(spanDays / 30)) };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dbInfo = assertLocalDatabase(opts.allowNonLocal);
  const rng = new SeededRng(opts.seed);

  console.log(`Target DB: ${dbInfo.host}/${dbInfo.dbName} | Seed: ${opts.seed} | Dry-run: ${opts.dryRun}`);

  const [
    existingCustomers,
    existingLoans,
    existingInstallments,
    existingRepayments,
    existingActivities,
    agents,
    managerOrAdmin,
    existingCustKeys,
    existingLoanKeys,
  ] = await Promise.all([
    prisma.customer.count(),
    prisma.loan.count(),
    prisma.installment.count(),
    prisma.repayment.count(),
    prisma.collectionActivity.count(),
    prisma.user.findMany({
      where: { role: 'COLLECTION_AGENT', isActive: true },
      orderBy: { email: 'asc' },
      select: { id: true, name: true, email: true },
    }),
    prisma.user.findFirst({
      where: { role: { in: ['ADMIN', 'MANAGER'] }, isActive: true },
      orderBy: { role: 'asc' },
      select: { id: true },
    }),
    prisma.customer.findMany({
      where: { syntheticKey: { not: null } },
      select: { syntheticKey: true },
    }),
    prisma.loan.findMany({
      where: { syntheticKey: { not: null } },
      select: { syntheticKey: true },
    }),
  ]);

  if (agents.length === 0) {
    throw new Error('No active COLLECTION_AGENT users found. Seed users before generating synthetic data.');
  }

  const missingCustomers = Math.max(0, opts.customers - existingCustomers);
  const missingLoans = Math.max(0, opts.loans - existingLoans);
  const missingActivitiesTarget = Math.max(0, opts.targetActivities - existingActivities);

  console.log('Existing counts:', {
    customers: existingCustomers,
    loans: existingLoans,
    installments: existingInstallments,
    repayments: existingRepayments,
    activities: existingActivities,
  });
  console.log('Missing targets to generate:', {
    customers: missingCustomers,
    loans: missingLoans,
    targetNewActivities: missingActivitiesTarget,
  });

  if (missingCustomers === 0 && missingLoans === 0) {
    console.log('Database already meets or exceeds customer and loan targets. Nothing to generate.');
    return;
  }

  const existingCustKeySet = new Set(existingCustKeys.map((c) => c.syntheticKey));
  const existingLoanKeySet = new Set(existingLoanKeys.map((l) => l.syntheticKey));

  // ── 1. Generate Synthetic Customers ──────────────────────────────────────────
  const profileNames = Object.keys(RISK_PROFILES);
  const profileWeights = profileNames.map((k) => RISK_PROFILES[k].weight);

  const syntheticCustomers = [];
  for (let i = 1; i <= missingCustomers; i += 1) {
    const syntheticKey = `SYN-${opts.seed}-CUST-${String(i).padStart(4, '0')}`;
    if (existingCustKeySet.has(syntheticKey)) continue;

    const riskProfile = rng.weighted(profileNames, profileWeights);
    const cfg = RISK_PROFILES[riskProfile];

    const firstName = rng.pick(FIRST_NAMES);
    const lastName = rng.pick(LAST_NAMES);
    const fullName = `${firstName} ${lastName}`;
    const monthlyIncomeCents = Math.round(rng.int(cfg.incomeRange[0], cfg.incomeRange[1]) / 5000) * 5000;
    const employmentStatus = rng.weighted(cfg.employmentWeights[0], cfg.employmentWeights[1]);
    const employmentTenureMonths = employmentStatus === 'UNEMPLOYED'
      ? 0
      : rng.int(cfg.tenureRange[0], cfg.tenureRange[1]);
    const obligationsCents = Math.round(monthlyIncomeCents * rng.float(cfg.dtiRange[0], cfg.dtiRange[1]));
    const assignedAgent = rng.pick(agents);

    syntheticCustomers.push({
      id: deterministicUuid(opts.seed, syntheticKey),
      fullName,
      email: `syn.${opts.seed}.${i}@synthetic.collecta.local`,
      phone: `+1-555-${String(900 + (i % 99)).padStart(3, '0')}-${String(1000 + (i % 8999)).padStart(4, '0')}`,
      address: `${rng.int(10, 999)} Synthetic Ave, ${rng.pick(CITIES)}`,
      nationalId: `SYN-ID-${opts.seed}-${String(i).padStart(5, '0')}`,
      monthlyIncome: toDecimal(monthlyIncomeCents),
      employmentStatus,
      employmentTenureMonths,
      existingMonthlyObligations: toDecimal(obligationsCents),
      isSynthetic: true,
      syntheticKey,
      syntheticRiskProfile: riskProfile,
      assignedAgentId: assignedAgent.id,
      _incomeCents: monthlyIncomeCents,
      _obligationsCents: obligationsCents,
    });
  }

  // If no new customers were needed (e.g. partial run), fall back to existing synthetic customers
  const borrowerPool = syntheticCustomers.length > 0
    ? syntheticCustomers
    : await prisma.customer.findMany({
        where: { isSynthetic: true },
        select: {
          id: true,
          assignedAgentId: true,
          monthlyIncome: true,
          existingMonthlyObligations: true,
          syntheticRiskProfile: true,
        },
      });

  // ── 2. Generate Loans, Installments, Repayments, Allocations, Activities ────
  const loansToInsert = [];
  const installmentsToInsert = [];
  const repaymentsToInsert = [];
  const allocationsToInsert = [];
  const scheduleHistoriesToInsert = [];
  const activitiesToInsert = [];

  const avgActivitiesPerLoan = missingLoans > 0 ? missingActivitiesTarget / missingLoans : 0;

  for (let lIdx = 1; lIdx <= missingLoans; lIdx += 1) {
    const loanKey = `SYN-${opts.seed}-LOAN-${String(lIdx).padStart(5, '0')}`;
    if (existingLoanKeySet.has(loanKey)) continue;

    // Ensure every synthetic customer gets at least 1 loan first, then distribute randomly
    const customer = lIdx <= borrowerPool.length
      ? borrowerPool[lIdx - 1]
      : rng.pick(borrowerPool);

    const riskProfile = customer.syntheticRiskProfile || 'MEDIUM_RISK';
    const cfg = RISK_PROFILES[riskProfile];
    const incomeCents = customer._incomeCents || Math.round(Number(customer.monthlyIncome || 3000) * 100);

    // Principal correlated with borrower income (0.8x to 4.2x monthly income, clamped $500 - $25,000)
    const rawPrincipalCents = incomeCents * rng.float(0.8, 4.2);
    const principalCents = Math.min(2_500_000, Math.max(50_000, Math.round(rawPrincipalCents / 5000) * 5000));
    const interestRate = Math.round(rng.float(cfg.rateRange[0], cfg.rateRange[1]) * 100) / 100;
    const totalCents = Math.round(principalCents * (1 + interestRate / 100));

    // Loan createdAt between SIM_START and 2026-10-15 (so most loans have 2-23 months of history)
    const maxOriginationOffset = Math.floor((SIM_END.getTime() - 60 * DAY_MS - SIM_START.getTime()) / DAY_MS);
    const createdAt = addDaysUTC(SIM_START, rng.int(0, maxOriginationOffset));

    const frequency = rng.weighted(['MONTHLY', 'WEEKLY', 'CUSTOM'], [0.65, 0.25, 0.10]);
    const { items: planItems, termMonths } = buildInstallmentPlan(rng, totalCents, createdAt, frequency);
    const loanDueDate = planItems[planItems.length - 1].dueDate;
    const loanPurpose = rng.pick(LOAN_PURPOSES);
    const loanId = deterministicUuid(opts.seed, loanKey);

    // Build installment objects for simulation
    const loanInstallments = planItems.map((p) => ({
      id: deterministicUuid(opts.seed, `${loanKey}-INST-${p.installmentNumber}`),
      loanId,
      installmentNumber: p.installmentNumber,
      dueDate: p.dueDate,
      dueAmount: toDecimal(p.dueCents),
      paidAmount: toDecimal(0),
      status: 'PENDING',
      paidAt: null,
      createdAt,
      updatedAt: createdAt,
      _dueCents: p.dueCents,
      _paidCents: 0,
    }));

    // Simulate repayments chronologically
    let loanPaidCents = 0;
    let repaymentSeq = 0;
    let maxDaysOverdue = 0;

    for (let i = 0; i < loanInstallments.length; i += 1) {
      const inst = loanInstallments[i];
      if (inst._paidCents >= inst._dueCents) continue; // already paid via earlier bundle

      const canBePaidEarly = inst.dueDate.getTime() <= SIM_END.getTime() + 6 * DAY_MS;
      if (!canBePaidEarly) continue;

      const roll = rng.next();
      let outcomeType;
      if (roll < cfg.pOnTime) outcomeType = 'ON_TIME';
      else if (roll < cfg.pOnTime + cfg.pLate) outcomeType = 'LATE';
      else if (roll < cfg.pOnTime + cfg.pLate + cfg.pPartial) outcomeType = 'PARTIAL';
      else outcomeType = 'MISS';

      if (outcomeType === 'MISS') {
        if (inst.dueDate.getTime() < SIM_END.getTime()) {
          inst.status = 'OVERDUE';
          const overdueDays = Math.floor((SIM_END.getTime() - inst.dueDate.getTime()) / DAY_MS);
          if (overdueDays > maxDaysOverdue) maxDaysOverdue = overdueDays;
        }
        continue;
      }

      if (outcomeType === 'ON_TIME' || outcomeType === 'LATE') {
        const offsetDays = outcomeType === 'ON_TIME'
          ? rng.int(cfg.earlyDaysRange[0], cfg.earlyDaysRange[1])
          : rng.int(cfg.lateDaysRange[0], cfg.lateDaysRange[1]);

        const candidatePayDate = addDaysUTC(inst.dueDate, offsetDays);
        if (candidatePayDate.getTime() > SIM_END.getTime()) {
          // Due date was near SIM_END and late payment hasn't happened yet
          if (inst.dueDate.getTime() < SIM_END.getTime()) {
            inst.status = 'OVERDUE';
          }
          continue;
        }
        const paymentDate = clampDate(candidatePayDate, addDaysUTC(createdAt, 1), SIM_END);

        // Occasionally bundle current + next installment into a single multi-installment repayment
        const nextInst = loanInstallments[i + 1];
        const shouldBundle = nextInst
          && nextInst._paidCents === 0
          && nextInst.dueDate.getTime() <= SIM_END.getTime() + 30 * DAY_MS
          && rng.next() < cfg.pBundle;

        repaymentSeq += 1;
        const repKey = `SYN-${opts.seed}-REP-${lIdx}-${repaymentSeq}`;
        const repId = deterministicUuid(opts.seed, repKey);

        const alloc1Cents = inst._dueCents - inst._paidCents;
        const alloc2Cents = shouldBundle ? nextInst._dueCents : 0;
        const repTotalCents = alloc1Cents + alloc2Cents;

        repaymentsToInsert.push({
          id: repId,
          loanId,
          amount: toDecimal(repTotalCents),
          paymentDate,
          notes: shouldBundle
            ? `Synthetic bundled payment (#${inst.installmentNumber} & #${nextInst.installmentNumber})`
            : `Synthetic installment #${inst.installmentNumber} payment`,
          isSynthetic: true,
          syntheticKey: repKey,
          createdAt: paymentDate,
        });

        allocationsToInsert.push({
          id: deterministicUuid(opts.seed, `${repKey}-ALLOC-1`),
          repaymentId: repId,
          installmentId: inst.id,
          allocatedAmount: toDecimal(alloc1Cents),
          createdAt: paymentDate,
        });
        inst._paidCents += alloc1Cents;
        inst.paidAmount = toDecimal(inst._paidCents);
        inst.status = 'PAID';
        inst.paidAt = paymentDate;
        inst.updatedAt = paymentDate;

        if (shouldBundle) {
          allocationsToInsert.push({
            id: deterministicUuid(opts.seed, `${repKey}-ALLOC-2`),
            repaymentId: repId,
            installmentId: nextInst.id,
            allocatedAmount: toDecimal(alloc2Cents),
            createdAt: paymentDate,
          });
          nextInst._paidCents += alloc2Cents;
          nextInst.paidAmount = toDecimal(nextInst._paidCents);
          nextInst.status = 'PAID';
          nextInst.paidAt = paymentDate;
          nextInst.updatedAt = paymentDate;
        }

        loanPaidCents += repTotalCents;
      } else if (outcomeType === 'PARTIAL') {
        // 2 partial repayments (either completing the installment or leaving it partially paid)
        const parts = rng.int(1, 2);
        const completesInstallment = parts === 2 && rng.next() < 0.55;
        const firstFrac = rng.float(0.30, 0.65);
        const firstCents = Math.max(100, Math.round((inst._dueCents - inst._paidCents) * firstFrac));
        const firstDate = clampDate(
          addDaysUTC(inst.dueDate, rng.int(0, Math.min(20, cfg.lateDaysRange[1]))),
          addDaysUTC(createdAt, 1),
          SIM_END,
        );

        if (firstDate.getTime() <= SIM_END.getTime() && firstCents < inst._dueCents - inst._paidCents) {
          repaymentSeq += 1;
          const repKey1 = `SYN-${opts.seed}-REP-${lIdx}-${repaymentSeq}`;
          const repId1 = deterministicUuid(opts.seed, repKey1);

          repaymentsToInsert.push({
            id: repId1,
            loanId,
            amount: toDecimal(firstCents),
            paymentDate: firstDate,
            notes: `Synthetic partial payment (1) for #${inst.installmentNumber}`,
            isSynthetic: true,
            syntheticKey: repKey1,
            createdAt: firstDate,
          });
          allocationsToInsert.push({
            id: deterministicUuid(opts.seed, `${repKey1}-ALLOC-1`),
            repaymentId: repId1,
            installmentId: inst.id,
            allocatedAmount: toDecimal(firstCents),
            createdAt: firstDate,
          });
          inst._paidCents += firstCents;
          inst.paidAmount = toDecimal(inst._paidCents);
          inst.status = 'PARTIALLY_PAID';
          inst.updatedAt = firstDate;
          loanPaidCents += firstCents;

          if (parts === 2) {
            const secondDate = addDaysUTC(firstDate, rng.int(5, 21));
            if (secondDate.getTime() <= SIM_END.getTime()) {
              const remaining = inst._dueCents - inst._paidCents;
              const secondCents = completesInstallment
                ? remaining
                : Math.max(100, Math.round(remaining * rng.float(0.3, 0.7)));

              if (secondCents > 0 && secondCents <= remaining) {
                repaymentSeq += 1;
                const repKey2 = `SYN-${opts.seed}-REP-${lIdx}-${repaymentSeq}`;
                const repId2 = deterministicUuid(opts.seed, repKey2);

                repaymentsToInsert.push({
                  id: repId2,
                  loanId,
                  amount: toDecimal(secondCents),
                  paymentDate: secondDate,
                  notes: `Synthetic partial payment (2) for #${inst.installmentNumber}`,
                  isSynthetic: true,
                  syntheticKey: repKey2,
                  createdAt: secondDate,
                });
                allocationsToInsert.push({
                  id: deterministicUuid(opts.seed, `${repKey2}-ALLOC-1`),
                  repaymentId: repId2,
                  installmentId: inst.id,
                  allocatedAmount: toDecimal(secondCents),
                  createdAt: secondDate,
                });
                inst._paidCents += secondCents;
                inst.paidAmount = toDecimal(inst._paidCents);
                loanPaidCents += secondCents;

                if (inst._paidCents >= inst._dueCents) {
                  inst.status = 'PAID';
                  inst.paidAt = secondDate;
                } else {
                  inst.status = 'PARTIALLY_PAID';
                }
                inst.updatedAt = secondDate;
              }
            }
          }
        }
      }
    }

    // Reconcile loan status & balances
    const outstandingCents = totalCents - loanPaidCents;
    const hasOverdueInstallment = loanInstallments.some((inst) => inst.status === 'OVERDUE');
    let loanStatus = 'ACTIVE';
    if (outstandingCents <= 0) {
      loanStatus = 'CLOSED';
    } else if (hasOverdueInstallment && maxDaysOverdue > 90 && (riskProfile === 'VERY_HIGH_RISK' || riskProfile === 'HIGH_RISK')) {
      loanStatus = 'DEFAULTED';
    } else if (hasOverdueInstallment) {
      loanStatus = 'OVERDUE';
    }

    loansToInsert.push({
      id: loanId,
      customerId: customer.id,
      principalAmount: toDecimal(principalCents),
      interestRate: new Prisma.Decimal(interestRate),
      totalAmount: toDecimal(totalCents),
      amountPaid: toDecimal(loanPaidCents),
      outstandingBalance: toDecimal(outstandingCents),
      dueDate: loanDueDate,
      status: loanStatus,
      installmentFrequency: frequency,
      installmentCount: loanInstallments.length,
      scheduleGeneratedAt: createdAt,
      loanPurpose,
      termMonths,
      isSynthetic: true,
      syntheticKey: loanKey,
      createdAt,
      updatedAt: createdAt,
    });

    for (const inst of loanInstallments) {
      installmentsToInsert.push({
        id: inst.id,
        loanId: inst.loanId,
        installmentNumber: inst.installmentNumber,
        dueDate: inst.dueDate,
        dueAmount: inst.dueAmount,
        paidAmount: inst.paidAmount,
        status: inst.status,
        paidAt: inst.paidAt,
        createdAt: inst.createdAt,
        updatedAt: inst.updatedAt,
      });
    }

    scheduleHistoriesToInsert.push({
      id: deterministicUuid(opts.seed, `${loanKey}-HIST-1`),
      loanId,
      action: 'GENERATED',
      previousSchedule: [],
      newSchedule: loanInstallments.map((inst) => ({
        installmentNumber: inst.installmentNumber,
        dueDate: inst.dueDate.toISOString(),
        dueAmount: Number(inst.dueAmount),
        paidAmount: 0,
        status: 'PENDING',
      })),
      reason: 'Synthetic initial schedule',
      changedById: managerOrAdmin ? managerOrAdmin.id : null,
      createdAt,
    });

    // Generate Collection Activities correlated with risk & delinquency
    const targetForThisLoan = Math.max(
      cfg.activitiesPerLoan[0],
      Math.min(
        cfg.activitiesPerLoan[1],
        Math.round(avgActivitiesPerLoan * (riskProfile === 'LOW_RISK' ? 0.35 : riskProfile === 'MEDIUM_RISK' ? 0.85 : riskProfile === 'HIGH_RISK' ? 1.45 : 2.1)),
      ),
    );

    const agentId = customer.assignedAgentId || rng.pick(agents).id;
    const overdueInsts = loanInstallments.filter((i) => i.status === 'OVERDUE' || i.status === 'PARTIALLY_PAID');

    for (let aIdx = 1; aIdx <= targetForThisLoan; aIdx += 1) {
      const actKey = `SYN-${opts.seed}-ACT-${lIdx}-${aIdx}`;
      const anchorInst = overdueInsts.length > 0 ? rng.pick(overdueInsts) : rng.pick(loanInstallments);
      const actDate = clampDate(
        addDaysUTC(anchorInst.dueDate, rng.int(-3, 25)),
        addDaysUTC(createdAt, 1),
        SIM_END,
      );

      let activityType;
      let outcome;
      if (riskProfile === 'LOW_RISK') {
        activityType = rng.weighted(['SMS', 'EMAIL', 'CALL'], [0.5, 0.35, 0.15]);
        outcome = rng.weighted(['PAID', 'CONTACTED', 'LEFT_MESSAGE'], [0.55, 0.35, 0.10]);
      } else if (riskProfile === 'MEDIUM_RISK') {
        activityType = rng.weighted(['CALL', 'SMS', 'EMAIL', 'PAYMENT_REMINDER'], [0.40, 0.25, 0.15, 0.20]);
        outcome = rng.weighted(['CONTACTED', 'PROMISE_TO_PAY', 'LEFT_MESSAGE', 'PAID', 'NO_ANSWER'], [0.30, 0.28, 0.18, 0.14, 0.10]);
      } else if (riskProfile === 'HIGH_RISK') {
        activityType = rng.weighted(['CALL', 'PAYMENT_REMINDER', 'SMS', 'VISIT'], [0.42, 0.25, 0.18, 0.15]);
        outcome = rng.weighted(['NO_ANSWER', 'PROMISE_TO_PAY', 'LEFT_MESSAGE', 'CONTACTED', 'REFUSED'], [0.32, 0.25, 0.18, 0.15, 0.10]);
      } else {
        activityType = rng.weighted(['CALL', 'VISIT', 'PAYMENT_REMINDER', 'SMS'], [0.40, 0.30, 0.20, 0.10]);
        outcome = rng.weighted(['NO_ANSWER', 'REFUSED', 'PROMISE_TO_PAY', 'LEFT_MESSAGE', 'CONTACTED'], [0.38, 0.24, 0.18, 0.12, 0.08]);
      }

      const followUpDate = outcome === 'PROMISE_TO_PAY' || outcome === 'NO_ANSWER'
        ? addDaysUTC(actDate, rng.int(3, 14))
        : null;

      activitiesToInsert.push({
        id: deterministicUuid(opts.seed, actKey),
        agentId,
        customerId: customer.id,
        activityType,
        outcome,
        notes: `Synthetic ${activityType.toLowerCase()} follow-up (${outcome.toLowerCase()})`,
        followUpDate,
        isSynthetic: true,
        syntheticKey: actKey,
        createdAt: actDate,
      });
    }
  }

  console.log('Prepared synthetic batch:', {
    customers: syntheticCustomers.length,
    loans: loansToInsert.length,
    installments: installmentsToInsert.length,
    repayments: repaymentsToInsert.length,
    allocations: allocationsToInsert.length,
    scheduleHistories: scheduleHistoriesToInsert.length,
    activities: activitiesToInsert.length,
  });

  if (opts.dryRun) {
    console.log('Dry-run complete. No database changes were made.');
    return;
  }

  // Strip helper _ fields from customers
  const cleanCustomers = syntheticCustomers.map(({ _incomeCents, _obligationsCents, ...rest }) => rest);

  // Batch insert inside a transaction
  const BATCH_SIZE = 1000;
  async function insertBatched(label, rows, fn) {
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const slice = rows.slice(i, i + BATCH_SIZE);
      await fn(slice);
    }
    console.log(`Inserted ${rows.length} ${label}.`);
  }

  await prisma.$transaction(async (tx) => {
    await insertBatched('customers', cleanCustomers, (data) => tx.customer.createMany({ data, skipDuplicates: true }));
    await insertBatched('loans', loansToInsert, (data) => tx.loan.createMany({ data, skipDuplicates: true }));
    await insertBatched('installments', installmentsToInsert, (data) => tx.installment.createMany({ data, skipDuplicates: true }));
    await insertBatched('repayments', repaymentsToInsert, (data) => tx.repayment.createMany({ data, skipDuplicates: true }));
    await insertBatched('allocations', allocationsToInsert, (data) => tx.repaymentAllocation.createMany({ data, skipDuplicates: true }));
    await insertBatched('scheduleHistories', scheduleHistoriesToInsert, (data) => tx.scheduleHistory.createMany({ data, skipDuplicates: true }));
    await insertBatched('activities', activitiesToInsert, (data) => tx.collectionActivity.createMany({ data, skipDuplicates: true }));
  }, { timeout: 120_000 });

  console.log('Synthetic data generation completed successfully.');
}

main()
  .catch((err) => {
    console.error('Synthetic data generation failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
