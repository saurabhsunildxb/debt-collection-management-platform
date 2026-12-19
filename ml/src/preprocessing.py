# ml/src/preprocessing.py
"""Scikit-learn preprocessing pipeline fitted exclusively on training data."""

from __future__ import annotations

from sklearn.compose import ColumnTransformer
from sklearn.impute import SimpleImputer
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler

from .config import CATEGORICAL_FEATURES, NUMERIC_FEATURES


def build_preprocessor() -> ColumnTransformer:
    """
    Build preprocessing ColumnTransformer for the 24 audited features.

    - Numeric (21): median imputation with `keep_empty_features=True` (so columns that are
      100% NaN due to historical mutation nulling are preserved as 0-filled rather than
      silently dropped) followed by StandardScaler.
    - Categorical (3): constant `'MISSING'` imputation followed by OneHotEncoder with
      `handle_unknown='ignore'`.
    """
    numeric_pipeline = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="median", keep_empty_features=True)),
            ("scaler", StandardScaler()),
        ]
    )

    categorical_pipeline = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="constant", fill_value="MISSING", keep_empty_features=True)),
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
