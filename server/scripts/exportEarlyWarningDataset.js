// server/scripts/exportEarlyWarningDataset.js
'use strict';
require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

const DAY_MS = 86_400_000;
const PREDICTION_WINDOW_DAYS = 90;
const DEFAULT_REFERENCE_END = new Date('2026-12-14T00:00:00.000Z');
const DEFAULT_AUDIT_OUT_DIR = path.resolve(__dirname, '../exports/audit_early_warning_v2');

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

/**
 * Reconstructs the installment schedule that existed at `obsTime` using ScheduleHistory.
 * Returns null if no schedule existed at `obsTime` (when scheduleHistories are present
 * and all were created after `obsTime`).
 */
function reconstructScheduleAtObs(loan, obsTime) {
  const histories = [...(loan.scheduleHistories || [])].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );

  if (histories.length === 0) {
    if (loan.scheduleGeneratedAt && new Date(loan.scheduleGeneratedAt).getTime() > obsTime) {
      return null;
    }
    const items = (loan.installments || []).map((inst) => ({
      installmentNumber: inst.installmentNumber,
      dueDate: new Date(inst.dueDate),
      dueAmount: Number(inst.dueAmount),
      allocations: inst.allocations || [],
    }));
    return { items, wasReplacedAfterObs: false };
  }

  const eligibleHistories = histories.filter(
    (h) => new Date(h.createdAt).getTime() <= obsTime,
  );
  if (eligibleHistories.length === 0) {
    return null;
  }

  const latestAtObs = eligibleHistories[eligibleHistories.length - 1];
  const wasReplacedAfterObs = histories.some(
    (h) => new Date(h.createdAt).getTime() > obsTime && h.action === 'UPDATED',
  );

  const rawSchedule = Array.isArray(latestAtObs.newSchedule) ? latestAtObs.newSchedule : [];
  if (rawSchedule.length === 0) return null;

  // Map current installment allocations by installmentNumber ONLY if the schedule
  // was not replaced after obsTime (scheduleService forbids replacing after payments anyway).
  const allocsByNumber = new Map();
  if (!wasReplacedAfterObs) {
    for (const inst of loan.installments || []) {
      allocsByNumber.set(inst.installmentNumber, inst.allocations || []);
    }
  }

  const items = rawSchedule.map((entry) => ({
    installmentNumber: Number(entry.installmentNumber),
    dueDate: new Date(entry.dueDate),
    dueAmount: Number(entry.dueAmount),
    allocations: allocsByNumber.get(Number(entry.installmentNumber)) || [],
  }));

  items.sort((a, b) => a.installmentNumber - b.installmentNumber);
  return { items, wasReplacedAfterObs };
}

/**
 * Infers schedule frequency from the reconstructed historical schedule at T_obs.
 */
function inferScheduleFrequency(scheduleItems) {
  const count = scheduleItems.length;
  if (count <= 1) return count === 1 ? 'CUSTOM' : 'UNKNOWN';

  const gapsDays = [];
  for (let i = 1; i < scheduleItems.length; i += 1) {
    gapsDays.push((scheduleItems[i].dueDate.getTime() - scheduleItems[i - 1].dueDate.getTime()) / DAY_MS);
  }
  const minGap = Math.min(...gapsDays);
  const maxGap = Math.max(...gapsDays);

  if (minGap >= 6 && maxGap <= 8) return 'WEEKLY';
  if (minGap >= 27 && maxGap <= 32) return 'MONTHLY';
  return 'CUSTOM';
}

function parseValidTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Checks whether an allocation and its parent repayment have valid recording
 * timestamps and satisfy the point-in-time cutoff. Never substitutes paymentDate
 * or epoch 0 when recording timestamps are missing.
 */
