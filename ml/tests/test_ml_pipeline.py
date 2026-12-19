# ml/tests/test_ml_pipeline.py
"""Automated unit and integration tests for CollectA ML pipeline and FastAPI inference."""

from __future__ import annotations

import json
import unittest

import joblib
import numpy as np
import pandas as pd
from fastapi import HTTPException
from pydantic import ValidationError

from ml.api import EarlyWarningFeaturesV3, predict
from ml.src.config import (
    ARTIFACTS_DIR,
    FEATURE_COLUMNS,
    FORBIDDEN_LEAKAGE_COLUMNS,
    ID_COLS,
    TARGET_COL,
    TEST_CSV,
    TRAIN_CSV,
    VAL_CSV,
)
from ml.src.data_validation import validate_dataframe, validate_splits_isolation
from ml.src.preprocessing import build_preprocessor


def sample_valid_payload() -> dict:
    return {
        "monthly_income": None,
        "employment_status": None,
        "employment_tenure_months": None,
        "existing_monthly_obligations": None,
        "debt_to_income_ratio": None,
        "principal_amount": 5000.0,
        "interest_rate": 14.5,
        "total_amount": 5725.0,
        "installment_frequency": "MONTHLY",
        "installment_count": 12,
        "loan_purpose": "PERSONAL",
        "loan_age_days": 90,
        "installments_due_to_date": 2,
        "installments_paid_full_to_date": 2,
        "installments_partial_to_date": 0,
        "installments_overdue_at_obs": 0,
        "max_dpd_at_obs_days": 0.0,
        "amount_due_to_date": 954.16,
        "amount_paid_to_date": 954.16,
        "outstanding_balance_at_obs": 4770.84,
        "payment_completion_ratio": 1.0,
        "avg_payment_delay_days": 1.5,
        "max_payment_delay_days": 3.0,
        "repayment_count_to_date": 2,
    }


