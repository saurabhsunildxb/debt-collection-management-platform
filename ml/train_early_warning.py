# ml/train_early_warning.py
"""
CollectA — Phase 4: Early-Warning Repayment Risk Prediction Model Training.

Trains and compares Logistic Regression, Random Forest, and HistGradientBoosting
on ml_early_warning_train.csv, selects the best model and classification threshold
on ml_early_warning_val.csv, and evaluates once on ml_early_warning_test.csv.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.dummy import DummyClassifier
from sklearn.ensemble import HistGradientBoostingClassifier, RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.inspection import permutation_importance
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    accuracy_score,
    average_precision_score,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler

RANDOM_SEED = 42
TARGET_COL = "future_deterioration_90d"
EXCLUDED_COLS = [
    "borrower_id",
    "loan_id",
    "observation_date",
    TARGET_COL,
]
CATEGORICAL_COLS = [
    "employment_status",
    "installment_frequency",
    "loan_purpose",
]

ROOT_DIR = Path(__file__).resolve().parent.parent
EXPORTS_DIR = ROOT_DIR / "server" / "exports"
ARTIFACTS_DIR = Path(__file__).resolve().parent / "artifacts"


def compute_metrics(y_true: np.ndarray, y_prob: np.ndarray, threshold: float = 0.5) -> dict:
    y_pred = (y_prob >= threshold).astype(int)
    cm = confusion_matrix(y_true, y_pred, labels=[0, 1])
    tn, fp, fn, tp = (int(x) for x in cm.ravel())
    return {
        "threshold": float(threshold),
        "accuracy": round(float(accuracy_score(y_true, y_pred)), 4),
        "precision": round(float(precision_score(y_true, y_pred, zero_division=0)), 4),
        "recall": round(float(recall_score(y_true, y_pred, zero_division=0)), 4),
        "f1": round(float(f1_score(y_true, y_pred, zero_division=0)), 4),
        "roc_auc": round(float(roc_auc_score(y_true, y_prob)), 4),
        "pr_auc": round(float(average_precision_score(y_true, y_prob)), 4),
        "confusion_matrix": {"tn": tn, "fp": fp, "fn": fn, "tp": tp},
        "flagged_rate": round(float(y_pred.mean()), 4),
    }


def build_preprocessor(numeric_cols: list[str], categorical_cols: list[str]) -> ColumnTransformer:
    numeric_transformer = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="median")),
            ("scaler", StandardScaler()),
        ]
    )
    categorical_transformer = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="most_frequent")),
            ("onehot", OneHotEncoder(handle_unknown="ignore", sparse_output=False)),
        ]
    )
    return ColumnTransformer(
        transformers=[
            ("num", numeric_transformer, numeric_cols),
            ("cat", categorical_transformer, categorical_cols),
        ],
        remainder="drop",
    )


def main() -> None:
    ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)

    train_df = pd.read_csv(EXPORTS_DIR / "ml_early_warning_train.csv")
    val_df = pd.read_csv(EXPORTS_DIR / "ml_early_warning_val.csv")
    test_df = pd.read_csv(EXPORTS_DIR / "ml_early_warning_test.csv")

    # Verify zero borrower overlap
    train_borrowers = set(train_df["borrower_id"])
    val_borrowers = set(val_df["borrower_id"])
    test_borrowers = set(test_df["borrower_id"])
    assert train_borrowers.isdisjoint(val_borrowers), "Borrower overlap: train/val"
    assert train_borrowers.isdisjoint(test_borrowers), "Borrower overlap: train/test"
    assert val_borrowers.isdisjoint(test_borrowers), "Borrower overlap: val/test"

    feature_cols = [c for c in train_df.columns if c not in EXCLUDED_COLS]
    numeric_cols = [c for c in feature_cols if c not in CATEGORICAL_COLS]

    X_train = train_df[feature_cols]
    y_train = train_df[TARGET_COL].to_numpy(dtype=int)

    X_val = val_df[feature_cols]
    y_val = val_df[TARGET_COL].to_numpy(dtype=int)

    X_test = test_df[feature_cols]
    y_test = test_df[TARGET_COL].to_numpy(dtype=int)

    print(f"Features ({len(feature_cols)}): {len(numeric_cols)} numeric, {len(CATEGORICAL_COLS)} categorical")
    print(f"Splits: train={len(train_df)}, val={len(val_df)}, test={len(test_df)}")

    # ── Majority-class baseline ───────────────────────────────────────────────
    dummy = DummyClassifier(strategy="most_frequent")
    dummy.fit(X_train, y_train)
    dummy_val_prob = dummy.predict_proba(X_val)[:, 1]
    baseline_metrics = compute_metrics(y_val, dummy_val_prob, threshold=0.5)

    # ── Candidate models ──────────────────────────────────────────────────────
    candidates = {
        "logistic_regression": LogisticRegression(
            max_iter=2000,
            class_weight="balanced",
            random_state=RANDOM_SEED,
        ),
        "random_forest": RandomForestClassifier(
            n_estimators=300,
            max_depth=12,
            min_samples_leaf=5,
            class_weight="balanced",
            random_state=RANDOM_SEED,
            n_jobs=-1,
        ),
        "hist_gradient_boosting": HistGradientBoostingClassifier(
            max_iter=250,
            learning_rate=0.05,
            max_leaf_nodes=31,
            min_samples_leaf=20,
            class_weight="balanced",
            random_state=RANDOM_SEED,
        ),
    }

    pipelines: dict[str, Pipeline] = {}
    val_results: dict[str, dict] = {"majority_baseline": baseline_metrics}

    for name, clf in candidates.items():
        pipe = Pipeline(
            steps=[
                ("preprocessor", build_preprocessor(numeric_cols, CATEGORICAL_COLS)),
                ("classifier", clf),
            ]
        )
        pipe.fit(X_train, y_train)
        val_prob = pipe.predict_proba(X_val)[:, 1]
        pipelines[name] = pipe
        val_results[name] = compute_metrics(y_val, val_prob, threshold=0.5)

    print("\n=== VALIDATION COMPARISON (Threshold = 0.50) ===")
    for name, m in val_results.items():
        print(
            f"{name:24s} | Acc={m['accuracy']:.4f} | Prec={m['precision']:.4f} | "
            f"Rec={m['recall']:.4f} | F1={m['f1']:.4f} | ROC-AUC={m['roc_auc']:.4f} | "
            f"PR-AUC={m['pr_auc']:.4f} | CM={m['confusion_matrix']}"
        )

    # Select best model on validation PR-AUC + ROC-AUC
    best_model_name = max(
        candidates.keys(),
        key=lambda k: (val_results[k]["pr_auc"], val_results[k]["roc_auc"], val_results[k]["f1"]),
    )
    best_pipe = pipelines[best_model_name]
    best_val_prob = best_pipe.predict_proba(X_val)[:, 1]

    # ── Threshold sweep on VALIDATION set only ────────────────────────────────
    thresholds = [0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65]
    threshold_sweep = [compute_metrics(y_val, best_val_prob, t) for t in thresholds]

    print(f"\n=== THRESHOLD SWEEP ON VALIDATION ({best_model_name}) ===")
    for m in threshold_sweep:
        print(
            f"t={m['threshold']:.2f} | Prec={m['precision']:.4f} | Rec={m['recall']:.4f} | "
            f"F1={m['f1']:.4f} | Acc={m['accuracy']:.4f} | Flagged={m['flagged_rate']:.4f}"
        )

    # Choose threshold maximizing F1 on validation while keeping recall >= 0.70 if possible
    eligible_thresholds = [m for m in threshold_sweep if m["recall"] >= 0.70]
    if eligible_thresholds:
        selected_val_at_threshold = max(eligible_thresholds, key=lambda m: (m["f1"], m["precision"]))
    else:
        selected_val_at_threshold = max(threshold_sweep, key=lambda m: m["f1"])
    selected_threshold = selected_val_at_threshold["threshold"]

    print(f"\nSelected model: {best_model_name} | Selected threshold: {selected_threshold:.2f}")

    # ── Single-pass evaluation on untouched TEST set ──────────────────────────
    test_prob = best_pipe.predict_proba(X_test)[:, 1]
    test_metrics = compute_metrics(y_test, test_prob, threshold=selected_threshold)
    print("\n=== FINAL TEST EVALUATION (SINGLE PASS) ===")
    print(json.dumps(test_metrics, indent=2))

    # ── Interpretability: Permutation importance on validation set ────────────
    perm = permutation_importance(
        best_pipe,
        X_val,
        y_val,
        n_repeats=10,
        random_state=RANDOM_SEED,
        scoring="roc_auc",
        n_jobs=-1,
    )
    importance_rows = sorted(
        [
            {
                "feature": feat,
                "importance_mean": round(float(mean_val), 5),
                "importance_std": round(float(std_val), 5),
            }
            for feat, mean_val, std_val in zip(feature_cols, perm.importances_mean, perm.importances_std)
        ],
        key=lambda x: x["importance_mean"],
        reverse=True,
    )

    print("\n=== TOP 12 FEATURES (Validation Permutation Importance, ROC-AUC) ===")
    for row in importance_rows[:12]:
        print(f"{row['feature']:32s} | {row['importance_mean']:+.5f} (+/- {row['importance_std']:.5f})")

    # Also capture Logistic Regression standardized coefficients for linear interpretability
    lr_pipe = pipelines["logistic_regression"]
    lr_feature_names = lr_pipe.named_steps["preprocessor"].get_feature_names_out().tolist()
    lr_coefs = lr_pipe.named_steps["classifier"].coef_[0].tolist()
    top_lr_coefs = sorted(
        [{"feature": f, "coef": round(float(c), 4)} for f, c in zip(lr_feature_names, lr_coefs)],
        key=lambda x: abs(x["coef"]),
        reverse=True,
    )[:12]

    # ── Save artifacts ────────────────────────────────────────────────────────
    model_path = ARTIFACTS_DIR / "early_warning_model.joblib"
    joblib.dump(best_pipe, model_path)

    metadata = {
        "model_name": best_model_name,
        "target": TARGET_COL,
        "random_seed": RANDOM_SEED,
        "selected_threshold": selected_threshold,
        "trained_at_utc": datetime.now(timezone.utc).isoformat(),
        "dataset_splits": {
            "train_rows": int(len(train_df)),
            "train_borrowers": int(len(train_borrowers)),
            "train_positive_rate": round(float(y_train.mean()), 4),
            "val_rows": int(len(val_df)),
            "val_borrowers": int(len(val_borrowers)),
            "val_positive_rate": round(float(y_val.mean()), 4),
            "test_rows": int(len(test_df)),
            "test_borrowers": int(len(test_borrowers)),
            "test_positive_rate": round(float(y_test.mean()), 4),
        },
        "feature_columns": feature_cols,
        "numeric_columns": numeric_cols,
        "categorical_columns": CATEGORICAL_COLS,
        "excluded_columns": EXCLUDED_COLS,
        "validation_comparison": val_results,
        "validation_threshold_sweep": threshold_sweep,
        "validation_selected_metrics": selected_val_at_threshold,
        "test_metrics": test_metrics,
        "permutation_importance_val": importance_rows,
        "logistic_regression_top_coefs": top_lr_coefs,
        "limitations": [
            "Trained on synthetic data; performance does not represent real-world predictive accuracy.",
            "Small chronological test split (313 rows across 95 borrowers) introduces variance in test estimates.",
        ],
    }

    meta_path = ARTIFACTS_DIR / "model_metadata.json"
    meta_path.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    print(f"\nSaved model to {model_path}")
    print(f"Saved metadata to {meta_path}")


if __name__ == "__main__":
    main()
