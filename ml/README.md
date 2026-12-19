# CollectA — Early-Warning Repayment Risk Prediction (ML Pipeline)

## 1. Problem Statement

The CollectA early-warning ML pipeline predicts whether an open loan that has **not yet reached 30+ days past due (DPD)** at observation time $T_{\text{obs}}$ will experience **serious repayment deterioration within the next 90 days** (`future_deterioration_90d = 1`). This enables collection teams to intervene early on at-risk accounts before severe delinquency occurs.

> **Synthetic Data Disclaimer:** All models in this phase are trained and evaluated on synthetic borrower/loan histories generated for pipeline development. Reported metrics do **not** represent real-world predictive accuracy.

---

## 2. Target Definition (`future_deterioration_90d`)

Evaluated at $T_{\text{obs}} + 90\text{ days}$ using repayments with `paymentDate <= T_obs + 90 days`:
- **`1` (High Deterioration Risk)**:
  - At least 1 installment with `dueDate <= T_obs + 60 days` remains unpaid/underpaid at $T_{\text{obs}} + 90\text{ days}$ (reaches 30+ DPD), **OR**
  - At least 2 installments with `dueDate <= T_obs + 90 days` remain unpaid/underpaid at $T_{\text{obs}} + 90\text{ days}$.
- **`0` (Low Deterioration Risk)**: Otherwise.

Observations that already have 30+ DPD at $T_{\text{obs}}$, have no `ScheduleHistory` at $T_{\text{obs}}$, or lack a full 90-day future window are excluded.

---

## 3. Dataset Structure

Audited CSVs in `server/exports/audit_early_warning/` (borrower-grouped chronological 70/15/15 split with zero borrower overlap):

| Split | File | Rows | Borrowers | Positives (`1`) | Positive Rate |
|---|---|---:|---:|---:|---:|
| Train | `ml_early_warning_train.csv` | 4,143 | 439 | 1,233 | 29.76% |
| Validation | `ml_early_warning_val.csv` | 598 | 94 | 154 | 25.75% |
| Test | `ml_early_warning_test.csv` | 313 | 95 | 116 | 37.06% |
| **Total** | `ml_early_warning_all.csv` | **5,054** | **628** | **1,503** | **29.74%** |

- **Identifier columns (excluded from model inputs)**: `borrower_id`, `loan_id`, `observation_date`.
- **Target column**: `future_deterioration_90d`.
- **24 Model Features**:
  - **Borrower (5, nulled if mutated post-$T_{\text{obs}}$)**: `monthly_income`, `employment_status`, `employment_tenure_months`, `existing_monthly_obligations`, `debt_to_income_ratio`.
  - **Loan & Schedule (7, reconstructed at $T_{\text{obs}}$)**: `principal_amount`, `interest_rate`, `total_amount`, `installment_frequency`, `installment_count`, `loan_purpose`, `loan_age_days`.
  - **Repayment & Installment History (12, strictly $\le T_{\text{obs}}$)**: `installments_due_to_date`, `installments_paid_full_to_date`, `installments_partial_to_date`, `installments_overdue_at_obs`, `max_dpd_at_obs_days`, `amount_due_to_date`, `amount_paid_to_date`, `outstanding_balance_at_obs`, `payment_completion_ratio`, `avg_payment_delay_days`, `max_payment_delay_days`, `repayment_count_to_date`.

---

## 4. Preprocessing

Implemented in `ml/src/preprocessing.py` and fitted **exclusively on training data**:
- **Numeric features (21)**: `SimpleImputer(strategy="median", keep_empty_features=True)` followed by `StandardScaler()`. Using `keep_empty_features=True` ensures that columns nulled out for historical mutation safety (`monthly_income`, `employment_tenure_months`, `existing_monthly_obligations`, `debt_to_income_ratio`) are preserved cleanly rather than silently dropped.
- **Categorical features (3)**: `SimpleImputer(strategy="constant", fill_value="MISSING", keep_empty_features=True)` followed by `OneHotEncoder(handle_unknown="ignore", sparse_output=False)`.

---

## 5. Algorithms & Mathematical Foundations

### A. Logistic Regression
Models the probability $p_i = P(y_i = 1 \mid \mathbf{x}_i) = \sigma(\mathbf{w}^\top \mathbf{x}_i + b) = \frac{1}{1 + e^{-(\mathbf{w}^\top \mathbf{x}_i + b)}}$.
Trained by minimizing the L2-regularized, class-weighted binary cross-entropy (log-loss):

$$\mathcal{L}(\mathbf{w}, b) = -\frac{1}{N}\sum_{i=1}^{N} w_{y_i}\Big[y_i \log(p_i) + (1 - y_i)\log(1 - p_i)\Big] + \frac{1}{2C}\|\mathbf{w}\|_2^2$$

