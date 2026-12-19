// server/src/utils/prismaErrors.js

function handlePrismaError(err, res) {
  if (err.code === 'P2002') {
    const field = Array.isArray(err.meta?.target) ? err.meta.target.join(', ') : 'field';
    return res.status(409).json({ message: `A record with this ${field} already exists.` });
  }

  if (err.code === 'P2003') {
    return res.status(400).json({ message: 'Invalid related record.' });
  }

  if (err.code === 'P2025') {
    return res.status(404).json({ message: 'Record not found.' });
  }

  return null;
}

function toNumber(value) {
  if (value === null || value === undefined) return value;
  return Number(value);
}

function serializeCustomer(customer) {
  if (!customer) return customer;
  const { isSynthetic, syntheticKey, syntheticRiskProfile, ...rest } = customer;
  return {
    ...rest,
    monthlyIncome: toNumber(rest.monthlyIncome),
    existingMonthlyObligations: toNumber(rest.existingMonthlyObligations),
    loans: rest.loans ? rest.loans.map(serializeLoan) : rest.loans,
  };
}

function serializeLoan(loan) {
  if (!loan) return loan;
  const { isSynthetic, syntheticKey, ...rest } = loan;
  return {
    ...rest,
    principalAmount: toNumber(rest.principalAmount),
    interestRate: toNumber(rest.interestRate),
    totalAmount: toNumber(rest.totalAmount),
    amountPaid: toNumber(rest.amountPaid),
    outstandingBalance: toNumber(rest.outstandingBalance),
    repayments: rest.repayments ? rest.repayments.map(serializeRepayment) : rest.repayments,
    installments: rest.installments ? rest.installments.map(serializeInstallment) : rest.installments,
  };
}

function serializeRepayment(repayment) {
  if (!repayment) return repayment;
  const { isSynthetic, syntheticKey, ...rest } = repayment;
  return {
    ...rest,
    amount: toNumber(rest.amount),
    loan: rest.loan ? serializeLoan({ ...rest.loan, repayments: undefined, installments: undefined }) : rest.loan,
    allocations: rest.allocations ? rest.allocations.map(serializeRepaymentAllocation) : rest.allocations,
  };
}

function serializeInstallment(installment) {
  if (!installment) return installment;
  const dueAmount = toNumber(installment.dueAmount);
  const paidAmount = toNumber(installment.paidAmount);
  return {
    ...installment,
    dueAmount,
    paidAmount,
    remainingBalance: Math.round((dueAmount - paidAmount) * 100) / 100,
    loan: installment.loan ? serializeLoan({ ...installment.loan, repayments: undefined, installments: undefined }) : installment.loan,
    allocations: installment.allocations
      ? installment.allocations.map((a) => serializeRepaymentAllocation({ ...a, installment: undefined }))
      : installment.allocations,
  };
}

function serializeRepaymentAllocation(allocation) {
  if (!allocation) return allocation;
  return {
    ...allocation,
    allocatedAmount: toNumber(allocation.allocatedAmount),
    installment: allocation.installment
      ? serializeInstallment({ ...allocation.installment, allocations: undefined, loan: undefined })
      : allocation.installment,
    repayment: allocation.repayment
      ? serializeRepayment({ ...allocation.repayment, allocations: undefined, loan: undefined })
      : allocation.repayment,
  };
}

module.exports = {
  handlePrismaError,
  serializeCustomer,
  serializeLoan,
  serializeRepayment,
  serializeInstallment,
  serializeRepaymentAllocation,
  toNumber,
};
