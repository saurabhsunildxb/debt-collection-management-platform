# CollectA — ML Dataset Specification (Phase 2)

## Overview

The ML dataset is exported from historical loan observation snapshots (`server/scripts/exportMlDataset.js`) into `server/exports/`:
- `ml_dataset_all.csv`
- `ml_dataset_train.csv`
- `ml_dataset_val.csv`
- `ml_dataset_test.csv`

> **Note:** The dataset is generated from synthetic borrower profiles and simulated repayment histories for pipeline development. Synthetic-data performance does not represent real-world predictive accuracy.

---

## Observation & Prediction Windows

- **Observation Date (`T_obs`)**: Sampled every 30 days starting at `loan.createdAt + 30 days`.
- **Prediction Window**: `(T_obs, T_obs + 90 days]`.
- **Exclusion Rules**:
  1. Loans without an installment schedule are excluded.
  2. Snapshots where `T_obs + 90 days > reference_end_date (2026-12-14)` are excluded so every row has a complete 90-day future observation window.
  3. Snapshots where the loan's `outstanding_balance_at_obs <= 0` (already closed before `T_obs`) are excluded.

---

## Target Label Definition (`high_risk_90d`)

`high_risk_90d` is a binary label (`0` or `1`) derived **strictly from repayment allocations within `(T_obs, T_obs + 90 days]`**:

- **`high_risk_90d = 1`** if, evaluated at `T_obs + 90 days`:
  1. At least one installment with `dueDate <= T_obs + 60 days` remains unpaid or underpaid (`30+ DPD` within/at the end of the 90-day window), **OR**
  2. At least 2 installments with `dueDate <= T_obs + 90 days` remain unpaid or underpaid.
- **`high_risk_90d = 0`** otherwise.

---

## Data Leakage Prevention

- All repayment, installment, and collection activity features are filtered strictly to `timestamp <= T_obs`.
- Future repayments, future collection outcomes, final `Loan.status`, and `Customer.syntheticRiskProfile` are **never** included as input features or used to compute `high_risk_90d`.
- No PII (`fullName`, `email`, `phone`, `address`, `nationalId`, `password`) is exported.

---

## Train / Validation / Test Split Strategy

- **Borrower-Grouped + Chronological**: Borrowers (`borrower_id`) are ordered by their earliest `observation_date` and assigned sequentially to:
  - `train`: 70% of borrowers
  - `val`: 15% of borrowers
  - `test`: 15% of borrowers
- Individual snapshots belonging to the same borrower are never split across train, validation, and test sets.

---

## Feature Definitions

| Column | Description | Leakage Guard |
|---|---|---|
| `borrower_id` | Borrower UUID (for group splitting only, not a model feature) | Identifier |
| `loan_id` | Loan UUID (traceability only) | Identifier |
| `observation_date` | Snapshot date `T_obs` | Anchor |
| `monthly_income` | Borrower stated monthly income | Origination |
| `employment_status` | `EMPLOYED`, `SELF_EMPLOYED`, `UNEMPLOYED`, `RETIRED`, `PART_TIME` | Origination |
| `employment_tenure_months` | Months at current employment | Origination |
| `existing_monthly_obligations` | Stated monthly debt obligations | Origination |
| `debt_to_income_ratio` | `(existing_monthly_obligations + monthly_installment_equiv) / monthly_income` | Origination |
| `principal_amount` | Loan principal | Origination |
| `interest_rate` | Annual/loan interest rate (%) | Origination |
| `total_amount` | Total scheduled repayment amount | Origination |
| `installment_frequency` | `MONTHLY`, `WEEKLY`, `CUSTOM` | Origination |
| `installment_count` | Number of scheduled installments | Origination |
| `loan_purpose` | `PERSONAL`, `BUSINESS`, `EDUCATION`, etc. | Origination |
| `loan_age_days` | Days elapsed from `loan.createdAt` to `T_obs` | `<= T_obs` |
| `installments_due_to_date` | Installments with `dueDate <= T_obs` | `<= T_obs` |
| `installments_paid_full_to_date` | Installments fully paid by `T_obs` | `<= T_obs` |
| `installments_partial_to_date` | Installments partially paid by `T_obs` | `<= T_obs` |
| `installments_overdue_at_obs` | Installments with `dueDate < T_obs` and unpaid/underpaid at `T_obs` | `<= T_obs` |
| `amount_due_to_date` | Sum of `dueAmount` for `dueDate <= T_obs` | `<= T_obs` |
| `amount_paid_to_date` | Sum of repayments with `paymentDate <= T_obs` | `<= T_obs` |
| `outstanding_balance_at_obs` | `total_amount - amount_paid_to_date` | `<= T_obs` |
| `payment_completion_ratio` | `amount_paid_to_date / max(amount_due_to_date, 1)` | `<= T_obs` |
| `avg_payment_delay_days` | Mean `(paymentDate - dueDate)` in days for paid installments `<= T_obs` | `<= T_obs` |
| `max_payment_delay_days` | Max payment delay in days `<= T_obs` | `<= T_obs` |
| `repayment_count_to_date` | Count of repayments `<= T_obs` | `<= T_obs` |
| `partial_payment_count_to_date` | Count of partial repayments `<= T_obs` | `<= T_obs` |
| `activities_count_to_date` | Collection activities for borrower `[createdAt, T_obs]` | `<= T_obs` |
| `calls_count_to_date` | `CALL` activities `<= T_obs` | `<= T_obs` |
| `visits_count_to_date` | `VISIT` activities `<= T_obs` | `<= T_obs` |
| `no_answer_count_to_date` | `NO_ANSWER` outcomes `<= T_obs` | `<= T_obs` |
| `refused_count_to_date` | `REFUSED` outcomes `<= T_obs` | `<= T_obs` |
| `promise_to_pay_count_to_date` | `PROMISE_TO_PAY` outcomes `<= T_obs` | `<= T_obs` |
| `high_risk_90d` | Binary target label (`0` or `1`) | `(T_obs, T_obs + 90d]` |

