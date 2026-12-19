// server/scripts/exportMlDataset.js
'use strict';
require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

const DAY_MS = 86_400_000;
const PREDICTION_WINDOW_DAYS = 90;
const REFERENCE_END = new Date('2026-12-14T00:00:00.000Z');

function addDaysUTC(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

function round2(val) {
  return Math.round(val * 100) / 100;
}

function round4(val) {
  return Math.round(val * 10000) / 10000;
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function writeCsv(filePath, headers, rows) {
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => csvEscape(row[h])).join(','));
  }
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

async function main() {
  const outDir = path.resolve(__dirname, '../exports');
  fs.mkdirSync(outDir, { recursive: true });

  // Fetch loans that have generated installment schedules (exclude loans without schedules)
  const loans = await prisma.loan.findMany({
    where: {
      installments: { some: {} },
    },
    include: {
      customer: {
        select: {
          id: true,
          monthlyIncome: true,
          employmentStatus: true,
          employmentTenureMonths: true,
          existingMonthlyObligations: true,
          activities: {
            select: {
              activityType: true,
              outcome: true,
              createdAt: true,
            },
          },
        },
      },
      installments: {
        orderBy: { installmentNumber: 'asc' },
        include: {
          allocations: {
            include: {
              repayment: {
                select: {
                  id: true,
                  amount: true,
                  paymentDate: true,
                },
              },
            },
          },
        },
      },
      repayments: {
        orderBy: { paymentDate: 'asc' },
        select: {
          id: true,
          amount: true,
          paymentDate: true,
          allocations: {
            select: {
              allocatedAmount: true,
              installmentId: true,
            },
          },
        },
      },
    },
  });

  const maxObsTime = REFERENCE_END.getTime() - PREDICTION_WINDOW_DAYS * DAY_MS;
  const rows = [];

  for (const loan of loans) {
    const originationTime = loan.createdAt.getTime();
    // Require at least 30 days of history before first observation and 90 days after
    const firstObsTime = originationTime + 30 * DAY_MS;
    if (firstObsTime > maxObsTime) continue;

    const totalAmount = Number(loan.totalAmount);
    const principalAmount = Number(loan.principalAmount);
    const interestRate = Number(loan.interestRate);
    const monthlyIncome = Number(loan.customer.monthlyIncome || 0);
    const obligations = Number(loan.customer.existingMonthlyObligations || 0);
    const instCount = loan.installmentCount || loan.installments.length;
    const approxMonthlyInstallment = loan.installmentFrequency === 'WEEKLY'
      ? (totalAmount / Math.max(1, instCount)) * 4.33
      : totalAmount / Math.max(1, instCount);

    const dti = monthlyIncome > 0
      ? round4((obligations + approxMonthlyInstallment) / monthlyIncome)
      : -1;

    // Sample snapshots every 30 days
    for (let obsTime = firstObsTime; obsTime <= maxObsTime; obsTime += 30 * DAY_MS) {
      const obsDate = new Date(obsTime);
      const horizonEnd = addDaysUTC(obsDate, PREDICTION_WINDOW_DAYS);
      const dpd30Cutoff = addDaysUTC(obsDate, PREDICTION_WINDOW_DAYS - 30);

      // Compute paid amount per installment strictly <= obsDate
      let amountPaidToDate = 0;
      let repaymentCountToDate = 0;
      let partialRepaymentCountToDate = 0;

      for (const rep of loan.repayments) {
        if (rep.paymentDate.getTime() <= obsTime) {
          amountPaidToDate += Number(rep.amount);
          repaymentCountToDate += 1;
          const totalAllocated = rep.allocations.reduce((s, a) => s + Number(a.allocatedAmount), 0);
          const isPartial = rep.allocations.some((a) => {
            const inst = loan.installments.find((i) => i.id === a.installmentId);
            return inst && Number(a.allocatedAmount) < Number(inst.dueAmount);
          });
          if (isPartial && totalAllocated > 0) {
            partialRepaymentCountToDate += 1;
          }
        }
      }

      const outstandingAtObs = round2(Math.max(0, totalAmount - amountPaidToDate));
      // Exclude loans already closed before observation date
      if (outstandingAtObs <= 0) break;

      let installmentsDueToDate = 0;
      let installmentsPaidFullToDate = 0;
      let installmentsPartialToDate = 0;
      let installmentsOverdueAtObs = 0;
      let amountDueToDate = 0;
      const delaysAtObs = [];

      // Outcome variables strictly in (obsDate, horizonEnd]
      let severeOverdueInWindow = 0;
      let unpaidInWindow = 0;

      for (const inst of loan.installments) {
        const dueTime = inst.dueDate.getTime();
        const dueAmt = Number(inst.dueAmount);

        let paidByObs = 0;
        let lastPayTimeByObs = null;
        let paidByHorizon = 0;

        for (const alloc of inst.allocations) {
          const pTime = alloc.repayment.paymentDate.getTime();
          const aAmt = Number(alloc.allocatedAmount);
          if (pTime <= obsTime) {
            paidByObs += aAmt;
            if (lastPayTimeByObs === null || pTime > lastPayTimeByObs) {
              lastPayTimeByObs = pTime;
            }
          }
          if (pTime <= horizonEnd.getTime()) {
            paidByHorizon += aAmt;
          }
        }

        if (dueTime <= obsTime) {
          installmentsDueToDate += 1;
          amountDueToDate += dueAmt;
          if (paidByObs >= dueAmt - 0.01) {
            installmentsPaidFullToDate += 1;
          } else if (paidByObs > 0) {
            installmentsPartialToDate += 1;
            installmentsOverdueAtObs += 1;
          } else {
            installmentsOverdueAtObs += 1;
          }
        } else if (paidByObs >= dueAmt - 0.01) {
          installmentsPaidFullToDate += 1;
        } else if (paidByObs > 0) {
          installmentsPartialToDate += 1;
        }

        if (lastPayTimeByObs !== null && paidByObs >= dueAmt - 0.01) {
          delaysAtObs.push((lastPayTimeByObs - dueTime) / DAY_MS);
        }

        // Prediction target evaluation at horizonEnd (90 days after obsDate)
        if (dueTime <= horizonEnd.getTime() && paidByHorizon < dueAmt - 0.01) {
          unpaidInWindow += 1;
          if (dueTime <= dpd30Cutoff.getTime()) {
            severeOverdueInWindow += 1;
          }
        }
      }

      // Collection activity features strictly <= obsDate
      let activitiesCountToDate = 0;
      let callsCountToDate = 0;
      let visitsCountToDate = 0;
      let noAnswerCountToDate = 0;
      let refusedCountToDate = 0;
      let promiseToPayCountToDate = 0;

      for (const act of loan.customer.activities) {
        const actTime = act.createdAt.getTime();
        if (actTime >= originationTime && actTime <= obsTime) {
          activitiesCountToDate += 1;
          if (act.activityType === 'CALL') callsCountToDate += 1;
          if (act.activityType === 'VISIT') visitsCountToDate += 1;
          if (act.outcome === 'NO_ANSWER') noAnswerCountToDate += 1;
          if (act.outcome === 'REFUSED') refusedCountToDate += 1;
          if (act.outcome === 'PROMISE_TO_PAY') promiseToPayCountToDate += 1;
        }
      }

      const avgDelay = delaysAtObs.length > 0
        ? round2(delaysAtObs.reduce((a, b) => a + b, 0) / delaysAtObs.length)
        : 0;
      const maxDelay = delaysAtObs.length > 0
        ? round2(Math.max(...delaysAtObs))
        : 0;

      const paymentCompletionRatio = amountDueToDate > 0
        ? round4(amountPaidToDate / amountDueToDate)
        : 1.0;

      // Target label derived strictly from 90-day future repayment outcomes
      const highRisk90d = (severeOverdueInWindow >= 1 || unpaidInWindow >= 2) ? 1 : 0;

      rows.push({
        borrower_id: loan.customer.id,
        loan_id: loan.id,
        observation_date: obsDate.toISOString().slice(0, 10),
        monthly_income: monthlyIncome,
        employment_status: loan.customer.employmentStatus || 'UNKNOWN',
        employment_tenure_months: loan.customer.employmentTenureMonths ?? -1,
        existing_monthly_obligations: obligations,
        debt_to_income_ratio: dti,
        principal_amount: principalAmount,
        interest_rate: interestRate,
        total_amount: totalAmount,
        installment_frequency: loan.installmentFrequency || 'UNKNOWN',
        installment_count: instCount,
        loan_purpose: loan.loanPurpose || 'OTHER',
        loan_age_days: Math.round((obsTime - originationTime) / DAY_MS),
        installments_due_to_date: installmentsDueToDate,
        installments_paid_full_to_date: installmentsPaidFullToDate,
        installments_partial_to_date: installmentsPartialToDate,
        installments_overdue_at_obs: installmentsOverdueAtObs,
        amount_due_to_date: round2(amountDueToDate),
        amount_paid_to_date: round2(amountPaidToDate),
        outstanding_balance_at_obs: outstandingAtObs,
        payment_completion_ratio: paymentCompletionRatio,
        avg_payment_delay_days: avgDelay,
        max_payment_delay_days: maxDelay,
        repayment_count_to_date: repaymentCountToDate,
        partial_payment_count_to_date: partialRepaymentCountToDate,
        activities_count_to_date: activitiesCountToDate,
        calls_count_to_date: callsCountToDate,
        visits_count_to_date: visitsCountToDate,
        no_answer_count_to_date: noAnswerCountToDate,
        refused_count_to_date: refusedCountToDate,
        promise_to_pay_count_to_date: promiseToPayCountToDate,
        high_risk_90d: highRisk90d,
      });
    }
  }

  // Borrower-grouped + chronological train/val/test split (70% / 15% / 15%)
  const borrowerEarliestDate = new Map();
  for (const row of rows) {
    const prev = borrowerEarliestDate.get(row.borrower_id);
    if (!prev || row.observation_date < prev) {
      borrowerEarliestDate.set(row.borrower_id, row.observation_date);
    }
  }

  const orderedBorrowers = Array.from(borrowerEarliestDate.entries())
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0].localeCompare(b[0])))
    .map(([id]) => id);

  const nBorrowers = orderedBorrowers.length;
  const trainCut = Math.floor(nBorrowers * 0.70);
  const valCut = Math.floor(nBorrowers * 0.85);

  const splitMap = new Map();
  orderedBorrowers.forEach((id, idx) => {
    if (idx < trainCut) splitMap.set(id, 'train');
    else if (idx < valCut) splitMap.set(id, 'val');
    else splitMap.set(id, 'test');
  });

  const trainRows = [];
  const valRows = [];
  const testRows = [];

  for (const row of rows) {
    const split = splitMap.get(row.borrower_id);
    if (split === 'train') trainRows.push(row);
    else if (split === 'val') valRows.push(row);
    else testRows.push(row);
  }

  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  writeCsv(path.join(outDir, 'ml_dataset_all.csv'), headers, rows);
  writeCsv(path.join(outDir, 'ml_dataset_train.csv'), headers, trainRows);
  writeCsv(path.join(outDir, 'ml_dataset_val.csv'), headers, valRows);
  writeCsv(path.join(outDir, 'ml_dataset_test.csv'), headers, testRows);

  const posCount = rows.filter((r) => r.high_risk_90d === 1).length;
  console.log('ML Dataset Export Summary:', {
    outputDirectory: outDir,
    totalSnapshots: rows.length,
    uniqueBorrowers: nBorrowers,
    positiveRate: rows.length > 0 ? `${((posCount / rows.length) * 100).toFixed(2)}%` : '0%',
    splits: {
      train: { rows: trainRows.length, borrowers: trainCut },
      val: { rows: valRows.length, borrowers: valCut - trainCut },
      test: { rows: testRows.length, borrowers: nBorrowers - valCut },
    },
  });
}

main()
  .catch((err) => {
    console.error('ML export failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
