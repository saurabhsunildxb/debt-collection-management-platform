import { useMemo, useState } from 'react';
import StatusBadge from './StatusBadge';
import ScheduleFormModal from './ScheduleFormModal';
import InstallmentDetailModal from './InstallmentDetailModal';
import ScheduleHistoryModal from './ScheduleHistoryModal';
import { formatDate, formatMoney, frequencyLabel } from '../utils/format';

export default function InstallmentScheduleSection({
  loan,
  installments = [],
  loading = false,
  canManage = false,
  onScheduleChanged,
}) {
  const [formModalMode, setFormModalMode] = useState(null); // 'generate' | 'edit' | null
  const [selectedInstallmentId, setSelectedInstallmentId] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [successMessage, setSuccessMessage] = useState('');

  const hasSchedule = installments.length > 0;

  const summary = useMemo(() => {
    const totalScheduled = installments.reduce((sum, i) => sum + Number(i.dueAmount || 0), 0);
    const totalPaid = installments.reduce((sum, i) => sum + Number(i.paidAmount || 0), 0);
    const remainingBalance = Math.max(0, Math.round((totalScheduled - totalPaid) * 100) / 100);
    return {
      totalScheduled,
      totalPaid,
      remainingBalance,
    };
  }, [installments]);

  async function handleSaved(message) {
    setFormModalMode(null);
    setSuccessMessage(message);
    if (onScheduleChanged) {
      await onScheduleChanged();
    }
  }

  return (
    <section className="card overflow-hidden">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-6 py-4">
        <div>
          <h2 className="font-semibold text-slate-900">Installment Schedule</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Installment-level repayment breakdown and payment tracking
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            className="btn-outline py-2 text-xs"
          >
            Schedule History
          </button>

          {canManage && hasSchedule ? (
            <button
              type="button"
              onClick={() => {
                setSuccessMessage('');
                setFormModalMode('edit');
              }}
              className="btn-outline py-2 text-xs"
            >
              Edit Schedule
            </button>
          ) : null}

          {canManage && !hasSchedule ? (
            <button
              type="button"
              onClick={() => {
                setSuccessMessage('');
                setFormModalMode('generate');
              }}
              className="btn-primary py-2 text-xs"
            >
              Generate Schedule
            </button>
          ) : null}
        </div>
      </div>

      {/* Success Banner */}
      {successMessage ? (
        <div className="mx-6 mt-4 flex items-center justify-between gap-3 rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-800 ring-1 ring-emerald-200">
          <span>{successMessage}</span>
          <button
            type="button"
            onClick={() => setSuccessMessage('')}
            className="text-xs font-semibold text-emerald-700 hover:underline"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="p-6 space-y-3">
          <div className="grid gap-3 grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
            {[...Array(6)].map((_, i) => (
              <div key={i} className="h-16 animate-pulse rounded-xl bg-slate-100" />
            ))}
          </div>
          <div className="h-32 animate-pulse rounded-xl bg-slate-100" />
        </div>
      ) : !hasSchedule ? (
        <div className="px-6 py-12 text-center">
          <div className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-slate-100 text-slate-400">
            <svg className="size-6" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5" />
            </svg>
          </div>
          <p className="mt-3 text-sm font-semibold text-slate-700">No installment schedule generated</p>
          <p className="mt-1 text-xs text-slate-400">
            {canManage
              ? 'Generate a monthly, weekly, or custom repayment schedule for this loan.'
              : 'No installment schedule has been configured for this loan yet.'}
          </p>
          {canManage ? (
            <button
              type="button"
              onClick={() => {
                setSuccessMessage('');
                setFormModalMode('generate');
              }}
              className="btn-primary mt-4 py-2 text-xs"
            >
              Generate Schedule
            </button>
          ) : null}
        </div>
      ) : (
        <>
          {/* Summary Metrics */}
          <div className="grid gap-3 grid-cols-2 md:grid-cols-3 xl:grid-cols-6 p-6 pb-4">
            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Frequency</p>
              <p className="mt-1 text-sm font-bold text-slate-900">
                {frequencyLabel(loan.installmentFrequency)}
              </p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Installments</p>
              <p className="mt-1 text-sm font-bold text-slate-900">
                {loan.installmentCount || installments.length}
              </p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Scheduled Total</p>
              <p className="mt-1 text-sm font-bold text-slate-900">{formatMoney(summary.totalScheduled)}</p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Paid (Installments)</p>
              <p className="mt-1 text-sm font-bold text-emerald-700">{formatMoney(summary.totalPaid)}</p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Remaining</p>
              <p className="mt-1 text-sm font-bold text-slate-900">{formatMoney(summary.remainingBalance)}</p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Generated</p>
              <p className="mt-1 text-sm font-bold text-slate-900">{formatDate(loan.scheduleGeneratedAt)}</p>
            </div>
          </div>

          {/* Installments Table */}
          <div className="overflow-x-auto border-t border-slate-100">
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Due Date</th>
                  <th>Due Amount</th>
                  <th>Paid Amount</th>
                  <th>Remaining</th>
                  <th>Status</th>
                  <th>Paid Date</th>
                </tr>
              </thead>
              <tbody>
                {installments.map((inst) => (
                  <tr
                    key={inst.id}
                    onClick={() => setSelectedInstallmentId(inst.id)}
                    className="cursor-pointer"
                    title="Click to view installment details"
                  >
                    <td className="font-semibold text-slate-900">#{inst.installmentNumber}</td>
                    <td>{formatDate(inst.dueDate)}</td>
                    <td className="font-medium">{formatMoney(inst.dueAmount)}</td>
                    <td className="font-medium text-emerald-700">{formatMoney(inst.paidAmount)}</td>
                    <td className="font-medium">{formatMoney(inst.remainingBalance)}</td>
                    <td>
                      <StatusBadge value={inst.status} kind="installment" />
                    </td>
                    <td className="text-slate-500">{formatDate(inst.paidAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Modals */}
      {formModalMode ? (
        <ScheduleFormModal
          loan={loan}
          existingInstallments={installments}
          mode={formModalMode}
          onClose={() => setFormModalMode(null)}
          onSaved={handleSaved}
        />
      ) : null}

      {selectedInstallmentId ? (
        <InstallmentDetailModal
          loanId={loan.id}
          installmentId={selectedInstallmentId}
          onClose={() => setSelectedInstallmentId(null)}
        />
      ) : null}

      {historyOpen ? (
        <ScheduleHistoryModal
          loanId={loan.id}
          onClose={() => setHistoryOpen(false)}
        />
      ) : null}
    </section>
  );
}
