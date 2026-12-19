# ml/src/train_v3.py
"""
CollectA — Phase 4 Final ML Model Retraining (v3.0.0).

Uses the audited v2 early-warning dataset at `server/exports/audit_early_warning_v2/`
(16 clean point-in-time features) and writes all artifacts to `ml/artifacts_v3/`.
Does NOT modify `ml/artifacts_v2/`, existing datasets, exporters, API, or frontend.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import joblib
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.dummy import DummyClassifier
from sklearn.ensemble import RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.inspection import permutation_importance
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    accuracy_score,
    average_precision_score,
    confusion_matrix,
    f1_score,
    precision_recall_curve,
    precision_score,
    recall_score,
    roc_auc_score,
    roc_curve,
)
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler
from sklearn.tree import DecisionTreeClassifier

RANDOM_SEED = 42
MODEL_VERSION = "3.0.0"

ROOT_DIR = Path(__file__).resolve().parent.parent.parent
V2_EXPORTS_DIR = ROOT_DIR / "server" / "exports" / "audit_early_warning_v2"
ARTIFACTS_V3_DIR = ROOT_DIR / "ml" / "artifacts_v3"
ARTIFACTS_V2_DIR = ROOT_DIR / "ml" / "artifacts_v2"

ALL_CSV = V2_EXPORTS_DIR / "ml_early_warning_all.csv"
TRAIN_CSV = V2_EXPORTS_DIR / "ml_early_warning_train.csv"
VAL_CSV = V2_EXPORTS_DIR / "ml_early_warning_val.csv"
TEST_CSV = V2_EXPORTS_DIR / "ml_early_warning_test.csv"

ID_COLS = ["borrower_id", "loan_id", "observation_date"]
TARGET_COL = "future_deterioration_90d"

NUMERIC_FEATURES = [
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

CATEGORICAL_FEATURES = ["installment_frequency"]

FEATURE_COLUMNS = [
    "total_amount",
    "installment_frequency",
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

EXPECTED_COLUMNS = ID_COLS + FEATURE_COLUMNS + [TARGET_COL]
ALLOWED_FREQUENCIES = {"MONTHLY", "WEEKLY", "CUSTOM", "UNKNOWN"}

FORBIDDEN_COLUMNS = {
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
    "principal_amount",
    "interest_rate",
    "loan_purpose",
    "monthly_income",
    "employment_status",
    "employment_tenure_months",
    "existing_monthly_obligations",
    "debt_to_income_ratio",
    "activities_count_to_date",
    "calls_count_to_date",
    "visits_count_to_date",
    "no_answer_count_to_date",
    "refused_count_to_date",
    "promise_to_pay_count_to_date",
    "partial_payment_count_to_date",
}


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def validate_v2_dataframe(df: pd.DataFrame, split_name: str) -> dict[str, Any]:
    cols = list(df.columns)
    if len(cols) != len(set(cols)):
        raise ValueError(f"[{split_name}] Duplicate column names detected: {cols}")

    unexpected = sorted(set(cols) - set(EXPECTED_COLUMNS))
    missing = sorted(set(EXPECTED_COLUMNS) - set(cols))
    forbidden_present = sorted(set(cols) & FORBIDDEN_COLUMNS)

    if unexpected:
        raise ValueError(f"[{split_name}] Unexpected columns: {unexpected}")
    if missing:
        raise ValueError(f"[{split_name}] Missing required columns: {missing}")
    if forbidden_present:
        raise ValueError(f"[{split_name}] Forbidden/excluded columns present: {forbidden_present}")

    if df[ID_COLS].isna().any().any():
        raise ValueError(f"[{split_name}] Missing identifier values detected.")

    parsed_dates = pd.to_datetime(df["observation_date"], format="%Y-%m-%d", errors="coerce")
    if parsed_dates.isna().any():
        raise ValueError(f"[{split_name}] Invalid observation_date values detected.")

    if df[TARGET_COL].isna().any():
        raise ValueError(f"[{split_name}] Missing target values detected.")
    unique_targets = set(df[TARGET_COL].unique().tolist())
    if not unique_targets.issubset({0, 1}):
        raise ValueError(f"[{split_name}] Invalid target values: {unique_targets}")

    dup_count = int(df.duplicated(subset=["loan_id", "observation_date"]).sum())
    if dup_count > 0:
        raise ValueError(f"[{split_name}] Duplicate (loan_id, observation_date) rows: {dup_count}")

    for col in NUMERIC_FEATURES:
        numeric = pd.to_numeric(df[col], errors="coerce")
        if numeric.notna().sum() < df[col].notna().sum():
            raise ValueError(f"[{split_name}] Non-numeric values in '{col}'.")
        if np.isinf(numeric.dropna()).any():
            raise ValueError(f"[{split_name}] Infinite values in '{col}'.")

    freq_vals = set(df["installment_frequency"].dropna().astype(str).unique().tolist())
    if not freq_vals.issubset(ALLOWED_FREQUENCIES):
        raise ValueError(f"[{split_name}] Unexpected installment_frequency values: {freq_vals}")

    missing_counts = {c: int(df[c].isna().sum()) for c in FEATURE_COLUMNS if int(df[c].isna().sum()) > 0}
    target = df[TARGET_COL]

    return {
        "split": split_name,
        "rows": int(len(df)),
        "borrowers": int(df["borrower_id"].nunique()),
        "loans": int(df["loan_id"].nunique()),
        "positive_count": int(target.sum()),
        "negative_count": int((1 - target).sum()),
        "positive_rate": round(float(target.mean()), 4),
        "date_min": str(df["observation_date"].min()),
        "date_max": str(df["observation_date"].max()),
        "duplicate_observations": dup_count,
        "missing_value_counts": missing_counts,
        "feature_dtypes": {c: str(df[c].dtype) for c in FEATURE_COLUMNS},
    }


def validate_borrower_isolation(
    train_df: pd.DataFrame, val_df: pd.DataFrame, test_df: pd.DataFrame, all_df: pd.DataFrame
) -> dict[str, int]:
    train_b = set(train_df["borrower_id"])
    val_b = set(val_df["borrower_id"])
    test_b = set(test_df["borrower_id"])

    if not train_b.isdisjoint(val_b):
        raise ValueError("Borrower overlap between train and validation.")
    if not train_b.isdisjoint(test_b):
        raise ValueError("Borrower overlap between train and test.")
    if not val_b.isdisjoint(test_b):
        raise ValueError("Borrower overlap between validation and test.")
    if len(train_df) + len(val_df) + len(test_df) != len(all_df):
        raise ValueError("Split row counts do not sum to ml_early_warning_all.csv.")

    return {
        "total_borrowers": len(train_b | val_b | test_b),
        "train_borrowers": len(train_b),
        "val_borrowers": len(val_b),
        "test_borrowers": len(test_b),
    }


def build_preprocessor() -> ColumnTransformer:
    numeric_pipeline = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="median")),
            ("scaler", StandardScaler()),
        ]
    )
    categorical_pipeline = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="most_frequent")),
            ("onehot", OneHotEncoder(handle_unknown="ignore", sparse_output=False)),
        ]
    )
    return ColumnTransformer(
        transformers=[
            ("num", numeric_pipeline, NUMERIC_FEATURES),
            ("cat", categorical_pipeline, CATEGORICAL_FEATURES),
        ],
        remainder="drop",
    )


def compute_metrics(y_true: np.ndarray, y_prob: np.ndarray, threshold: float = 0.5) -> dict[str, Any]:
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


def make_pipeline(classifier: Any) -> Pipeline:
    return Pipeline(steps=[("preprocessor", build_preprocessor()), ("classifier", classifier)])


def tune_logistic_regression(
    X_train: pd.DataFrame, y_train: np.ndarray, X_val: pd.DataFrame, y_val: np.ndarray
) -> tuple[Pipeline, dict[str, Any]]:
    best_pipe = None
    best_metrics = None
    best_params = None

    for c_val in [0.05, 0.1, 1.0, 5.0]:
        pipe = make_pipeline(
            LogisticRegression(
                C=c_val,
                max_iter=2000,
                class_weight="balanced",
                random_state=RANDOM_SEED,
            )
        )
        pipe.fit(X_train, y_train)
        metrics = compute_metrics(y_val, pipe.predict_proba(X_val)[:, 1], threshold=0.5)
        if best_metrics is None or (metrics["pr_auc"], metrics["roc_auc"]) > (
            best_metrics["pr_auc"],
            best_metrics["roc_auc"],
        ):
            best_pipe = pipe
            best_metrics = metrics
            best_params = {"C": c_val, "class_weight": "balanced", "penalty": "l2"}

    return best_pipe, {"params": best_params, "val_metrics": best_metrics}


def tune_decision_tree(
    X_train: pd.DataFrame, y_train: np.ndarray, X_val: pd.DataFrame, y_val: np.ndarray
) -> tuple[Pipeline, dict[str, Any]]:
    best_pipe = None
    best_metrics = None
    best_train_metrics = None
    best_params = None

    for max_depth in [4, 6, 8, 12]:
        for min_leaf in [10, 25, 50]:
            pipe = make_pipeline(
                DecisionTreeClassifier(
                    max_depth=max_depth,
                    min_samples_leaf=min_leaf,
                    class_weight="balanced",
                    random_state=RANDOM_SEED,
                )
            )
            pipe.fit(X_train, y_train)
            metrics = compute_metrics(y_val, pipe.predict_proba(X_val)[:, 1], threshold=0.5)
            train_metrics = compute_metrics(y_train, pipe.predict_proba(X_train)[:, 1], threshold=0.5)
            if best_metrics is None or (metrics["pr_auc"], metrics["roc_auc"]) > (
                best_metrics["pr_auc"],
                best_metrics["roc_auc"],
            ):
                best_pipe = pipe
                best_metrics = metrics
                best_train_metrics = train_metrics
                best_params = {
                    "max_depth": max_depth,
                    "min_samples_leaf": min_leaf,
                    "class_weight": "balanced",
                }

    return best_pipe, {
        "params": best_params,
        "val_metrics": best_metrics,
        "train_metrics_overfit_check": best_train_metrics,
    }


def tune_random_forest(
    X_train: pd.DataFrame, y_train: np.ndarray, X_val: pd.DataFrame, y_val: np.ndarray
) -> tuple[Pipeline, dict[str, Any]]:
    best_pipe = None
    best_metrics = None
    best_params = None

    for n_est in [200, 300]:
        for max_depth in [8, 12, 16]:
            for min_leaf in [5, 15]:
                pipe = make_pipeline(
                    RandomForestClassifier(
                        n_estimators=n_est,
                        max_depth=max_depth,
                        min_samples_leaf=min_leaf,
                        class_weight="balanced",
                        random_state=RANDOM_SEED,
                        n_jobs=1,
                    )
                )
                pipe.fit(X_train, y_train)
                metrics = compute_metrics(y_val, pipe.predict_proba(X_val)[:, 1], threshold=0.5)
                if best_metrics is None or (metrics["pr_auc"], metrics["roc_auc"]) > (
                    best_metrics["pr_auc"],
                    best_metrics["roc_auc"],
                ):
                    best_pipe = pipe
                    best_metrics = metrics
                    best_params = {
                        "n_estimators": n_est,
                        "max_depth": max_depth,
                        "min_samples_leaf": min_leaf,
                        "class_weight": "balanced",
                    }

    return best_pipe, {"params": best_params, "val_metrics": best_metrics}


def save_test_curves(y_test: np.ndarray, y_prob: np.ndarray, out_path: Path) -> None:
    fpr, tpr, _ = roc_curve(y_test, y_prob)
    prec, rec, _ = precision_recall_curve(y_test, y_prob)
    roc_auc = roc_auc_score(y_test, y_prob)
    pr_auc = average_precision_score(y_test, y_prob)

    fig, axes = plt.subplots(1, 2, figsize=(11, 4.5))

    axes[0].plot(fpr, tpr, label=f"ROC-AUC = {roc_auc:.4f}", color="#0d1e26", linewidth=2)
    axes[0].plot([0, 1], [0, 1], linestyle="--", color="#94a3b8", label="Random")
    axes[0].set_title("v3 Test Set ROC Curve")
    axes[0].set_xlabel("False Positive Rate")
    axes[0].set_ylabel("True Positive Rate (Recall)")
    axes[0].legend(loc="lower right")
    axes[0].grid(alpha=0.25)

    axes[1].plot(rec, prec, label=f"PR-AUC = {pr_auc:.4f}", color="#1a9e7f", linewidth=2)
    axes[1].axhline(y=float(y_test.mean()), linestyle="--", color="#94a3b8", label="Baseline")
    axes[1].set_title("v3 Test Set Precision-Recall Curve")
    axes[1].set_xlabel("Recall")
    axes[1].set_ylabel("Precision")
    axes[1].legend(loc="upper right")
    axes[1].grid(alpha=0.25)

    plt.tight_layout()
    plt.savefig(out_path, dpi=150)
    plt.close(fig)


def run_training_v3(artifacts_dir: Path = ARTIFACTS_V3_DIR) -> dict[str, Any]:
    artifacts_dir.mkdir(parents=True, exist_ok=True)

    all_df = pd.read_csv(ALL_CSV)
    train_df = pd.read_csv(TRAIN_CSV)
    val_df = pd.read_csv(VAL_CSV)
    test_df = pd.read_csv(TEST_CSV)

    val_reports = {
        "all": validate_v2_dataframe(all_df, "all"),
        "train": validate_v2_dataframe(train_df, "train"),
        "val": validate_v2_dataframe(val_df, "val"),
        "test": validate_v2_dataframe(test_df, "test"),
    }
    split_isolation = validate_borrower_isolation(train_df, val_df, test_df, all_df)

    dataset_fingerprint = {
        "all_sha256": sha256_file(ALL_CSV),
        "train_sha256": sha256_file(TRAIN_CSV),
        "val_sha256": sha256_file(VAL_CSV),
        "test_sha256": sha256_file(TEST_CSV),
    }

    X_train = train_df[FEATURE_COLUMNS]
    y_train = train_df[TARGET_COL].to_numpy(dtype=int)

    X_val = val_df[FEATURE_COLUMNS]
    y_val = val_df[TARGET_COL].to_numpy(dtype=int)

    X_test = test_df[FEATURE_COLUMNS]
    y_test = test_df[TARGET_COL].to_numpy(dtype=int)

    # 1. Baseline
    dummy = DummyClassifier(strategy="most_frequent")
    dummy.fit(X_train, y_train)
    baseline_val = compute_metrics(y_val, dummy.predict_proba(X_val)[:, 1], threshold=0.5)

    # 2. Candidate models tuned strictly on validation set
    lr_pipe, lr_info = tune_logistic_regression(X_train, y_train, X_val, y_val)
    dt_pipe, dt_info = tune_decision_tree(X_train, y_train, X_val, y_val)
    rf_pipe, rf_info = tune_random_forest(X_train, y_train, X_val, y_val)

    candidates = {
        "logistic_regression": (lr_pipe, lr_info),
        "decision_tree": (dt_pipe, dt_info),
        "random_forest": (rf_pipe, rf_info),
    }

    val_comparison = {
        "majority_baseline": baseline_val,
        "logistic_regression": lr_info["val_metrics"],
        "decision_tree": dt_info["val_metrics"],
        "random_forest": rf_info["val_metrics"],
    }

    print("\n=== v3 VALIDATION MODEL COMPARISON (Threshold = 0.50) ===")
    for name, m in val_comparison.items():
        print(
            f"{name:22s} | Acc={m['accuracy']:.4f} | Prec={m['precision']:.4f} | "
            f"Rec={m['recall']:.4f} | F1={m['f1']:.4f} | ROC-AUC={m['roc_auc']:.4f} | "
            f"PR-AUC={m['pr_auc']:.4f} | Flagged={m['flagged_rate']:.4f} | CM={m['confusion_matrix']}"
        )

    print(
        "\nDecision Tree overfitting check:",
        f"Train ROC-AUC={dt_info['train_metrics_overfit_check']['roc_auc']:.4f}",
        f"vs Val ROC-AUC={dt_info['val_metrics']['roc_auc']:.4f}",
    )

    # 3. Model selection on validation PR-AUC, then ROC-AUC, then F1
    selected_name = max(
        candidates.keys(),
        key=lambda k: (
            val_comparison[k]["pr_auc"],
            val_comparison[k]["roc_auc"],
            val_comparison[k]["f1"],
        ),
    )
    selected_pipe, selected_info = candidates[selected_name]

    # 4. Threshold sweep on validation set only
    val_prob = selected_pipe.predict_proba(X_val)[:, 1]
    thresholds = [0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65]
    threshold_sweep = [compute_metrics(y_val, val_prob, t) for t in thresholds]

    print(f"\n=== v3 VALIDATION THRESHOLD SWEEP ({selected_name}) ===")
    for m in threshold_sweep:
        print(
            f"t={m['threshold']:.2f} | Prec={m['precision']:.4f} | Rec={m['recall']:.4f} | "
            f"F1={m['f1']:.4f} | Acc={m['accuracy']:.4f} | Flagged={m['flagged_rate']:.4f}"
        )

    eligible_t = [m for m in threshold_sweep if m["recall"] >= 0.65]
    if eligible_t:
        selected_val_metrics = max(eligible_t, key=lambda m: (m["f1"], m["precision"]))
    else:
        selected_val_metrics = max(threshold_sweep, key=lambda m: m["f1"])
    selected_threshold = selected_val_metrics["threshold"]

    print(f"\nSelected v3 Model: {selected_name} | Params: {selected_info['params']} | Threshold: {selected_threshold:.2f}")

    # 5. Interpretability on validation set
    perm = permutation_importance(
        selected_pipe,
        X_val,
        y_val,
        n_repeats=10,
        random_state=RANDOM_SEED,
        scoring="roc_auc",
        n_jobs=1,
    )
    perm_importance = sorted(
        [
            {
                "feature": feat,
                "importance_mean": round(float(m), 5),
                "importance_std": round(float(s), 5),
            }
            for feat, m, s in zip(FEATURE_COLUMNS, perm.importances_mean, perm.importances_std)
        ],
        key=lambda x: x["importance_mean"],
        reverse=True,
    )

    lr_feat_names = lr_pipe.named_steps["preprocessor"].get_feature_names_out().tolist()
    lr_coefs = lr_pipe.named_steps["classifier"].coef_[0].tolist()
    lr_coef_report = sorted(
        [{"feature": f, "coefficient": round(float(c), 4)} for f, c in zip(lr_feat_names, lr_coefs)],
        key=lambda x: abs(x["coefficient"]),
        reverse=True,
    )

    native_importance = None
    clf_step = selected_pipe.named_steps["classifier"]
    if hasattr(clf_step, "feature_importances_"):
        enc_names = selected_pipe.named_steps["preprocessor"].get_feature_names_out().tolist()
        native_importance = sorted(
            [
                {"feature": f, "importance": round(float(v), 5)}
                for f, v in zip(enc_names, clf_step.feature_importances_)
            ],
            key=lambda x: x["importance"],
            reverse=True,
        )

    # 6. Single-pass evaluation on untouched TEST set
    test_prob = selected_pipe.predict_proba(X_test)[:, 1]
    test_metrics = compute_metrics(y_test, test_prob, threshold=selected_threshold)
    curves_path = artifacts_dir / "roc_pr_curves_test.png"
    save_test_curves(y_test, test_prob, curves_path)

    print("\n=== v3 FINAL TEST EVALUATION (SINGLE PASS) ===")
    print(json.dumps(test_metrics, indent=2))

    # 7. Compare against saved v2 model metadata (if present)
    v2_comparison = None
    v2_meta_path = ARTIFACTS_V2_DIR / "model_metadata.json"
    if v2_meta_path.exists():
        v2_meta = json.loads(v2_meta_path.read_text(encoding="utf-8"))
        v2_comparison = {
            "v2_model": v2_meta.get("selected_model"),
            "v2_feature_count": len(v2_meta.get("feature_columns", [])),
            "v2_threshold": v2_meta.get("selected_threshold"),
            "v2_val_metrics": v2_meta.get("validation_selected_metrics"),
            "v2_test_metrics": v2_meta.get("test_metrics"),
            "comparability_note": (
                "Direct row-level scoring of the saved v2 pipeline on the 16-column v2 CSV is "
                "not valid because v2 expects 8 excluded columns (mutable loan fields: "
                "principal_amount, interest_rate, loan_purpose; and 5 permanently-empty customer "
                "fields). Both models share the exact same 313 test rows and borrower split."
            ),
        }

    # 8. Persist v3 artifacts
    pipeline_path = artifacts_dir / "model_pipeline.joblib"
    joblib.dump(selected_pipe, pipeline_path)

    importance_report = {
        "model_version": MODEL_VERSION,
        "selected_model": selected_name,
        "permutation_importance_val_roc_auc": perm_importance,
        "logistic_regression_coefficients": lr_coef_report,
        "selected_model_native_importance": native_importance,
        "note": "Feature importance measures association in synthetic data, not causality.",
    }
    (artifacts_dir / "feature_importance.json").write_text(
        json.dumps(importance_report, indent=2), encoding="utf-8"
    )

    metadata = {
        "model_version": MODEL_VERSION,
        "dataset_directory": str(V2_EXPORTS_DIR),
        "selected_model": selected_name,
        "selected_params": selected_info["params"],
        "selected_threshold": selected_threshold,
        "target_column": TARGET_COL,
        "identifier_columns": ID_COLS,
        "feature_columns": FEATURE_COLUMNS,
        "numeric_features": NUMERIC_FEATURES,
        "categorical_features": CATEGORICAL_FEATURES,
        "random_seed": RANDOM_SEED,
        "trained_at_utc": datetime.now(timezone.utc).isoformat(),
        "dataset_fingerprint": dataset_fingerprint,
        "split_isolation": split_isolation,
        "data_validation": val_reports,
        "candidate_tuning": {
            "logistic_regression": lr_info,
            "decision_tree": dt_info,
            "random_forest": rf_info,
        },
        "validation_comparison": val_comparison,
        "validation_threshold_sweep": threshold_sweep,
        "validation_selected_metrics": selected_val_metrics,
        "test_metrics": test_metrics,
        "v2_comparison": v2_comparison,
        "artifacts": {
            "pipeline": str(pipeline_path),
            "curves_plot": str(curves_path),
        },
    }
    (artifacts_dir / "model_metadata.json").write_text(
        json.dumps(metadata, indent=2), encoding="utf-8"
    )

    return metadata


if __name__ == "__main__":
    run_training_v3()
