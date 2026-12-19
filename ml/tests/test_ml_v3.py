# ml/tests/test_ml_v3.py
"""Automated tests for CollectA ML v3.0.0 artifacts and audited v2 dataset."""

from __future__ import annotations

import json
import unittest

import joblib
import numpy as np
import pandas as pd

from ml.src.train_v3 import (
    ALL_CSV,
    ARTIFACTS_V2_DIR,
    ARTIFACTS_V3_DIR,
    FEATURE_COLUMNS,
    FORBIDDEN_COLUMNS,
    ID_COLS,
    MODEL_VERSION,
    TARGET_COL,
    TEST_CSV,
    TRAIN_CSV,
    VAL_CSV,
    validate_borrower_isolation,
    validate_v2_dataframe,
)


class TestMLV3(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.all_df = pd.read_csv(ALL_CSV)
        cls.train_df = pd.read_csv(TRAIN_CSV)
        cls.val_df = pd.read_csv(VAL_CSV)
        cls.test_df = pd.read_csv(TEST_CSV)
        cls.pipeline = joblib.load(ARTIFACTS_V3_DIR / "model_pipeline.joblib")
        cls.metadata = json.loads((ARTIFACTS_V3_DIR / "model_metadata.json").read_text(encoding="utf-8"))
        cls.importance = json.loads((ARTIFACTS_V3_DIR / "feature_importance.json").read_text(encoding="utf-8"))

    def test_01_v2_dataset_validation_and_split_isolation(self) -> None:
        for name, df in [("all", self.all_df), ("train", self.train_df), ("val", self.val_df), ("test", self.test_df)]:
            report = validate_v2_dataframe(df, name)
            self.assertEqual(report["duplicate_observations"], 0)
            self.assertEqual(report["missing_value_counts"], {})

        iso = validate_borrower_isolation(self.train_df, self.val_df, self.test_df, self.all_df)
        self.assertEqual(iso["total_borrowers"], 628)
        self.assertEqual(iso["train_borrowers"], 439)
        self.assertEqual(iso["val_borrowers"], 94)
        self.assertEqual(iso["test_borrowers"], 95)

    def test_02_no_forbidden_or_identifier_columns_in_features(self) -> None:
        for col in ID_COLS + [TARGET_COL]:
            self.assertNotIn(col, FEATURE_COLUMNS)
        self.assertTrue(set(FEATURE_COLUMNS).isdisjoint(FORBIDDEN_COLUMNS))
        self.assertEqual(len(FEATURE_COLUMNS), 16)
        self.assertEqual(self.metadata["feature_columns"], FEATURE_COLUMNS)

    def test_03_artifacts_v3_present_and_versioned(self) -> None:
        self.assertTrue((ARTIFACTS_V3_DIR / "model_pipeline.joblib").exists())
        self.assertTrue((ARTIFACTS_V3_DIR / "model_metadata.json").exists())
        self.assertTrue((ARTIFACTS_V3_DIR / "feature_importance.json").exists())
        self.assertTrue((ARTIFACTS_V3_DIR / "roc_pr_curves_test.png").exists())
        self.assertEqual(self.metadata["model_version"], MODEL_VERSION)
        self.assertEqual(self.importance["model_version"], MODEL_VERSION)

        # Ensure v2 artifacts remain intact
        self.assertTrue((ARTIFACTS_V2_DIR / "model_pipeline.joblib").exists())
        v2_meta = json.loads((ARTIFACTS_V2_DIR / "model_metadata.json").read_text(encoding="utf-8"))
        self.assertEqual(v2_meta["model_version"], "2.0.0")

    def test_04_probability_bounds_and_reload_reproducibility(self) -> None:
        reloaded = joblib.load(ARTIFACTS_V3_DIR / "model_pipeline.joblib")
        X_sample = self.val_df[FEATURE_COLUMNS].head(50)
        p1 = self.pipeline.predict_proba(X_sample)[:, 1]
        p2 = reloaded.predict_proba(X_sample)[:, 1]
        self.assertTrue(np.all((p1 >= 0.0) & (p1 <= 1.0)))
        np.testing.assert_allclose(p1, p2, rtol=0, atol=1e-12)


if __name__ == "__main__":
    unittest.main()
