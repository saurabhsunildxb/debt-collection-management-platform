import { useEffect, useState } from 'react';
import { api } from '../api/client';
import Modal from './Modal';
import StatusBadge from './StatusBadge';
import { formatDate, formatMoney } from '../utils/format';

export default function InstallmentDetailModal({ loanId, installmentId, onClose }) {
  const [installment, setInstallment] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');

    api(`/loans/${loanId}/installments/${installmentId}`)
      .then((data) => {
        if (!cancelled) setInstallment(data.installment);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || 'Failed to load installment details.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [loanId, installmentId]);

  return (
    <Modal
      title={installment ? `Installment #${installment.installmentNumber}` : 'Installment Details'}
      onClose={onClose}
      maxWidthClass="max-w-xl"
    >
      {loading ? (
        <div className="space-y-4">
          <div className="h-16 animate-pulse rounded-xl bg-slate-100" />
          <div className="h-28 animate-pulse rounded-xl bg-slate-100" />
        </div>
      ) : error ? (
        <div className="rounded-xl bg-rose-50 p-4 text-sm text-rose-700 ring-1 ring-rose-200">
          {error}
        </div>
      ) : installment ? (
        <div className="space-y-5">
          {/* Status & Dates */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-50 p-4 ring-1 ring-slate-200/70">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">Status</p>
              <div className="mt-1">
                <StatusBadge value={installment.status} kind="installment" />
              </div>
            </div>
            <div className="text-right">
              <p className="text-xs text-slate-500">
                Due Date: <strong className="text-slate-800">{formatDate(installment.dueDate)}</strong>
              </p>
              <p className="mt-0.5 text-xs text-slate-500">
                Paid Date: <strong className="text-slate-800">{formatDate(installment.paidAt)}</strong>
              </p>
            </div>
          </div>

          {/* Amounts */}
          <div className="grid grid-cols-3 gap-3">
            <div className="rounded-xl border border-slate-100 bg-white p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Due Amount</p>
              <p className="mt-1 text-base font-bold text-slate-900">{formatMoney(installment.dueAmount)}</p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-white p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Paid Amount</p>
              <p className="mt-1 text-base font-bold text-emerald-700">{formatMoney(installment.paidAmount)}</p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-white p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Remaining</p>
              <p className="mt-1 text-base font-bold text-slate-900">{formatMoney(installment.remainingBalance)}</p>
            </div>
          </div>

          {/* Associated Repayment Allocations */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-slate-900">Repayment Allocations</h3>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600">
                {(installment.allocations || []).length}
              </span>
            </div>

            {(installment.allocations || []).length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center text-xs text-slate-500">
                No repayments have been allocated to this installment yet.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 rounded-xl border border-slate-200/80 overflow-hidden">
                {installment.allocations.map((alloc) => (
                  <div key={alloc.id} className="flex items-center justify-between px-4 py-3 bg-white">
                    <div>
                      <p className="text-sm font-medium text-slate-900">
                        {formatDate(alloc.repayment?.paymentDate || alloc.createdAt)}
                      </p>
                      <p className="text-xs text-slate-500">
                        {alloc.repayment?.notes || 'No notes'}
                        {alloc.repayment?.amount !== undefined
                          ? ` • Repayment total: ${formatMoney(alloc.repayment.amount)}`
                          : ''}
                      </p>
                    </div>
                    <span className="text-sm font-bold text-emerald-700">
                      {formatMoney(alloc.allocatedAmount)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex justify-end border-t border-slate-100 pt-4">
            <button type="button" onClick={onClose} className="btn-outline">
              Close
            </button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