function checkAllocationAtCutoff(alloc, cutoffTime, dqSets) {
  if (!alloc || typeof alloc !== 'object') {
    return { eligible: false };
  }
  const allocKey = alloc.id || alloc;

  const rawAllocAmount = alloc.allocatedAmount;
  const allocAmount = rawAllocAmount === null || rawAllocAmount === undefined || rawAllocAmount === ''
    ? NaN
    : Number(rawAllocAmount);
  if (!Number.isFinite(allocAmount) || allocAmount <= 0) {
    dqSets.invalidAllocationAmount.add(allocKey);
    return { eligible: false };
  }

  const allocCreatedTime = parseValidTimestamp(alloc.createdAt);
  if (allocCreatedTime === null) {
    dqSets.missingAllocationCreatedAt.add(allocKey);
    return { eligible: false };
  }

  const rep = alloc.repayment;
  if (!rep || typeof rep !== 'object') {
    dqSets.missingRepaymentPaymentDate.add(allocKey);
    dqSets.missingRepaymentCreatedAt.add(allocKey);
    return { eligible: false };
  }

  const repPayTime = parseValidTimestamp(rep.paymentDate);
  if (repPayTime === null) {
    dqSets.missingRepaymentPaymentDate.add(allocKey);
    return { eligible: false };
  }

  const repCreatedTime = parseValidTimestamp(rep.createdAt);
  if (repCreatedTime === null) {
    dqSets.missingRepaymentCreatedAt.add(allocKey);
    return { eligible: false };
  }

  const repAmount = rep.amount === null || rep.amount === undefined || rep.amount === ''
    ? NaN
    : Number(rep.amount);

  const eligible = allocCreatedTime <= cutoffTime && repPayTime <= cutoffTime && repCreatedTime <= cutoffTime;
  return {
    eligible,
    repPayTime,
    repKey: rep.id ?? rep,
    repAmount,
    allocAmount,
  };
}

/**
 * Pure observation & label builder for `future_deterioration_90d` (audited v2).
 *
 * Historical accounting policies:
 * - Features at T_obs:
 *   - Installment-allocation reconciled accounting: amount_paid_to_date,
 *     outstanding_balance_at_obs, and repayment_count_to_date are derived strictly
 *     from eligible installment allocations (alloc.createdAt <= T_obs AND
 *     repayment.paymentDate <= T_obs AND repayment.createdAt <= T_obs).
 *     A repayment recorded by T_obs but allocated after T_obs does NOT reduce
 *     historical outstanding balance or count as an installment payment at T_obs.
 *   - Records missing allocation.createdAt, repayment.createdAt, or
 *     repayment.paymentDate are excluded (never defaulted to paymentDate or 0)
 *     and counted in dataQualityExclusions.
 *   - Schedule: reconstructed at T_obs via ScheduleHistory (createdAt <= T_obs).
 *   - Mutable loan origination fields (principalAmount, interestRate, loanPurpose) and
 *     permanently-empty customer fields are excluded.
 * - Target at horizonEnd = T_obs + 90 days:
 *   - Uses the contractual schedule active at horizonEnd (reconstructed via
 *     ScheduleHistory with createdAt <= horizonEnd). If a schedule is restructured
 *     between T_obs and horizonEnd (allowed by scheduleService only when zero
 *     payments have been allocated), the borrower's obligation at horizonEnd is
 *     governed by the restructured schedule in effect at horizonEnd. Schedule
 *     changes made AFTER horizonEnd are ignored.
 *   - Allocations count toward paidByHorizon iff all three timestamps
 *     (alloc.createdAt, repayment.paymentDate, repayment.createdAt) are valid
 *     and <= horizonEnd.
 */
