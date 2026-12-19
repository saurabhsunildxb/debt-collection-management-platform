# ml/src/data_validation.py
"""Dataset schema, integrity, and leakage validation utilities."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .config import (
    CATEGORICAL_FEATURES,
    EXPECTED_CSV_COLUMNS,
    FEATURE_COLUMNS,
    FORBIDDEN_LEAKAGE_COLUMNS,
    ID_COLS,
    NUMERIC_FEATURES,
    TARGET_COL,
)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def validate_dataframe(df: pd.DataFrame, split_name: str) -> dict[str, Any]:
    """Validate columns, dtypes, missing/infinite values, duplicates, and target values."""
    actual_cols = list(df.columns)
    expected_set = set(EXPECTED_CSV_COLUMNS)
    actual_set = set(actual_cols)

    unexpected = sorted(actual_set - expected_set)
    missing_cols = sorted(expected_set - actual_set)
    leakage_found = sorted(actual_set & FORBIDDEN_LEAKAGE_COLUMNS)

    if unexpected:
        raise ValueError(f"[{split_name}] Unexpected columns: {unexpected}")
    if missing_cols:
        raise ValueError(f"[{split_name}] Missing required columns: {missing_cols}")
    if leakage_found:
        raise ValueError(f"[{split_name}] Forbidden leakage/PII columns present: {leakage_found}")

    # Ensure feature list never contains IDs or target
    for col in ID_COLS + [TARGET_COL]:
        if col in FEATURE_COLUMNS:
            raise AssertionError(f"Leakage guard violated: {col} in FEATURE_COLUMNS")

    # Target validation
    target_series = df[TARGET_COL]
    if target_series.isna().any():
        raise ValueError(f"[{split_name}] Target column contains NaN values.")
    unique_targets = set(target_series.unique().tolist())
    if not unique_targets.issubset({0, 1}):
        raise ValueError(f"[{split_name}] Invalid target values: {unique_targets}")

    # Duplicate observation check
    dup_count = int(df.duplicated(subset=["loan_id", "observation_date"]).sum())
    if dup_count > 0:
        raise ValueError(f"[{split_name}] Found {dup_count} duplicate (loan_id, observation_date) rows.")

    # Coerce numeric features and check for infinite values
    inf_counts: dict[str, int] = {}
    for col in NUMERIC_FEATURES:
        numeric_vals = pd.to_numeric(df[col], errors="coerce")
        # If non-null values became NaN after coercion, dtype is invalid
        non_null_orig = df[col].notna().sum()
        non_null_num = numeric_vals.notna().sum()
        if non_null_num < non_null_orig:
            raise ValueError(f"[{split_name}] Non-numeric values found in numeric feature '{col}'.")
        inf_c = int(np.isinf(numeric_vals.dropna()).sum())
        if inf_c > 0:
            inf_counts[col] = inf_c

    if inf_counts:
        raise ValueError(f"[{split_name}] Infinite values found: {inf_counts}")

    missing_summary = {
        col: int(df[col].isna().sum())
        for col in FEATURE_COLUMNS
        if int(df[col].isna().sum()) > 0
    }

    dtype_summary = {col: str(df[col].dtype) for col in FEATURE_COLUMNS}

    return {
        "split": split_name,
        "rows": int(len(df)),
        "borrowers": int(df["borrower_id"].nunique()),
        "loans": int(df["loan_id"].nunique()),
        "positive_count": int(target_series.sum()),
        "negative_count": int((1 - target_series).sum()),
        "positive_rate": round(float(target_series.mean()), 4),
        "duplicate_observations": dup_count,
        "infinite_values": 0,
        "missing_value_counts": missing_summary,
        "categorical_columns_checked": list(CATEGORICAL_FEATURES),
        "feature_dtypes": dtype_summary,
    }


def validate_splits_isolation(
    train_df: pd.DataFrame,
    val_df: pd.DataFrame,
    test_df: pd.DataFrame,
) -> dict[str, int]:
    """Ensure zero borrower overlap across train, validation, and test splits."""
    train_b = set(train_df["borrower_id"])
    val_b = set(val_df["borrower_id"])
    test_b = set(test_df["borrower_id"])

    if not train_b.isdisjoint(val_b):
        raise ValueError("Borrower overlap detected between train and validation splits.")
    if not train_b.isdisjoint(test_b):
        raise ValueError("Borrower overlap detected between train and test splits.")
    if not val_b.isdisjoint(test_b):
        raise ValueError("Borrower overlap detected between validation and test splits.")

    return {
        "train_borrowers": len(train_b),
        "val_borrowers": len(val_b),
        "test_borrowers": len(test_b),
    }
