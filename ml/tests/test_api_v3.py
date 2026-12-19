# ml/tests/test_api_v3.py
"""Automated tests for FastAPI v3.0.0 inference service (`ml/api.py`)."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path

from fastapi import HTTPException
from pydantic import ValidationError

from ml.api import (
    FEATURE_COLUMNS_V3,
    EarlyWarningFeaturesV3,
    check_readiness,
    predict,
    predict_from_features,
    validate_metadata_schema,
)


def valid_v3_payload() -> dict:
    return {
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
        "avg_payment_delay_days": -2.0,
        "max_payment_delay_days": 1.0,
        "repayment_count_to_date": 2,
    }


class TestFastAPIV3(unittest.TestCase):
    def test_01_readiness_ok_for_v3_artifacts(self) -> None:
        state = check_readiness()
        self.assertTrue(state["ready"])
        self.assertEqual(state["status"], "ok")
        self.assertEqual(state["model_version"], "3.0.0")
        self.assertEqual(state["feature_count"], 16)
        self.assertEqual(state["threshold"], 0.45)

    def test_02_readiness_degraded_for_missing_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = check_readiness(artifacts_dir=tmp)
            self.assertFalse(state["ready"])
            self.assertEqual(state["status"], "degraded")

    def test_03_metadata_schema_validation_rejects_v2_or_wrong_features(self) -> None:
        with self.assertRaises(ValueError):
            validate_metadata_schema({"model_version": "2.0.0", "feature_columns": FEATURE_COLUMNS_V3, "selected_threshold": 0.45})
        with self.assertRaises(ValueError):
            validate_metadata_schema({"model_version": "3.0.0", "feature_columns": ["total_amount"], "selected_threshold": 0.45})
        with self.assertRaises(ValueError):
            validate_metadata_schema({"model_version": "3.0.0", "feature_columns": FEATURE_COLUMNS_V3, "selected_threshold": 1.5})

    def test_04_predict_returns_v3_response_and_default_threshold(self) -> None:
        req = EarlyWarningFeaturesV3(**valid_v3_payload())
        resp = predict(req)
        self.assertEqual(resp.model_version, "3.0.0")
        self.assertEqual(resp.threshold_used, 0.45)
        self.assertIn(resp.predicted_class, {0, 1})
        self.assertGreaterEqual(resp.probability, 0.0)
        self.assertLessEqual(resp.probability, 1.0)
        self.assertIn(resp.risk_classification, {"LOW", "MEDIUM", "HIGH"})

    def test_05_env_threshold_override(self) -> None:
        old = os.environ.get("ML_PREDICTION_THRESHOLD")
        try:
            os.environ["ML_PREDICTION_THRESHOLD"] = "0.60"
            req = EarlyWarningFeaturesV3(**valid_v3_payload())
            resp = predict_from_features(req)
            self.assertEqual(resp.threshold_used, 0.60)
        finally:
            if old is None:
                os.environ.pop("ML_PREDICTION_THRESHOLD", None)
            else:
                os.environ["ML_PREDICTION_THRESHOLD"] = old

    def test_06_rejects_missing_extra_nan_inf_and_invalid_values(self) -> None:
        # Missing required feature
        p_missing = valid_v3_payload()
        del p_missing["total_amount"]
        with self.assertRaises(ValidationError):
            EarlyWarningFeaturesV3(**p_missing)

        # Unexpected extra feature (PII / syntheticRiskProfile)
        p_extra = valid_v3_payload()
        p_extra["syntheticRiskProfile"] = "HIGH_RISK"
        with self.assertRaises(ValidationError):
            EarlyWarningFeaturesV3(**p_extra)

        # NaN and Infinity rejected
        for bad_val in [float("nan"), float("inf"), float("-inf")]:
            p_nf = valid_v3_payload()
            p_nf["avg_payment_delay_days"] = bad_val
            with self.assertRaises(ValidationError):
                EarlyWarningFeaturesV3(**p_nf)

        # Out-of-bounds max_dpd_at_obs_days >= 30
        p_dpd = valid_v3_payload()
        p_dpd["max_dpd_at_obs_days"] = 30.0
        with self.assertRaises(ValidationError):
            EarlyWarningFeaturesV3(**p_dpd)

        # Invalid installment_frequency
        p_freq = valid_v3_payload()
        p_freq["installment_frequency"] = "YEARLY"
        with self.assertRaises(ValidationError):
            EarlyWarningFeaturesV3(**p_freq)

    def test_07_predict_returns_503_when_artifacts_missing(self) -> None:
        old = os.environ.get("ML_ARTIFACTS_DIR")
        with tempfile.TemporaryDirectory() as tmp:
            try:
                os.environ["ML_ARTIFACTS_DIR"] = tmp
                req = EarlyWarningFeaturesV3(**valid_v3_payload())
                with self.assertRaises(HTTPException) as ctx:
                    predict(req)
                self.assertEqual(ctx.exception.status_code, 503)
            finally:
                if old is None:
                    os.environ.pop("ML_ARTIFACTS_DIR", None)
                else:
                    os.environ["ML_ARTIFACTS_DIR"] = old


if __name__ == "__main__":
    unittest.main()
