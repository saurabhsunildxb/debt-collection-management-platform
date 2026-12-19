// server/src/services/riskPredictionService.js
'use strict';

const prisma = require('../config/prismaClient');
const { loanAccessWhere, agentDenied } = require('../utils/access');
const {
  reconstructScheduleAtObs,
  inferScheduleFrequency,
} = require('../../scripts/exportEarlyWarningDataset');

const DAY_MS = 86_400_000;
const DEFAULT_ML_SERVICE_URL = 'http://127.0.0.1:8000';
const DEFAULT_ML_TIMEOUT_MS = 5000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 1000;
const PORTFOLIO_CONCURRENCY = 10;

const predictionCache = new Map();
const inFlightRequests = new Map();

function setBoundedCache(key, value, ttlMs) {
  const now = Date.now();
  if (predictionCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, entry] of predictionCache.entries()) {
      if (entry.expiresAt <= now) {
        predictionCache.delete(k);
      }
    }
    if (predictionCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = predictionCache.keys().next().value;
      if (oldestKey !== undefined) predictionCache.delete(oldestKey);
    }
  }
  predictionCache.set(key, { value, expiresAt: now + ttlMs });
}

function round2(val) {
  return Math.round(val * 100) / 100;
}

function round4(val) {
  return Math.round(val * 10000) / 10000;
}

function parseValidTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function getMlServiceUrl() {
  return (process.env.ML_SERVICE_URL || DEFAULT_ML_SERVICE_URL).replace(/\/+$/, '');
}

