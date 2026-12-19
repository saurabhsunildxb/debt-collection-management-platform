# ml/api.py
"""
CollectA — FastAPI Early-Warning Repayment Risk Inference Service (v3.0.0).

Loads `ml/artifacts_v3/model_pipeline.joblib` and validates `model_metadata.json`
against the exact 16-feature audited v2 schema. Operating threshold is configurable
via `ML_PREDICTION_THRESHOLD` (default: 0.45 from metadata).
"""

from __future__ import annotations

import json
import math
import os
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import joblib
import pandas as pd
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

EXPECTED_MODEL_VERSION = "3.0.0"

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_ARTIFACTS_DIR = ROOT_DIR / "ml" / "artifacts_v3"

FEATURE_COLUMNS_V3 = [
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


def get_artifacts_dir() -> Path:
    return Path(os.getenv("ML_ARTIFACTS_DIR", str(DEFAULT_ARTIFACTS_DIR)))


def get_configured_threshold(default_threshold: float) -> float:
    raw = os.getenv("ML_PREDICTION_THRESHOLD")
    if raw is None or raw.strip() == "":
        return float(default_threshold)
    try:
        value = float(raw)
    except ValueError as exc:
        raise ValueError(f"Invalid ML_PREDICTION_THRESHOLD: {raw!r}") from exc
    if not math.isfinite(value) or value <= 0.0 or value >= 1.0:
        raise ValueError(f"ML_PREDICTION_THRESHOLD must be strictly between 0 and 1, got {value}.")
    return value


class EarlyWarningFeaturesV3(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    total_amount: float = Field(..., gt=0)
    installment_frequency: Literal["MONTHLY", "WEEKLY", "CUSTOM", "UNKNOWN"]
    installment_count: int = Field(..., ge=1)
    loan_age_days: int = Field(..., ge=0)
    installments_due_to_date: int = Field(..., ge=0)
    installments_paid_full_to_date: int = Field(..., ge=0)
    installments_partial_to_date: int = Field(..., ge=0)
    installments_overdue_at_obs: int = Field(..., ge=0)
    max_dpd_at_obs_days: float = Field(..., ge=0, lt=30)
    amount_due_to_date: float = Field(..., ge=0)
    amount_paid_to_date: float = Field(..., ge=0)
    outstanding_balance_at_obs: float = Field(..., gt=0)
    payment_completion_ratio: float = Field(..., ge=0, le=1)
    avg_payment_delay_days: float
    max_payment_delay_days: float
    repayment_count_to_date: int = Field(..., ge=0)

    @field_validator("*", mode="before")
    @classmethod
    def reject_non_finite_numbers(cls, value: Any) -> Any:
        if isinstance(value, float) and not math.isfinite(value):
            raise ValueError("Feature values must be finite numbers.")
        return value


# Export alias for callers importing EarlyWarningFeatures
EarlyWarningFeatures = EarlyWarningFeaturesV3


class PredictionResponse(BaseModel):
    predicted_class: int
    probability: float
    risk_classification: Literal["LOW", "MEDIUM", "HIGH"]
    threshold_used: float
    model_version: str


def validate_metadata_schema(metadata: dict[str, Any]) -> None:
    version = str(metadata.get("model_version", ""))
    if version != EXPECTED_MODEL_VERSION:
        raise ValueError(
            f"Incompatible model version: expected {EXPECTED_MODEL_VERSION}, got {version!r}."
        )
    meta_features = metadata.get("feature_columns")
    if meta_features != FEATURE_COLUMNS_V3:
        raise ValueError(
            "Model metadata feature_columns do not match the expected 16-feature v3 schema."
        )
    selected_threshold = metadata.get("selected_threshold")
    if selected_threshold is None or not isinstance(selected_threshold, (int, float)):
        raise ValueError("Model metadata missing valid numeric selected_threshold.")
    if not math.isfinite(float(selected_threshold)) or not (0.0 < float(selected_threshold) < 1.0):
        raise ValueError("Model metadata selected_threshold must be strictly between 0 and 1.")


@lru_cache(maxsize=4)
def load_artifacts(artifacts_dir: str) -> tuple[Any, dict[str, Any]]:
    base = Path(artifacts_dir)
    pipe_path = base / "model_pipeline.joblib"
    meta_path = base / "model_metadata.json"
    if not pipe_path.exists() or not meta_path.exists():
        raise FileNotFoundError(f"Model artifacts not found in {base}")
    metadata = json.loads(meta_path.read_text(encoding="utf-8"))
    validate_metadata_schema(metadata)
    pipeline = joblib.load(pipe_path)
    return pipeline, metadata


def classify_risk(probability: float, threshold: float) -> Literal["LOW", "MEDIUM", "HIGH"]:
    if probability >= max(0.70, threshold + 0.15):
        return "HIGH"
    if probability >= threshold:
        return "MEDIUM"
    return "LOW"


def predict_from_features(
    features: EarlyWarningFeaturesV3,
    artifacts_dir: str | None = None,
) -> PredictionResponse:
    resolved_dir = artifacts_dir or str(get_artifacts_dir())
    pipeline, metadata = load_artifacts(resolved_dir)
    default_threshold = float(metadata.get("selected_threshold", 0.45))
    threshold = get_configured_threshold(default_threshold)
    model_version = str(metadata["model_version"])

    payload_dict = features.model_dump()
    row_df = pd.DataFrame([payload_dict])[FEATURE_COLUMNS_V3]
    prob = float(pipeline.predict_proba(row_df)[0, 1])
    if not math.isfinite(prob):
        raise ValueError("Model produced a non-finite probability.")
    pred_class = int(prob >= threshold)

    return PredictionResponse(
        predicted_class=pred_class,
        probability=round(prob, 6),
        risk_classification=classify_risk(prob, threshold),
        threshold_used=threshold,
        model_version=model_version,
    )


def check_readiness(artifacts_dir: str | None = None) -> dict[str, Any]:
    resolved_dir = artifacts_dir or str(get_artifacts_dir())
    try:
        pipeline, metadata = load_artifacts(resolved_dir)
        threshold = get_configured_threshold(float(metadata.get("selected_threshold", 0.45)))
        if not hasattr(pipeline, "predict_proba"):
            raise ValueError("Loaded pipeline does not implement predict_proba.")
        return {
            "status": "ok",
            "ready": True,
            "model_version": str(metadata["model_version"]),
            "feature_count": len(FEATURE_COLUMNS_V3),
            "threshold": threshold,
        }
    except (FileNotFoundError, ValueError, json.JSONDecodeError, OSError) as exc:
        return {
            "status": "degraded",
            "ready": False,
            "error": str(exc),
        }


app = FastAPI(
    title="CollectA Early-Warning Repayment Risk API",
    version=EXPECTED_MODEL_VERSION,
)


@app.get("/health")
def health() -> JSONResponse:
    state = check_readiness()
    status_code = 200 if state["ready"] else 503
    return JSONResponse(status_code=status_code, content=state)


@app.get("/ready")
def ready() -> JSONResponse:
    state = check_readiness()
    status_code = 200 if state["ready"] else 503
    return JSONResponse(status_code=status_code, content=state)


@app.post("/predict", response_model=PredictionResponse)
def predict(features: EarlyWarningFeaturesV3) -> PredictionResponse:
    try:
        return predict_from_features(features)
    except (FileNotFoundError, ValueError, json.JSONDecodeError, OSError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