function buildEarlyWarningObservations(loans, referenceEnd = DEFAULT_REFERENCE_END) {
  const maxObsTime = referenceEnd.getTime() - PREDICTION_WINDOW_DAYS * DAY_MS;
  const rows = [];
  let excludedExisting30Dpd = 0;
  let excludedNoScheduleAtObs = 0;
  const dqSets = {
    missingAllocationCreatedAt: new Set(),
    missingRepaymentCreatedAt: new Set(),
    missingRepaymentPaymentDate: new Set(),
    invalidAllocationAmount: new Set(),
    allocationExceedsRepaymentAmount: new Set(),
  };

  const sortedLoans = [...loans].sort((a, b) => a.id.localeCompare(b.id));

  for (const loan of sortedLoans) {
    const originationTime = new Date(loan.createdAt).getTime();
    const firstObsTime = originationTime + 30 * DAY_MS;
    if (firstObsTime > maxObsTime) continue;

    for (let obsTime = firstObsTime; obsTime <= maxObsTime; obsTime += 30 * DAY_MS) {
      const obsDate = new Date(obsTime);
      const horizonEnd = addDaysUTC(obsDate, PREDICTION_WINDOW_DAYS);
      const horizonTime = horizonEnd.getTime();
      const dpd30AtObsCutoff = obsTime - 30 * DAY_MS;
      const dpd30AtHorizonCutoff = horizonTime - 30 * DAY_MS;

      // 1. Reconstruct schedule that existed at T_obs
      const reconstructedObs = reconstructScheduleAtObs(loan, obsTime);
      if (!reconstructedObs) {
        excludedNoScheduleAtObs += 1;
        continue;
      }

      const scheduleAtObs = reconstructedObs.items;
      const totalAmountAtObs = round2(
        scheduleAtObs.reduce((sum, inst) => sum + Number(inst.dueAmount), 0),
      );
      if (totalAmountAtObs <= 0) continue;

      // 2. Installment-level accounting at T_obs using eligible allocations only.
      //    amount_paid_to_date, outstanding_balance_at_obs, and repayment_count_to_date
      //    are reconciled directly with these eligible allocations.
      let amountPaidToDate = 0;
      const eligibleRepaymentKeys = new Set();
      const repAllocatedAtObs = new Map();
      let hasExisting30DpdAtObs = false;
      let maxDpdAtObs = 0;
      let installmentsDueToDate = 0;
      let installmentsPaidFullToDate = 0;
      let installmentsPartialToDate = 0;
      let installmentsOverdueAtObs = 0;
      let amountDueToDate = 0;
      let allocatedPaidOnDueToDate = 0;
      const delaysAtObs = [];

      for (const inst of scheduleAtObs) {
        const dueTime = inst.dueDate.getTime();
        const dueAmt = Number(inst.dueAmount);

        let paidByObs = 0;
        let lastPayTimeByObs = null;

        for (const alloc of inst.allocations || []) {
          const check = checkAllocationAtCutoff(alloc, obsTime, dqSets);
          if (check.eligible) {
            const prevForRep = repAllocatedAtObs.get(check.repKey) || 0;
            let effectiveAmount = check.allocAmount;

            if (Number.isFinite(check.repAmount) && check.repAmount >= 0) {
              const remainingForRep = Math.max(0, round2(check.repAmount - prevForRep));
              if (check.allocAmount > remainingForRep + 0.001) {
                dqSets.allocationExceedsRepaymentAmount.add(check.repKey);
                effectiveAmount = remainingForRep;
              }
            }

            if (effectiveAmount > 0) {
              repAllocatedAtObs.set(check.repKey, round2(prevForRep + effectiveAmount));
              paidByObs += effectiveAmount;
              eligibleRepaymentKeys.add(check.repKey);
              if (lastPayTimeByObs === null || check.repPayTime > lastPayTimeByObs) {
                lastPayTimeByObs = check.repPayTime;
              }
            }
          }
        }

        amountPaidToDate += paidByObs;

        if (dueTime <= dpd30AtObsCutoff && paidByObs < dueAmt - 0.01) {
          hasExisting30DpdAtObs = true;
        }

        if (dueTime <= obsTime) {
          installmentsDueToDate += 1;
          amountDueToDate += dueAmt;
          allocatedPaidOnDueToDate += Math.min(dueAmt, paidByObs);

          if (paidByObs >= dueAmt - 0.01) {
            installmentsPaidFullToDate += 1;
          } else {
            const dpd = round2((obsTime - dueTime) / DAY_MS);
            if (dpd > maxDpdAtObs) maxDpdAtObs = dpd;
            installmentsOverdueAtObs += 1;
            if (paidByObs > 0) {
              installmentsPartialToDate += 1;
            }
          }
        } else if (paidByObs >= dueAmt - 0.01) {
          installmentsPaidFullToDate += 1;
        } else if (paidByObs > 0) {
          installmentsPartialToDate += 1;
        }

        if (lastPayTimeByObs !== null && paidByObs >= dueAmt - 0.01) {
          delaysAtObs.push((lastPayTimeByObs - dueTime) / DAY_MS);
        }
      }

      const repaymentCountToDate = eligibleRepaymentKeys.size;
      const outstandingAtObs = round2(Math.max(0, totalAmountAtObs - amountPaidToDate));
      if (outstandingAtObs <= 0) break;

      if (hasExisting30DpdAtObs) {
        excludedExisting30Dpd += 1;
        continue;
      }

      // 3. Target evaluation at horizonEnd (T_obs + 90d):
      //    Evaluated against the contractual schedule active at horizonEnd so that
      //    restructurings agreed between T_obs and horizonEnd define the true
      //    outcome obligation, while changes made AFTER horizonEnd are ignored.
      const reconstructedHorizon = reconstructScheduleAtObs(loan, horizonTime) || reconstructedObs;
      const repAllocatedAtHorizon = new Map();
      let severeInWindow = 0;
      let unpaidInWindow = 0;

      for (const inst of reconstructedHorizon.items) {
        const dueTime = inst.dueDate.getTime();
        const dueAmt = Number(inst.dueAmount);
        let paidByHorizon = 0;

        for (const alloc of inst.allocations || []) {
          const check = checkAllocationAtCutoff(alloc, horizonTime, dqSets);
          if (check.eligible) {
            const prevForRep = repAllocatedAtHorizon.get(check.repKey) || 0;
            let effectiveAmount = check.allocAmount;

            if (Number.isFinite(check.repAmount) && check.repAmount >= 0) {
              const remainingForRep = Math.max(0, round2(check.repAmount - prevForRep));
              if (check.allocAmount > remainingForRep + 0.001) {
                dqSets.allocationExceedsRepaymentAmount.add(check.repKey);
                effectiveAmount = remainingForRep;
              }
            }

            if (effectiveAmount > 0) {
              repAllocatedAtHorizon.set(check.repKey, round2(prevForRep + effectiveAmount));
              paidByHorizon += effectiveAmount;
            }
          }
        }

        if (dueTime <= horizonTime && paidByHorizon < dueAmt - 0.01) {
          unpaidInWindow += 1;
          if (dueTime <= dpd30AtHorizonCutoff) {
            severeInWindow += 1;
          }
        }
      }

      const futureDeterioration90d = (severeInWindow >= 1 || unpaidInWindow >= 2) ? 1 : 0;

      const frequency = inferScheduleFrequency(scheduleAtObs);
      const avgDelay = delaysAtObs.length > 0
        ? round2(delaysAtObs.reduce((a, b) => a + b, 0) / delaysAtObs.length)
        : 0;
      const maxDelay = delaysAtObs.length > 0
        ? round2(Math.max(...delaysAtObs))
        : 0;

      const paymentCompletionRatio = amountDueToDate > 0
        ? Math.min(1, round4(allocatedPaidOnDueToDate / amountDueToDate))
        : 1.0;

      rows.push({
        borrower_id: loan.customer.id,
        loan_id: loan.id,
        observation_date: obsDate.toISOString().slice(0, 10),
        total_amount: totalAmountAtObs,
        installment_frequency: frequency,
        installment_count: scheduleAtObs.length,
        loan_age_days: Math.round((obsTime - originationTime) / DAY_MS),
        installments_due_to_date: installmentsDueToDate,
        installments_paid_full_to_date: installmentsPaidFullToDate,
        installments_partial_to_date: installmentsPartialToDate,
        installments_overdue_at_obs: installmentsOverdueAtObs,
        max_dpd_at_obs_days: maxDpdAtObs,
        amount_due_to_date: round2(amountDueToDate),
        amount_paid_to_date: round2(amountPaidToDate),
        outstanding_balance_at_obs: outstandingAtObs,
        payment_completion_ratio: paymentCompletionRatio,
        avg_payment_delay_days: avgDelay,
        max_payment_delay_days: maxDelay,
        repayment_count_to_date: repaymentCountToDate,
        future_deterioration_90d: futureDeterioration90d,
      });
    }
  }

  return {
    rows,
    excludedExisting30Dpd,
    excludedNoScheduleAtObs,
    dataQualityExclusions: {
      missingAllocationCreatedAt: dqSets.missingAllocationCreatedAt.size,
      missingRepaymentCreatedAt: dqSets.missingRepaymentCreatedAt.size,
      missingRepaymentPaymentDate: dqSets.missingRepaymentPaymentDate.size,
      invalidAllocationAmount: dqSets.invalidAllocationAmount.size,
      allocationExceedsRepaymentAmount: dqSets.allocationExceedsRepaymentAmount.size,
    },
  };
}