function getMlTimeoutMs() {
  const parsed = Number(process.env.ML_SERVICE_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ML_TIMEOUT_MS;
}

function getCacheTtlMs() {
  const parsed = Number(process.env.ML_PREDICTION_CACHE_TTL_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CACHE_TTL_MS;
}

function clearPredictionCache() {
  predictionCache.clear();
  inFlightRequests.clear();
}

function createServiceError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/**
 * Builds the exact 16 audited v3 early-warning features for a loan at `obsDate`.
 * Uses only point-in-time schedule & allocation data <= obsDate.
 * Never reads or returns customer PII or syntheticRiskProfile.
 */
function buildFeaturesForLoanAtObs(loan, obsDate = new Date()) {
  const obsTime = obsDate.getTime();
  const originationTime = parseValidTimestamp(loan.createdAt);
  if (originationTime === null) {
    return { eligible: false, reason: 'INVALID_ORIGINATION_DATE', message: 'Loan has an invalid origination date.' };
  }

  const reconstructed = reconstructScheduleAtObs(loan, obsTime);
  if (!reconstructed || !Array.isArray(reconstructed.items) || reconstructed.items.length === 0) {
    return {
      eligible: false,
      reason: 'NO_SCHEDULE',
      message: 'No installment schedule exists for this loan at the current observation date.',
    };
  }

  const scheduleAtObs = reconstructed.items;
  const totalAmountAtObs = round2(
    scheduleAtObs.reduce((sum, inst) => sum + Number(inst.dueAmount), 0),
  );
  if (!Number.isFinite(totalAmountAtObs) || totalAmountAtObs <= 0) {
    return {
      eligible: false,
      reason: 'INVALID_SCHEDULE_TOTAL',
      message: 'Loan schedule total amount must be greater than zero.',
    };
  }

  const dpd30Cutoff = obsTime - 30 * DAY_MS;
  let amountPaidToDate = 0;
  const eligibleRepaymentKeys = new Set();
  const repAllocated = new Map();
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
      const allocAmount = Number(alloc.allocatedAmount);
      if (!Number.isFinite(allocAmount) || allocAmount <= 0) continue;

      const allocCreatedTime = parseValidTimestamp(alloc.createdAt);
      const rep = alloc.repayment;
      if (allocCreatedTime === null || !rep) continue;

      const repPayTime = parseValidTimestamp(rep.paymentDate);
      const repCreatedTime = parseValidTimestamp(rep.createdAt);
      if (repPayTime === null || repCreatedTime === null) continue;

      if (allocCreatedTime > obsTime || repPayTime > obsTime || repCreatedTime > obsTime) continue;

      const repKey = rep.id ?? rep;
      const repAmount = Number(rep.amount);
      const prevForRep = repAllocated.get(repKey) || 0;
      let effectiveAmount = allocAmount;

      if (Number.isFinite(repAmount) && repAmount >= 0) {
        const remainingForRep = Math.max(0, round2(repAmount - prevForRep));
        if (allocAmount > remainingForRep + 0.001) {
          effectiveAmount = remainingForRep;
        }
      }

      if (effectiveAmount > 0) {
        repAllocated.set(repKey, round2(prevForRep + effectiveAmount));
        paidByObs += effectiveAmount;
        eligibleRepaymentKeys.add(repKey);
        if (lastPayTimeByObs === null || repPayTime > lastPayTimeByObs) {
          lastPayTimeByObs = repPayTime;
        }
      }
    }

    amountPaidToDate += paidByObs;

    if (dueTime <= dpd30Cutoff && paidByObs < dueAmt - 0.01) {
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

  const outstandingAtObs = round2(Math.max(0, totalAmountAtObs - amountPaidToDate));
  if (outstandingAtObs <= 0) {
    return {
      eligible: false,
      reason: 'LOAN_CLOSED',
      message: 'Loan has zero outstanding balance at the current observation date.',
    };
  }

  if (hasExisting30DpdAtObs) {
    return {
      eligible: false,
      reason: 'ALREADY_30_DPD',
      message: 'Loan is already 30+ days past due and outside the early-warning model scope.',
    };
  }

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

  return {
    eligible: true,
    features: {
      total_amount: totalAmountAtObs,
      installment_frequency: frequency,
      installment_count: scheduleAtObs.length,
      loan_age_days: Math.max(0, Math.round((obsTime - originationTime) / DAY_MS)),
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
      repayment_count_to_date: eligibleRepaymentKeys.size,
    },
  };
}

const loanRiskInclude = {
  customer: {
    select: {
      id: true,
      fullName: true,
      assignedAgentId: true,
    },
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
    select: {
      id: true,
      installmentNumber: true,
      dueDate: true,
      dueAmount: true,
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
};

async function callMlPredict(features, loanId) {
  const url = `${getMlServiceUrl()}/predict`;
  const timeoutMs = getMlTimeoutMs();

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(features),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    console.error(`[ML] Request failed for loanId=${loanId}: ${err.name} ${err.message}`);
    throw createServiceError(
      503,
      'Risk prediction service is temporarily unavailable.',
      'ML_SERVICE_UNAVAILABLE',
    );
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    console.error(`[ML] Non-OK response for loanId=${loanId}: status=${response.status}`);
    if (response.status === 422 || response.status === 400) {
      throw createServiceError(
        502,
        'Risk prediction service rejected the generated feature payload.',
        'ML_INVALID_PAYLOAD',
      );
    }
    throw createServiceError(
      503,
      'Risk prediction service returned an error.',
      'ML_SERVICE_ERROR',
    );
  }

  if (
    !data
    || typeof data.probability !== 'number'
    || !Number.isFinite(data.probability)
    || typeof data.predicted_class !== 'number'
    || typeof data.model_version !== 'string'
  ) {
    console.error(`[ML] Malformed prediction response for loanId=${loanId}`);
    throw createServiceError(
      502,
      'Risk prediction service returned an invalid response.',
      'ML_INVALID_RESPONSE',
    );
  }

  return data;
}

async function checkMlServiceHealth() {
  const url = `${getMlServiceUrl()}/ready`;
  const timeoutMs = getMlTimeoutMs();

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await response.json().catch(() => null);
    return {
      reachable: true,
      httpStatus: response.status,
      ...(data || { status: response.ok ? 'ok' : 'degraded', ready: response.ok }),
    };
  } catch (err) {
    console.error(`[ML] Health check failed: ${err.name} ${err.message}`);
    return {
      reachable: false,
      ready: false,
      status: 'unavailable',
      error: 'Risk prediction service is unreachable.',
    };
  }
}

async function predictLoanRisk({ loanId, user, obsDate = new Date() }) {
  const loan = await prisma.loan.findUnique({
    where: { id: loanId },
    include: loanRiskInclude,
  });

  if (!loan) {
    throw createServiceError(404, 'Loan not found.', 'LOAN_NOT_FOUND');
  }

  if (agentDenied(loan.customer.assignedAgentId, user)) {
    throw createServiceError(403, 'Access denied.', 'FORBIDDEN');
  }

  return predictFromLoadedLoan(loan, obsDate);
}

async function predictFromLoadedLoan(loan, obsDate = new Date()) {
  const obsDateStr = obsDate.toISOString().slice(0, 10);
  const thresholdKey = process.env.ML_PREDICTION_THRESHOLD || 'default';
  const cacheKey = `${loan.id}:${loan.updatedAt ? new Date(loan.updatedAt).getTime() : 0}:${obsDateStr}:${thresholdKey}`;
  const ttlMs = getCacheTtlMs();

  if (ttlMs > 0) {
    const cached = predictionCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    if (cached) predictionCache.delete(cacheKey);
  }

  if (inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey);
  }

  const workPromise = (async () => {
    const featureResult = buildFeaturesForLoanAtObs(loan, obsDate);
    if (!featureResult.eligible) {
      throw createServiceError(422, featureResult.message, featureResult.reason);
    }

    const prediction = await callMlPredict(featureResult.features, loan.id);
    const result = {
      loanId: loan.id,
      observationDate: obsDateStr,
      prediction,
      features: featureResult.features,
    };

    if (ttlMs > 0) {
      setBoundedCache(cacheKey, result, ttlMs);
    }
    return result;
  })();

  inFlightRequests.set(cacheKey, workPromise);
  try {
    return await workPromise;
  } finally {
    inFlightRequests.delete(cacheKey);
  }
}

async function predictPortfolioRisk({ user, limit = 50, obsDate = new Date() }) {
  const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const where = {
    ...loanAccessWhere(user),
    status: { not: 'CLOSED' },
  };

  const loans = await prisma.loan.findMany({
    where,
    take: safeLimit,
    orderBy: { createdAt: 'desc' },
    include: loanRiskInclude,
  });

  const predictions = [];
  const skipped = [];

  for (let i = 0; i < loans.length; i += PORTFOLIO_CONCURRENCY) {
    const batch = loans.slice(i, i + PORTFOLIO_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (loan) => {
        try {
          const result = await predictFromLoadedLoan(loan, obsDate);
          return {
            ok: true,
            item: {
              loanId: result.loanId,
              customer: loan.customer
                ? { id: loan.customer.id, fullName: loan.customer.fullName }
                : null,
              observationDate: result.observationDate,
              predictedClass: result.prediction.predicted_class,
              probability: result.prediction.probability,
              riskClassification: result.prediction.risk_classification,
              thresholdUsed: result.prediction.threshold_used,
              modelVersion: result.prediction.model_version,
            },
          };
        } catch (err) {
          if (err.code === 'ML_SERVICE_UNAVAILABLE' || err.code === 'ML_SERVICE_ERROR') {
            throw err;
          }
          return {
            ok: false,
            skipped: {
              loanId: loan.id,
              reason: err.code || 'INELIGIBLE',
              message: err.message,
            },
          };
        }
      }),
    );

    for (const r of batchResults) {
      if (r.ok) predictions.push(r.item);
      else skipped.push(r.skipped);
    }
  }

  predictions.sort((a, b) => b.probability - a.probability);

  return {
    totalEvaluated: loans.length,
    predictedCount: predictions.length,
    skippedCount: skipped.length,
    predictions,
    skipped,
  };
}

module.exports = {
  buildFeaturesForLoanAtObs,
  predictLoanRisk,
  predictPortfolioRisk,
  checkMlServiceHealth,
  clearPredictionCache,
};
