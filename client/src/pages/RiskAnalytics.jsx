import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import StatusBadge from '../components/StatusBadge';

const RISK_FILTERS = ['ALL', 'HIGH', 'MEDIUM', 'LOW'];

function KpiCard({ label, value, sub, tone = 'default' }) {
  const toneClasses =
    tone === 'high'
      ? 'ring-1 ring-rose-200/80 bg-rose-50/40'
      : tone === 'medium'
        ? 'ring-1 ring-amber-200/80 bg-amber-50/30'
        : tone === 'low'
          ? 'ring-1 ring-emerald-200/80 bg-emerald-50/30'
          : '';

  const valClasses =
    tone === 'high'
      ? 'text-rose-700'
      : tone === 'medium'
        ? 'text-amber-700'
        : tone === 'low'
          ? 'text-emerald-700'
          : 'text-slate-900';

  return (
    <div className={`card flex flex-col justify-between p-5 ${toneClasses}`}>
      <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">{label}</p>
      <div className="mt-3">
        <p className={`text-2xl font-bold tracking-tight ${valClasses}`}>{value}</p>
        {sub ? <p className="mt-1 text-xs font-medium text-slate-500">{sub}</p> : null}
      </div>
    </div>
  );
}

export default function RiskAnalytics() {
  const { canManage } = useAuth();
  const [portfolio, setPortfolio] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [riskFilter, setRiskFilter] = useState('ALL');
  const [sortOrder, setSortOrder] = useState('desc'); // 'desc' | 'asc'

  const loadPortfolio = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const riskData = await api('/risk/portfolio?limit=100');
      setPortfolio(riskData);
    } catch (err) {
      setError(err.message || 'Failed to load portfolio risk predictions.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canManage) {
      loadPortfolio();
    }
  }, [canManage, loadPortfolio]);

  const predictions = portfolio?.predictions || [];

  const counts = useMemo(() => {
    const summary = { HIGH: 0, MEDIUM: 0, LOW: 0 };
    for (const item of predictions) {
      if (item.riskClassification === 'HIGH') summary.HIGH += 1;
      else if (item.riskClassification === 'MEDIUM') summary.MEDIUM += 1;
      else if (item.riskClassification === 'LOW') summary.LOW += 1;
    }
    return summary;
  }, [predictions]);

  const filteredRows = useMemo(() => {
    const base = riskFilter === 'ALL'
      ? predictions
      : predictions.filter((p) => p.riskClassification === riskFilter);

    return [...base].sort((a, b) =>
      sortOrder === 'desc' ? b.probability - a.probability : a.probability - b.probability,
    );
  }, [predictions, riskFilter, sortOrder]);

  if (!canManage) {
    return <Navigate to="/" replace />;
  }

  const totalPredicted = portfolio?.predictedCount || 0;
  const pct = (count) => (totalPredicted > 0 ? Math.round((count / totalPredicted) * 1000) / 10 : 0);
  const modelVersion = predictions[0]?.modelVersion || '3.0.0';

  if (loading && !portfolio) {
    return (
      <div className="space-y-6">
        <div className="h-8 w-56 animate-pulse rounded-lg bg-slate-200" />
        <div className="grid gap-4 grid-cols-2 lg:grid-cols-5">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="card h-28 animate-pulse bg-slate-100/60" />
          ))}
        </div>
        <div className="card h-64 animate-pulse bg-slate-100/60" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold text-slate-900">Risk Analytics</h1>
            <span className="rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-200/70">
              ML Model v{modelVersion}
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-500">
            Portfolio-level 90-day repayment deterioration predictions for eligible active loans.
          </p>
        </div>

        <button
          type="button"
          onClick={loadPortfolio}
          disabled={loading}
          className="btn-outline py-2 text-xs"
        >
          {loading ? 'Refreshing…' : 'Refresh Predictions'}
        </button>
      </div>

      {error ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-rose-50 p-5 text-rose-700 ring-1 ring-rose-200">
          <div className="flex items-start gap-3">
            <svg className="mt-0.5 size-5 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={1.75} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
            </svg>
            <div>
              <p className="font-semibold">Failed to load risk analytics</p>
              <p className="text-sm">{error}</p>
            </div>
          </div>
          <button type="button" onClick={loadPortfolio} className="btn-outline py-1.5 text-xs">
            Retry
          </button>
        </div>
      ) : null}

      {portfolio ? (
        <>
          {/* KPI Cards */}
          <div className="grid gap-4 grid-cols-2 lg:grid-cols-5">
            <KpiCard
              label="Evaluated Loans"
              value={portfolio.totalEvaluated}
              sub={`${portfolio.skippedCount} ineligible skipped`}
            />
            <KpiCard
              label="Predicted Loans"
              value={portfolio.predictedCount}
              sub={`Scored by v${modelVersion}`}
            />
            <KpiCard
              label="High-Risk Loans"
              value={counts.HIGH}
              sub={`${pct(counts.HIGH)}% of predicted`}
              tone="high"
            />
            <KpiCard
              label="Medium-Risk Loans"
              value={counts.MEDIUM}
              sub={`${pct(counts.MEDIUM)}% of predicted`}
              tone="medium"
            />
            <KpiCard
              label="Low-Risk Loans"
              value={counts.LOW}
              sub={`${pct(counts.LOW)}% of predicted`}
              tone="low"
            />
          </div>

          {/* Risk Distribution Visualization */}
          <section className="card p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-semibold text-slate-900">Risk Distribution</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Proportion of predicted loans across LOW, MEDIUM, and HIGH risk tiers
                </p>
              </div>
              <span className="text-xs font-medium text-slate-500">
                {totalPredicted} {totalPredicted === 1 ? 'loan' : 'loans'} scored
              </span>
            </div>

            {totalPredicted === 0 ? (
              <p className="mt-4 text-xs text-slate-400">No eligible loans available for risk distribution.</p>
            ) : (
              <div className="mt-4 space-y-4">
                <div className="flex h-4 w-full overflow-hidden rounded-full bg-slate-100">
                  {counts.HIGH > 0 && (
                    <div
                      className="bg-rose-500 transition-all duration-300"
                      style={{ width: `${pct(counts.HIGH)}%` }}
                      title={`High Risk: ${counts.HIGH} (${pct(counts.HIGH)}%)`}
                    />
                  )}
                  {counts.MEDIUM > 0 && (
                    <div
                      className="bg-amber-500 transition-all duration-300"
                      style={{ width: `${pct(counts.MEDIUM)}%` }}
                      title={`Medium Risk: ${counts.MEDIUM} (${pct(counts.MEDIUM)}%)`}
                    />
                  )}
                  {counts.LOW > 0 && (
                    <div
                      className="bg-emerald-500 transition-all duration-300"
                      style={{ width: `${pct(counts.LOW)}%` }}
                      title={`Low Risk: ${counts.LOW} (${pct(counts.LOW)}%)`}
                    />
                  )}
                </div>

                <div className="grid gap-3 sm:grid-cols-3">
                  {[
                    { key: 'HIGH', label: 'High Risk', count: counts.HIGH, bar: 'bg-rose-500' },
                    { key: 'MEDIUM', label: 'Medium Risk', count: counts.MEDIUM, bar: 'bg-amber-500' },
                    { key: 'LOW', label: 'Low Risk', count: counts.LOW, bar: 'bg-emerald-500' },
                  ].map((tier) => (
                    <div key={tier.key} className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="flex items-center gap-2 font-semibold text-slate-700">
                          <span className={`size-2.5 rounded-full ${tier.bar}`} />
                          {tier.label}
                        </span>
                        <span className="font-bold text-slate-900">
                          {tier.count} ({pct(tier.count)}%)
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Filter & Sort Controls */}
          <div className="card p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 mr-1">
                Risk Tier:
              </span>
              {RISK_FILTERS.map((filter) => (
                <button
                  key={filter}
                  type="button"
                  onClick={() => setRiskFilter(filter)}
                  className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                    riskFilter === filter
                      ? 'bg-[#0d1e26] text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {filter === 'ALL' ? `All (${predictions.length})` : `${filter} (${counts[filter]})`}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <label htmlFor="risk-sort" className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Sort:
              </label>
              <select
                id="risk-sort"
                value={sortOrder}
                onChange={(e) => setSortOrder(e.target.value)}
                className="form-input w-48 py-1.5 text-xs"
              >
                <option value="desc">Probability: High to Low</option>
                <option value="asc">Probability: Low to High</option>
              </select>
            </div>
          </div>

          {/* Risk Prediction Table */}
          <section className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Loan ID</th>
                    <th>Customer</th>
                    <th>Probability</th>
                    <th>Classification</th>
                    <th>Model Version</th>
                    <th className="text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 text-center">
                        <p className="text-sm font-semibold text-slate-700">No risk predictions match this filter</p>
                        <p className="mt-1 text-xs text-slate-400">
                          {predictions.length === 0
                            ? 'No eligible open loans with installment schedules were found.'
                            : 'Try selecting a different risk classification filter above.'}
                        </p>
                      </td>
                    </tr>
                  ) : (
                    filteredRows.map((item) => {
                      const customer = item.customer;
                      const probPct = (item.probability * 100).toFixed(1);
                      return (
                        <tr key={item.loanId}>
                          <td className="font-mono text-xs text-slate-700">
                            <Link to={`/loans/${item.loanId}`} className="hover:text-emerald-700 hover:underline">
                              {item.loanId.slice(0, 8)}…
                            </Link>
                          </td>
                          <td>
                            {customer?.fullName ? (
                              customer.id ? (
                                <Link
                                  to={`/customers/${customer.id}`}
                                  className="font-medium text-slate-900 hover:text-emerald-700 hover:underline"
                                >
                                  {customer.fullName}
                                </Link>
                              ) : (
                                <span className="font-medium text-slate-900">{customer.fullName}</span>
                              )
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                          <td className="font-semibold text-slate-900">{probPct}%</td>
                          <td>
                            <StatusBadge value={item.riskClassification} kind="risk" />
                          </td>
                          <td>
                            <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                              v{item.modelVersion}
                            </span>
                          </td>
                          <td className="text-right">
                            <Link
                              to={`/loans/${item.loanId}`}
                              className="text-xs font-semibold text-emerald-700 hover:underline"
                            >
                              View Loan
                            </Link>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