where $w_{y_i}$ balances positive/negative classes (`class_weight="balanced"`) and $C$ controls inverse regularization strength.

### B. Decision Tree
Recursively partitions the feature space by selecting splits $(j, t)$ that maximize Gini impurity reduction:

$$G(S) = 1 - \sum_{k \in \{0,1\}} p_k^2, \qquad \Delta G = G(S) - \frac{|S_L|}{|S|}G(S_L) - \frac{|S_R|}{|S|}G(S_R)$$

Regularized via `max_depth` and `min_samples_leaf` to control variance and overfitting.

### C. Random Forest
An ensemble of $B$ decision trees trained on bootstrap samples with random feature subsets per split, averaging predicted probabilities:

$$\hat{p}(\mathbf{x}) = \frac{1}{B}\sum_{b=1}^{B} \hat{p}_b(\mathbf{x})$$

### D. Evaluation Metrics
- **Precision**: $\frac{TP}{TP + FP}$ (share of flagged borrowers who actually deteriorate).
- **Recall**: $\frac{TP}{TP + FN}$ (share of deteriorating borrowers caught early).
- **F1-score**: $\frac{2 \cdot \text{Precision} \cdot \text{Recall}}{\text{Precision} + \text{Recall}}$.
- **ROC-AUC**: Area under the TPR vs. FPR curve across all thresholds.
- **PR-AUC**: Area under the Precision vs. Recall curve (informative under class imbalance).

---

## 6. Model Comparison & Results

### Validation Comparison (Threshold = 0.50, `n = 598`)

| Model | Accuracy | Precision | Recall | F1 | ROC-AUC | PR-AUC |
|---|---:|---:|---:|---:|---:|---:|
| Majority Baseline | 0.7425 | 0.0000 | 0.0000 | 0.0000 | 0.5000 | 0.2575 |
| **Logistic Regression** (`C=5.0`) | 0.7960 | 0.5870 | 0.7013 | 0.6391 | **0.8700** | **0.7458** |
| Decision Tree (`depth=6, min_leaf=25`) | 0.7609 | 0.5256 | 0.7338 | 0.6125 | 0.8392 | 0.7224 |
| Random Forest (`n=300, depth=12, min_leaf=5`) | 0.8027 | 0.5918 | 0.7532 | 0.6629 | 0.8535 | 0.7430 |

- **Decision Tree Overfitting Check**: Train ROC-AUC `0.9027` vs. Val ROC-AUC `0.8392`.
- **Selected Model**: **Logistic Regression** (`C=5.0`, `class_weight="balanced"`), achieving the highest validation PR-AUC (`0.7458`) and ROC-AUC (`0.8700`).
- **Selected Threshold**: **`0.60`** (chosen on validation: `Precision = 0.6624`, `Recall = 0.6753`, `F1 = 0.6688`, `Accuracy = 0.8278`, flagging `26.25%` of accounts). Lower thresholds increase recall at the cost of more false-positive outreach; `0.60` balances early-warning coverage with manageable agent workload.

### Final Untouched Test Evaluation (Single Pass, `n = 313`, `t = 0.60`)
- **Accuracy**: `0.8498` | **Precision**: `0.8876` | **Recall**: `0.6810` | **F1**: `0.7707`
- **ROC-AUC**: `0.9031` | **PR-AUC**: `0.8281`
- **Confusion Matrix**: `TN = 187`, `FP = 10`, `FN = 37`, `TP = 79`
- **Curves**: `ml/artifacts_v2/roc_pr_curves_test.png`

---

## 7. Feature Importance (Validation Set)

Top features by validation permutation importance (ROC-AUC drop, associative not causal):
1. `installments_paid_full_to_date` (`+0.10254`)
2. `interest_rate` (`+0.10000`)
3. `amount_paid_to_date` (`+0.03585`)
4. `installment_frequency` (`+0.03420`)
5. `max_dpd_at_obs_days` (`+0.01942`)

---

## 8. Limitations

1. Trained on synthetic data; metrics do not reflect real-world performance.
2. Small chronological test set (`313` rows across `95` borrowers) introduces variance in test estimates.
3. Mutable `Customer` attributes were nulled when `customer.updatedAt > T_obs` and `CollectionActivity` features were excluded pending append-only history tables.

---

## 9. Reproduce Training, Tests & API

```powershell
# 1. Train, evaluate, and save artifacts to ml/artifacts_v2/
python -m ml.src.train_and_evaluate

# 2. Run automated ML tests
python -m unittest discover -s ml/tests -v

# 3. Start FastAPI inference service (optional local testing)
uvicorn ml.api:app --host 127.0.0.1 --port 8000
```

### Example `POST /predict` Request
```json
{
  "monthly_income": null,
  "employment_status": null,
  "employment_tenure_months": null,
  "existing_monthly_obligations": null,
  "debt_to_income_ratio": null,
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
  "repayment_count_to_date": 2
}
```
