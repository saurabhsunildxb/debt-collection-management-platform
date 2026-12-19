import { useEffect, useState } from 'react';
import { api } from '../api/client';
import Modal from './Modal';
import StatusBadge from './StatusBadge';
import { formatDate, formatDateTime, formatMoney } from '../utils/format';

function SnapshotTable({ title, rows }) {
  return (
    <div className="rounded-xl border border-slate-200/80 bg-white overflow-hidden">
      <div className="border-b border-slate-100 bg-slate-50/70 px-3.5 py-2 flex items-center justify-between">
        <span className="text-xs font-semibold text-slate-700">{title}</span>
        <span className="text-[11px] text-slate-500">{rows.length} installment{rows.length === 1 ? '' : 's'}</span>
      </div>
      {rows.length === 0 ? (
        <p className="p-3.5 text-xs text-slate-400 italic">No previous schedule</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-100 text-slate-500">
                <th className="px-3 py-2 font-semibold">#</th>
                <th className="px-3 py-2 font-semibold">Due Date</th>
                <th className="px-3 py-2 font-semibold">Amount</th>
                <th className="px-3 py-2 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {rows.map((item, idx) => (
                <tr key={idx}>
                  <td className="px-3 py-2 font-medium text-slate-700">#{item.installmentNumber}</td>
                  <td className="px-3 py-2 text-slate-600">{formatDate(item.dueDate)}</td>
                  <td className="px-3 py-2 font-semibold text-slate-800">{formatMoney(item.dueAmount)}</td>
                  <td className="px-3 py-2">
                    <StatusBadge value={item.status} kind="installment" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function ScheduleHistoryModal({ loanId, onClose }) {
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');

    api(`/loans/${loanId}/schedule-history`)
      .then((data) => {
        if (!cancelled) setHistory(data.scheduleHistory || []);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || 'Failed to load schedule history.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [loanId]);

  return (
    <Modal title="Schedule History" onClose={onClose} maxWidthClass="max-w-3xl">
      {loading ? (
        <div className="space-y-4">
          <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
          <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
        </div>
      ) : error ? (
        <div className="rounded-xl bg-rose-50 p-4 text-sm text-rose-700 ring-1 ring-rose-200">
          {error}
        </div>
      ) : history.length === 0 ? (
        <div className="py-10 text-center">
          <p className="text-sm font-semibold text-slate-700">No schedule history yet</p>
          <p className="mt-1 text-xs text-slate-400">
            Schedule creations and updates will appear here.
          </p>
        </div>
      ) : (
        <div className="space-y-5">
          {history.map((entry) => {
            const prevRows = Array.isArray(entry.previousSchedule) ? entry.previousSchedule : [];
            const newRows = Array.isArray(entry.newSchedule) ? entry.newSchedule : [];
            const isGenerated = entry.action === 'GENERATED';

            return (
              <div key={entry.id} className="rounded-2xl border border-slate-200/80 bg-slate-50/60 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span
                      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${
                        isGenerated
                          ? 'bg-emerald-50 text-emerald-700 ring-emerald-200/60'
                          : 'bg-sky-50 text-sky-700 ring-sky-200/60'
                      }`}
                    >
                      {entry.action}
                    </span>
                    <span className="text-xs font-medium text-slate-600">
                      {formatDateTime(entry.createdAt)}
                    </span>
                  </div>
                  {entry.changedBy ? (
                    <span className="text-xs text-slate-500">
                      By <strong className="text-slate-700">{entry.changedBy.name}</strong>
                    </span>
                  ) : null}
                </div>

                {entry.reason ? (
                  <p className="text-xs text-slate-600 bg-white rounded-lg px-3 py-2 ring-1 ring-slate-200/60">
                    <span className="font-semibold text-slate-700">Reason:</span> {entry.reason}
                  </p>
                ) : null}

                <div className="grid gap-3 md:grid-cols-2">
                  <SnapshotTable title="Previous Schedule" rows={prevRows} />
                  <SnapshotTable title="New Schedule" rows={newRows} />
                </div>
              </div>
            );
          })}

          <div className="flex justify-end border-t border-slate-100 pt-4">
            <button type="button" onClick={onClose} className="btn-outline">
              Close
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
