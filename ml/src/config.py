# ml/src/config.py
"""Configuration and schema constants for CollectA Early-Warning ML pipeline."""

from pathlib import Path

RANDOM_SEED = 42
MODEL_VERSION = "2.0.0"

ROOT_DIR = Path(__file__).resolve().parent.parent.parent
AUDITED_EXPORTS_DIR = ROOT_DIR / "server" / "exports" / "audit_early_warning"
ARTIFACTS_DIR = ROOT_DIR / "ml" / "artifacts_v2"

TRAIN_CSV = AUDITED_EXPORTS_DIR / "ml_early_warning_train.csv"
VAL_CSV = AUDITED_EXPORTS_DIR / "ml_early_warning_val.csv"
TEST_CSV = AUDITED_EXPORTS_DIR / "ml_early_warning_test.csv"

TARGET_COL = "future_deterioration_90d"
ID_COLS = ["borrower_id", "loan_id", "observation_date"]

NUMERIC_FEATURES = [
    "monthly_income",
    "employment_tenure_months",
    "existing_monthly_obligations",
    "debt_to_income_ratio",
    "principal_amount",
    "interest_rate",
    "total_amount",
    "installment_count",
    "loan_age_days",
    "installments_due_to_date",
    "installments_paid_full_to_date",
    "installments_partial_to_date",
    "installments_overdue_at_obs",
    "max_dpd_at_obs_days",
    "amount_due_to_date",
    "amount_paid_to_date",
    "outstanding_balance_at_obs",
    "payment_completion_ratio",
    "avg_payment_delay_days",
    "max_payment_delay_days",
    "repayment_count_to_date",
]

CATEGORICAL_FEATURES = [
    "employment_status",
    "installment_frequency",
    "loan_purpose",
]

FEATURE_COLUMNS = [
    "monthly_income",
    "employment_status",
    "employment_tenure_months",
    "existing_monthly_obligations",
    "debt_to_income_ratio",
    "principal_amount",
    "interest_rate",
    "total_amount",
    "installment_frequency",
    "installment_count",
    "loan_purpose",
    "loan_age_days",
    "installments_due_to_date",
    "installments_paid_full_to_date",
    "installments_partial_to_date",
    "installments_overdue_at_obs",
    "max_dpd_at_obs_days",
    "amount_due_to_date",
    "amount_paid_to_date",
    "outstanding_balance_at_obs",
    "payment_completion_ratio",
    "avg_payment_delay_days",
    "max_payment_delay_days",
    "repayment_count_to_date",
]

EXPECTED_CSV_COLUMNS = ID_COLS + FEATURE_COLUMNS + [TARGET_COL]

FORBIDDEN_LEAKAGE_COLUMNS = {
    "password",
    "email",
    "phone",
    "nationalId",
    "fullName",
    "address",
    "syntheticRiskProfile",
    "syntheticKey",
    "status",
    "high_risk_90d",
    "activities_count_to_date",
    "calls_count_to_date",
    "visits_count_to_date",
    "no_answer_count_to_date",
    "refused_count_to_date",
    "promise_to_pay_count_to_date",
    "partial_payment_count_to_date",
}
