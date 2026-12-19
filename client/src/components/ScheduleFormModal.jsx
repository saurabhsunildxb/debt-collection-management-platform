import { useMemo, useState } from 'react';
import { api } from '../api/client';
import Modal from './Modal';
import {
  formatMoney,
  frequencyLabel,
  INSTALLMENT_FREQUENCIES,
  toDateInput,
} from '../utils/format';

export default function ScheduleFormModal({
  loan,
  existingInstallments = [],
  mode = 'generate',
  onClose,
  onSaved,
}) {
  const isEdit = mode === 'edit';
  const defaultDate = toDateInput(existingInstallments[0]?.dueDate || new Date());

  const [frequency, setFrequency] = useState(
    isEdit && loan.installmentFrequency ? loan.installmentFrequency : 'MONTHLY',
  );
  const [installmentCount, setInstallmentCount] = useState(
    isEdit && (loan.installmentCount || existingInstallments.length)
      ? String(loan.installmentCount || existingInstallments.length)
      : '3',
  );
  const [firstDueDate, setFirstDueDate] = useState(defaultDate);
  const [customRows, setCustomRows] = useState(() => {
    if (isEdit && existingInstallments.length > 0) {
      return existingInstallments.map((inst) => ({
        installmentNumber: String(inst.installmentNumber),
        dueDate: toDateInput(inst.dueDate),
        dueAmount: String(inst.dueAmount),
      }));
    }
    return [
      { installmentNumber: '1', dueDate: defaultDate, dueAmount: '' },
    ];
  });
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const loanTotalCents = Math.round(Number(loan.totalAmount || 0) * 100);

  const customTotalCents = useMemo(
    () => customRows.reduce((sum, row) => {
      const val = Number(row.dueAmount);
      if (!Number.isFinite(val) || val <= 0) return sum;
      return sum + Math.round(val * 100);
    }, 0),
    [customRows],
  );

  const periodicPreview = useMemo(() => {
    const count = Number(installmentCount);
    if (!Number.isInteger(count) || count < 1 || loanTotalCents <= 0) return null;
    const baseCents = Math.floor(loanTotalCents / count);
    const remainderCents = loanTotalCents % count;
    return {
      count,
      baseAmount: baseCents / 100,
      lastAmount: (baseCents + remainderCents) / 100,
      hasRoundingDiff: remainderCents !== 0,
    };
  }, [installmentCount, loanTotalCents]);

  function addCustomRow() {
    const maxNum = customRows.reduce(
      (max, r) => Math.max(max, Number(r.installmentNumber) || 0),
      0,
    );
    setCustomRows((prev) => [
      ...prev,
      {
        installmentNumber: String(maxNum + 1),
        dueDate: prev[prev.length - 1]?.dueDate || defaultDate,
        dueAmount: '',
      },
    ]);
  }

  function removeCustomRow(index) {
    setCustomRows((prev) => prev.filter((_, i) => i !== index));
  }

  function updateCustomRow(index, field, value) {
    setCustomRows((prev) =>
      prev.map((row, i) => (i === index ? { ...row, [field]: value } : row)),
    );
  }

  function validatePayload() {
    if (frequency === 'MONTHLY' || frequency === 'WEEKLY') {
      const count = Number(installmentCount);
      if (!Number.isInteger(count) || count < 1 || count > 360) {
        return 'Number of installments must be a whole number between 1 and 360.';
      }
      if (!firstDueDate || Number.isNaN(new Date(firstDueDate).getTime())) {
        return 'Please enter a valid first installment due date.';
      }
      return null;
    }

    if (customRows.length === 0) {
      return 'Add at least one installment row for a custom schedule.';
    }

    const seenNumbers = new Set();
    let sumCents = 0;

    for (let i = 0; i < customRows.length; i += 1) {
      const row = customRows[i];
      const num = Number(row.installmentNumber);
      if (!Number.isInteger(num) || num < 1) {
        return `Row ${i + 1}: Installment number must be a positive whole number.`;
      }
      if (seenNumbers.has(num)) {
        return `Duplicate installment number #${num}. Each installment number must be unique.`;
      }
      seenNumbers.add(num);

      if (!row.dueDate || Number.isNaN(new Date(row.dueDate).getTime())) {
        return `Row ${i + 1}: Please enter a valid due date.`;
      }

      const amt = Number(row.dueAmount);
      if (!Number.isFinite(amt) || amt <= 0) {
        return `Row ${i + 1}: Amount must be greater than 0.`;
      }
      sumCents += Math.round(amt * 100);
    }

    if (sumCents !== loanTotalCents) {
      return `Custom installment total (${formatMoney(sumCents / 100)}) must equal the loan total (${formatMoney(loanTotalCents / 100)}).`;
    }

    return null;
  }

  async function handleSubmit(event) {
    event.preventDefault();
    const validationError = validatePayload();
    if (validationError) {
      setError(validationError);
      return;
    }

    setSaving(true);
    setError('');

    try {
      const body =
        frequency === 'CUSTOM'
          ? {
              installmentFrequency: 'CUSTOM',
              installments: customRows.map((row) => ({
                installmentNumber: Number(row.installmentNumber),
                dueDate: row.dueDate,
                dueAmount: Number(row.dueAmount),
              })),
              ...(reason.trim() ? { reason: reason.trim() } : {}),
            }
          : {
              installmentFrequency: frequency,
              installmentCount: Number(installmentCount),
              firstDueDate,
              ...(reason.trim() ? { reason: reason.trim() } : {}),
            };

      await api(`/loans/${loan.id}/schedule`, {
        method: isEdit ? 'PUT' : 'POST',
        body,
      });

      onSaved(isEdit ? 'Schedule updated successfully.' : 'Schedule generated successfully.');
    } catch (err) {
      setError(err.message || 'Failed to save installment schedule.');
    } finally {
      setSaving(false);
    }
  }

  const diffCents = loanTotalCents - customTotalCents;

  return (
    <Modal
      title={isEdit ? 'Edit Installment Schedule' : 'Generate Installment Schedule'}
      onClose={onClose}
      maxWidthClass="max-w-2xl"
    >
      <form onSubmit={handleSubmit} className="space-y-5">
        {error ? (
          <div className="flex items-start gap-2.5 rounded-xl bg-rose-50 p-3.5 text-sm text-rose-700 ring-1 ring-rose-200">
            <svg className="mt-0.5 size-4 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={1.75} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
            </svg>
            <span>{error}</span>
          </div>
        ) : null}

        {/* Frequency selector */}
        <div>
          <span className="form-label">Repayment Frequency</span>
          <div className="grid grid-cols-3 gap-2">
            {INSTALLMENT_FREQUENCIES.map((freq) => {
              const active = frequency === freq;
              return (
                <button
                  key={freq}
                  type="button"
                  onClick={() => {
                    setFrequency(freq);
                    setError('');
                  }}
                  className={`rounded-xl px-3 py-2.5 text-sm font-medium transition-all ring-1 ${
                    active
                      ? 'bg-[#0d1e26] text-white ring-[#0d1e26] shadow-xs'
                      : 'bg-white text-slate-700 ring-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {frequencyLabel(freq)}
                </button>
              );
            })}
          </div>
        </div>

        {/* MONTHLY / WEEKLY inputs */}
        {frequency !== 'CUSTOM' ? (
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="form-label">
                  Number of Installments<span className="text-rose-500 ml-0.5">*</span>
                </span>
                <input
                  required
                  type="number"
                  min="1"
                  max="360"
                  step="1"
                  className="form-input"
                  value={installmentCount}
                  onChange={(e) => setInstallmentCount(e.target.value)}
                />
              </label>

              <label className="block">
                <span className="form-label">
                  First Installment Due Date<span className="text-rose-500 ml-0.5">*</span>
                </span>
                <input
                  required
                  type="date"
                  className="form-input"
                  value={firstDueDate}
                  onChange={(e) => setFirstDueDate(e.target.value)}
                />
              </label>
            </div>

            <div className="rounded-xl bg-slate-50 p-4 ring-1 ring-slate-200/70">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="text-slate-600">Scheduled Total (Loan Total)</span>
                <span className="font-bold text-slate-900">{formatMoney(loan.totalAmount)}</span>
              </div>
              {periodicPreview ? (
                <p className="mt-1.5 text-xs text-slate-500">
                  {periodicPreview.count} {frequencyLabel(frequency).toLowerCase()} installment
                  {periodicPreview.count === 1 ? '' : 's'} of{' '}
                  <strong className="text-slate-800">{formatMoney(periodicPreview.baseAmount)}</strong>
                  {periodicPreview.hasRoundingDiff
                    ? ` (final installment adjusted to ${formatMoney(periodicPreview.lastAmount)} for exact rounding)`
                    : ''}
                  .
                </p>
              ) : null}
            </div>
          </div>
        ) : (
          /* CUSTOM rows */
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="form-label mb-0">Custom Installments</span>
              <button
                type="button"
                onClick={addCustomRow}
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 transition-colors"
              >
                <svg className="size-3.5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                </svg>
                Add Row
              </button>
            </div>

            <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
              {customRows.map((row, idx) => (
                <div
                  key={idx}
                  className="grid grid-cols-12 items-end gap-2 rounded-xl bg-slate-50 p-3 ring-1 ring-slate-200/70"
                >
                  <label className="col-span-3 sm:col-span-2 block">
                    <span className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                      #
                    </span>
                    <input
                      required
                      type="number"
                      min="1"
                      step="1"
                      className="form-input py-2 text-xs"
                      value={row.installmentNumber}
                      onChange={(e) => updateCustomRow(idx, 'installmentNumber', e.target.value)}
                    />
                  </label>

                  <label className="col-span-9 sm:col-span-5 block">
                    <span className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                      Due Date
                    </span>
                    <input
                      required
                      type="date"
                      className="form-input py-2 text-xs"
                      value={row.dueDate}
                      onChange={(e) => updateCustomRow(idx, 'dueDate', e.target.value)}
                    />
                  </label>

                  <label className="col-span-9 sm:col-span-4 block">
                    <span className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                      Amount ($)
                    </span>
                    <input
                      required
                      type="number"
                      step="0.01"
                      min="0.01"
                      placeholder="0.00"
                      className="form-input py-2 text-xs"
                      value={row.dueAmount}
                      onChange={(e) => updateCustomRow(idx, 'dueAmount', e.target.value)}
                    />
                  </label>

                  <div className="col-span-3 sm:col-span-1 flex justify-end">
                    <button
                      type="button"
                      onClick={() => removeCustomRow(idx)}
                      disabled={customRows.length <= 1}
                      aria-label={`Remove installment row ${idx + 1}`}
                      className="flex size-9 items-center justify-center rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                    >
                      <svg className="size-4" fill="none" viewBox="0 0 24 24" strokeWidth={1.75} stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" />
                      </svg>
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Live total comparison */}
            <div
              className={`rounded-xl p-3.5 text-xs ring-1 ${
                diffCents === 0
                  ? 'bg-emerald-50 text-emerald-800 ring-emerald-200'
                  : 'bg-amber-50 text-amber-800 ring-amber-200'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  Live Installment Total:{' '}
                  <strong className="font-bold">{formatMoney(customTotalCents / 100)}</strong>
                </span>
                <span>
                  Required Loan Total:{' '}
                  <strong className="font-bold">{formatMoney(loanTotalCents / 100)}</strong>
                </span>
              </div>
              {diffCents !== 0 ? (
                <p className="mt-1 font-medium">
                  {diffCents > 0
                    ? `Remaining to allocate: ${formatMoney(diffCents / 100)}`
                    : `Exceeds loan total by: ${formatMoney(Math.abs(diffCents) / 100)}`}
                </p>
              ) : (
                <p className="mt-1 font-medium">Totals match the loan repayment amount.</p>
              )}
            </div>
          </div>
        )}

        {/* Reason */}
        <label className="block">
          <span className="form-label">Reason / Notes (optional)</span>
          <input
            type="text"
            className="form-input"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={isEdit ? 'e.g. Customer requested extended due dates' : 'e.g. Initial repayment schedule'}
          />
        </label>

        <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4">
          <button type="button" onClick={onClose} className="btn-outline">
            Cancel
          </button>
          <button type="submit" disabled={saving} className="btn-primary">
            {saving
              ? isEdit ? 'Updating Schedule…' : 'Generating Schedule…'
              : isEdit ? 'Save Schedule' : 'Generate Schedule'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