class TestMLPipeline(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.train_df = pd.read_csv(TRAIN_CSV)
        cls.val_df = pd.read_csv(VAL_CSV)
        cls.test_df = pd.read_csv(TEST_CSV)
        cls.pipeline = joblib.load(ARTIFACTS_DIR / "model_pipeline.joblib")
        cls.metadata = json.loads((ARTIFACTS_DIR / "model_metadata.json").read_text(encoding="utf-8"))

    def test_01_dataset_schema_validation(self) -> None:
        for name, df in [("train", self.train_df), ("val", self.val_df), ("test", self.test_df)]:
            report = validate_dataframe(df, name)
            self.assertEqual(report["duplicate_observations"], 0)
            self.assertEqual(report["infinite_values"], 0)

        bad_df = self.train_df.copy()
        bad_df["unexpected_extra_col"] = 1
        with self.assertRaises(ValueError):
            validate_dataframe(bad_df, "bad")

    def test_02_missing_value_preprocessing_preserves_all_features(self) -> None:
        pre = build_preprocessor()
        X_train = self.train_df[FEATURE_COLUMNS]
        X_val = self.val_df[FEATURE_COLUMNS]
        X_tr_t = pre.fit_transform(X_train)
        X_val_t = pre.transform(X_val)

        self.assertEqual(X_tr_t.shape[0], len(X_train))
        self.assertEqual(X_val_t.shape[0], len(X_val))
        self.assertEqual(X_tr_t.shape[1], X_val_t.shape[1])
        self.assertFalse(np.isnan(X_tr_t).any())
        self.assertFalse(np.isnan(X_val_t).any())

    def test_03_prevention_of_identifier_and_target_leakage(self) -> None:
        for col in ID_COLS + [TARGET_COL]:
            self.assertNotIn(col, FEATURE_COLUMNS)
        self.assertTrue(set(FEATURE_COLUMNS).isdisjoint(FORBIDDEN_LEAKAGE_COLUMNS))
        self.assertEqual(self.metadata["feature_columns"], FEATURE_COLUMNS)

    def test_04_train_val_test_separation(self) -> None:
        iso = validate_splits_isolation(self.train_df, self.val_df, self.test_df)
        self.assertEqual(iso["train_borrowers"], 439)
        self.assertEqual(iso["val_borrowers"], 94)
        self.assertEqual(iso["test_borrowers"], 95)

    def test_05_model_training_artifacts_present(self) -> None:
        self.assertTrue((ARTIFACTS_DIR / "model_pipeline.joblib").exists())
        self.assertTrue((ARTIFACTS_DIR / "preprocessor.joblib").exists())
        self.assertTrue((ARTIFACTS_DIR / "model_metadata.json").exists())
        self.assertTrue((ARTIFACTS_DIR / "feature_importance.json").exists())
        self.assertTrue((ARTIFACTS_DIR / "roc_pr_curves_test.png").exists())
        self.assertIn(self.metadata["selected_model"], {"logistic_regression", "decision_tree", "random_forest"})

    def test_06_prediction_output_format_and_probability_bounds(self) -> None:
        X_val = self.val_df[FEATURE_COLUMNS].head(25)
        probs = self.pipeline.predict_proba(X_val)[:, 1]
        self.assertEqual(len(probs), 25)
        self.assertTrue(np.all((probs >= 0.0) & (probs <= 1.0)))

        v3_payload = {
            "total_amount": 5725.0,
            "installment_frequency": "MONTHLY",
            "installment_count": 12,
            "loan_age_days": 90,
            "installments_due_to_date": 2,
            "installments_paid_full_to_date": 2,
            "installments_partial_to_date": 0,
            "installments_overdue_at_obs": 0,
            "max_dpd_at_obs_days": 0.0,
            "amount_due_to_date": 954.16,
            "amount_paid_to_date": 954.16,
            "outstanding_balance_at_obs": 4770.84,
            "payment_completion_ratio": 1.0,
            "avg_payment_delay_days": 1.5,
            "max_payment_delay_days": 3.0,
            "repayment_count_to_date": 2,
        }
        req = EarlyWarningFeaturesV3(**v3_payload)
        resp = predict(req)
        self.assertIn(resp.predicted_class, {0, 1})
        self.assertGreaterEqual(resp.probability, 0.0)
        self.assertLessEqual(resp.probability, 1.0)
        self.assertIn(resp.risk_classification, {"LOW", "MEDIUM", "HIGH"})
        self.assertEqual(resp.model_version, "3.0.0")

    def test_07_model_save_load_reproducibility(self) -> None:
        reloaded = joblib.load(ARTIFACTS_DIR / "model_pipeline.joblib")
        X_sample = self.val_df[FEATURE_COLUMNS].head(20)
        p1 = self.pipeline.predict_proba(X_sample)[:, 1]
        p2 = reloaded.predict_proba(X_sample)[:, 1]
        np.testing.assert_allclose(p1, p2, rtol=0, atol=1e-12)

    def test_08_api_input_validation_rejects_invalid_schema(self) -> None:
        # Missing required field
        bad1 = {"total_amount": 1000.0}
        with self.assertRaises(ValidationError):
            EarlyWarningFeaturesV3(**bad1)

        # Extra unknown field (extra="forbid")
        bad2 = {
            "total_amount": 5725.0,
            "installment_frequency": "MONTHLY",
            "installment_count": 12,
            "loan_age_days": 90,
            "installments_due_to_date": 2,
            "installments_paid_full_to_date": 2,
            "installments_partial_to_date": 0,
            "installments_overdue_at_obs": 0,
            "max_dpd_at_obs_days": 0.0,
            "amount_due_to_date": 954.16,
            "amount_paid_to_date": 954.16,
            "outstanding_balance_at_obs": 4770.84,
            "payment_completion_ratio": 1.0,
            "avg_payment_delay_days": 1.5,
            "max_payment_delay_days": 3.0,
            "repayment_count_to_date": 2,
            "syntheticRiskProfile": "HIGH_RISK",
        }
        with self.assertRaises(ValidationError):
            EarlyWarningFeaturesV3(**bad2)

    def test_09_prediction_consistency_with_reloaded_v3_pipeline(self) -> None:
        from ml.api import FEATURE_COLUMNS_V3
        from ml.src.train_v3 import ARTIFACTS_V3_DIR, TEST_CSV as V3_TEST_CSV

        v3_pipe = joblib.load(ARTIFACTS_V3_DIR / "model_pipeline.joblib")
        v3_meta = json.loads((ARTIFACTS_V3_DIR / "model_metadata.json").read_text(encoding="utf-8"))
        v3_df = pd.read_csv(V3_TEST_CSV)
        row = v3_df[FEATURE_COLUMNS_V3].iloc[0].to_dict()
        req = EarlyWarningFeaturesV3(**row)
        api_resp = predict(req)

        df_one = pd.DataFrame([row])[FEATURE_COLUMNS_V3]
        direct_prob = float(v3_pipe.predict_proba(df_one)[0, 1])
        self.assertAlmostEqual(api_resp.probability, round(direct_prob, 6), places=6)
        self.assertEqual(api_resp.predicted_class, int(direct_prob >= v3_meta["selected_threshold"]))


if __name__ == "__main__":
    unittest.main()