---

## Early-Warning Dataset (`ml_early_warning_*.csv` — Audited)

Exported via `server/scripts/exportEarlyWarningDataset.js` into `server/exports/audit_early_warning/` (preserving existing CSVs and trained model artifacts until validated):
- `ml_early_warning_all.csv`
- `ml_early_warning_train.csv`
- `ml_early_warning_val.csv`
- `ml_early_warning_test.csv`

### Additional Eligibility Filters
1. **Existing 30+ DPD excluded**: Excludes any observation `(loan, T_obs)` where the historical schedule at `T_obs` already has an installment with `dueDate <= T_obs - 30 days` and `paidByObs < dueAmount - 0.01`. Current (`0` overdue) and mildly late (`1–29` DPD) observations remain eligible.
2. **Schedule existence at `T_obs`**: Excludes observations where no `ScheduleHistory` record existed on or before `T_obs` (`excludedNoScheduleAtObs`).

### Target Label (`future_deterioration_90d`)
Evaluated at `T_obs + 90 days` using repayments with `paymentDate <= T_obs + 90 days`:
- **`1`** if at least 1 installment with `dueDate <= T_obs + 60 days` remains unpaid/underpaid at `T_obs + 90 days` (reaches 30+ DPD), **OR** at least 2 installments with `dueDate <= T_obs + 90 days` remain unpaid/underpaid at `T_obs + 90 days`.
- **`0`** otherwise.

### Audited Leakage Fixes & Schema Limitations
1. **Repayments & Allocations**:
   - Repayments are included in features at `T_obs` only if **both** `paymentDate <= T_obs` **and** `createdAt <= T_obs` (prevents backdated repayments from leaking).
   - Allocations are included in features at `T_obs` only if `allocation.createdAt <= T_obs`, `repayment.paymentDate <= T_obs`, and `repayment.createdAt <= T_obs`.
2. **Payment Calculations**:
   - `installments_partial_to_date` is computed from cumulative eligible allocations per installment (`0 < paidByObs < dueAmount - 0.01`), replacing the flawed per-allocation `partial_payment_count_to_date`.
   - `payment_completion_ratio` is computed as `min(1, sum(min(dueAmount, paidByObs) for dueDate <= T_obs) / amount_due_to_date)` so advance payments on future installments do not push the ratio above `1.0`.
3. **Historical Schedule Reconstruction**:
   - Uses the latest `ScheduleHistory` record with `createdAt <= T_obs` to reconstruct `installment_count`, `total_amount`, `installment_frequency`, and installment due dates/amounts at `T_obs`.
4. **Collection Activities Excluded**:
   - `CollectionActivity` lacks `updatedAt`, soft-delete (`deletedAt`), and an audit history table; `PATCH /activities/:id` and `DELETE /activities/:id` mutate/remove historical records. All 6 activity features are therefore **excluded** until an append-only `CollectionActivityHistory` table + soft-delete are added.
5. **Mutable Customer & Loan Fields**:
   - If `customer.updatedAt > T_obs`, mutable borrower fields (`monthly_income`, `employment_status`, `employment_tenure_months`, `existing_monthly_obligations`, and `debt_to_income_ratio`) are set to `null` rather than leaking post-`T_obs` edits. Full historical fidelity requires an append-only `CustomerHistory` snapshot table.
   - `Loan.principalAmount`, `Loan.interestRate`, and `Loan.loanPurpose` are treated as origination terms (note: `PATCH /loans/:id` can mutate them without a `LoanHistory` table). `Loan.status`, `Loan.dueDate`, `Loan.amountPaid`, and `Loan.outstandingBalance` are never read directly.
6. **DTI (`debt_to_income_ratio`)**:
   - `MONTHLY`: `total_amount / count`
   - `WEEKLY`: `(total_amount / count) * (52 / 12)`
   - `CUSTOM`: `total_amount / (span_days / 30.4375)` using actual schedule duration from origination to final due date (or `null` if `< 7` days or customer income missing/mutated).


