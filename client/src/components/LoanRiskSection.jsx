import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import StatusBadge from './StatusBadge';
import { formatDate } from '../utils/format';

const RISK_BAR_COLORS = {
  LOW: 'bg-emerald-500',
  MEDIUM: 'bg-amber-500',
  HIGH: 'bg-rose-500',
};

const INELIGIBLE_TITLES = {
  NO_SCHEDULE: 'No Installment Schedule',
  ALREADY_30_DPD: 'Outside Early-Warning Scope (30+ DPD)',
  LOAN_CLOSED: 'Loan Already Closed',
  INVALID_SCHEDULE_TOTAL: 'Invalid Schedule Total',
  INVALID_ORIGINATION_DATE: 'Invalid Origination Date',
};

export default function LoanRiskSection({ loanId, refreshKey }) {
  const [risk, setRisk] = useState(null);
  const [loading, setLoading] = useState(true);
  const [ineligible, setIneligible] = useState(null);
  const [error, setError] = useState('');

  const loadRisk = useCallback(async () => {
    setLoading(true);
    setError('');
    setIneligible(null);
    try {
      const data = await api(`/loans/${loanId}/risk`);
      setRisk(data.risk);
    } catch (err) {
      setRisk(null);
      if (err.status === 422) {
        setIneligible({
          code: err.data?.code || 'INELIGIBLE',
          message: err.message,
        });
      } else {
        setError(err.message || 'Unable to load risk assessment.');
      }
    } finally {
      setLoading(false);
    }
  }, [loanId]);

  useEffect(() => {
    loadRisk();
  }, [loadRisk, refreshKey]);

  const prediction = risk?.prediction;
  const probPct = prediction ? Math.round(prediction.probability * 1000) / 10 : 0;
  const thresholdPct = prediction ? Math.round(prediction.threshold_used * 1000) / 10 : 45;
  const riskClass = prediction?.risk_classification || 'LOW';

  return (
    <section className="card p-6">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="font-semibold text-slate-900">Early-Warning Risk Assessment</h2>
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
              ML Model v{prediction?.model_version || '3.0.0'}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            90-day repayment deterioration prediction based on current installment and payment history
          </p>
        </div>

        <button
          type="button"
          onClick={loadRisk}
          disabled={loading}
          className="btn-outline py-1.5 text-xs"
        >
          {loading ? 'Evaluating…' : 'Refresh'}
        </button>
      </div>

      {loading ? (
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-20 animate-pulse rounded-xl bg-slate-100" />
          ))}
        </div>
      ) : ineligible ? (
        <div className="mt-4 flex items-start gap-3 rounded-xl bg-slate-50 p-4 text-slate-700 ring-1 ring-slate-200/80">
          <svg className="mt-0.5 size-5 shrink-0 text-slate-400" fill="none" viewBox="0 0 24 24" strokeWidth={1.75} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" />
          </svg>
          <div>
            <p className="text-sm font-semibold text-slate-900">
              {INELIGIBLE_TITLES[ineligible.code] || 'Loan Not Eligible for Early-Warning Scoring'}
            </p>
            <p className="mt-0.5 text-xs text-slate-600">{ineligible.message}</p>
          </div>
        </div>
      ) : error ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-rose-50 p-4 text-sm text-rose-700 ring-1 ring-rose-200">
          <div className="flex items-start gap-2.5">
            <svg className="mt-0.5 size-5 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={1.75} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
            </svg>
            <div>
              <p className="font-semibold">Risk Prediction Unavailable</p>
              <p className="text-xs text-rose-600">{error}</p>
            </div>
          </div>
          <button type="button" onClick={loadRisk} className="btn-outline py-1.5 text-xs">
            Retry
          </button>
        </div>
      ) : prediction ? (
        <div className="mt-4 space-y-4">
          <div className="grid gap-3 grid-cols-2 lg:grid-cols-5">
            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-4">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Deterioration Prob.
              </p>
              <p className="mt-1.5 text-xl font-bold text-slate-900">{probPct.toFixed(1)}%</p>
            </div>

            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-4 flex flex-col justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Risk Classification
              </p>
              <div className="mt-1.5">
                <StatusBadge value={riskClass} kind="risk" />
              </div>
            </div>

            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-4">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Threshold Used
              </p>
              <p className="mt-1.5 text-xl font-bold text-slate-900">{thresholdPct.toFixed(0)}%</p>
              <p className="text-[11px] text-slate-400">Cutoff {prediction.threshold_used}</p>
            </div>

            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-4">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Model Version
              </p>
              <p className="mt-1.5 text-xl font-bold text-slate-900">v{prediction.model_version}</p>
            </div>

            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-4 col-span-2 lg:col-span-1">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Observation Date
              </p>
              <p className="mt-1.5 text-base font-bold text-slate-900">
                {formatDate(risk.observationDate)}
              </p>
            </div>
          </div>

          <div className="rounded-xl bg-slate-50 p-4 border border-slate-100">
            <div className="flex items-center justify-between text-xs text-slate-500 mb-1.5">
              <span className="font-semibold text-slate-700">90-Day Deterioration Risk Score</span>
              <span className="font-semibold text-slate-700">
                {prediction.predicted_class === 1 ? 'Flagged (Above Threshold)' : 'Within Safe Threshold'}
              </span>
            </div>
            <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
              <div
                className={`h-full rounded-full transition-all duration-300 ${RISK_BAR_COLORS[riskClass] || 'bg-slate-500'}`}
                style={{ width: `${Math.min(100, Math.max(2, probPct))}%` }}
              />
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