function splitBorrowerChronological(rows) {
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

  return {
    trainRows,
    valRows,
    testRows,
    borrowerCounts: {
      total: nBorrowers,
      train: trainCut,
      val: valCut - trainCut,
      test: nBorrowers - valCut,
    },
  };
}

function dateRange(arr) {
  if (arr.length === 0) return { min: null, max: null };
  let min = arr[0].observation_date;
  let max = arr[0].observation_date;
  for (const r of arr) {
    if (r.observation_date < min) min = r.observation_date;
    if (r.observation_date > max) max = r.observation_date;
  }
  return { min, max };
}

async function runExport(outDir = DEFAULT_AUDIT_OUT_DIR) {
  fs.mkdirSync(outDir, { recursive: true });

  const loans = await prisma.loan.findMany({
    where: { installments: { some: {} } },
    orderBy: { id: 'asc' },
    include: {
      customer: {
        select: { id: true },
      },
      scheduleHistories: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          action: true,
          newSchedule: true,
          createdAt: true,
        },
      },
      installments: {
        orderBy: { installmentNumber: 'asc' },
        include: {
          allocations: {
            select: {
              id: true,
              allocatedAmount: true,
              createdAt: true,
              repayment: {
                select: {
                  id: true,
                  amount: true,
                  paymentDate: true,
                  createdAt: true,
                },
              },
            },
          },
        },
      },
    },
  });

  const {
    rows,
    excludedExisting30Dpd,
    excludedNoScheduleAtObs,
    dataQualityExclusions,
  } = buildEarlyWarningObservations(loans);
  const { trainRows, valRows, testRows, borrowerCounts } = splitBorrowerChronological(rows);

  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  writeCsv(path.join(outDir, 'ml_early_warning_all.csv'), headers, rows);
  writeCsv(path.join(outDir, 'ml_early_warning_train.csv'), headers, trainRows);
  writeCsv(path.join(outDir, 'ml_early_warning_val.csv'), headers, valRows);
  writeCsv(path.join(outDir, 'ml_early_warning_test.csv'), headers, testRows);

  const countPos = (arr) => arr.filter((r) => r.future_deterioration_90d === 1).length;
  const pct = (pos, total) => (total > 0 ? `${((pos / total) * 100).toFixed(2)}%` : '0%');

  const summary = {
    outputDirectory: outDir,
    excludedExisting30Dpd,
    excludedNoScheduleAtObs,
    dataQualityExclusions,
    uniqueLoans: new Set(rows.map((r) => r.loan_id)).size,
    borrowerCounts,
    all: { rows: rows.length, pos: countPos(rows), posPct: pct(countPos(rows), rows.length), dateRange: dateRange(rows) },
    train: { rows: trainRows.length, pos: countPos(trainRows), posPct: pct(countPos(trainRows), trainRows.length), dateRange: dateRange(trainRows) },
    val: { rows: valRows.length, pos: countPos(valRows), posPct: pct(countPos(valRows), valRows.length), dateRange: dateRange(valRows) },
    test: { rows: testRows.length, pos: countPos(testRows), posPct: pct(countPos(testRows), testRows.length), dateRange: dateRange(testRows) },
  };

  console.log('Audited Early-Warning v2 Export Summary:', JSON.stringify(summary, null, 2));
  return summary;
}

if (require.main === module) {
  const argOut = process.argv.slice(2).find((a) => a.startsWith('--out-dir='));
  const outDir = argOut ? path.resolve(argOut.split('=')[1]) : DEFAULT_AUDIT_OUT_DIR;
  runExport(outDir)
    .catch((err) => {
      console.error('Early-warning export failed:', err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}

module.exports = {
  buildEarlyWarningObservations,
  reconstructScheduleAtObs,
  inferScheduleFrequency,
  splitBorrowerChronological,
  runExport,
};
