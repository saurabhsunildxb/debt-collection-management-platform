-- CreateEnum
CREATE TYPE "InstallmentFrequency" AS ENUM ('WEEKLY', 'MONTHLY', 'CUSTOM');

-- CreateEnum
CREATE TYPE "InstallmentStatus" AS ENUM ('PENDING', 'PARTIALLY_PAID', 'PAID', 'OVERDUE');

-- AlterTable
ALTER TABLE "Loan" ADD COLUMN     "installmentCount" INTEGER,
ADD COLUMN     "installmentFrequency" "InstallmentFrequency",
ADD COLUMN     "scheduleGeneratedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "Installment" (
    "id" TEXT NOT NULL,
    "loanId" TEXT NOT NULL,
    "installmentNumber" INTEGER NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "dueAmount" DECIMAL(12,2) NOT NULL,
    "paidAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "status" "InstallmentStatus" NOT NULL DEFAULT 'PENDING',
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Installment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RepaymentAllocation" (
    "id" TEXT NOT NULL,
    "repaymentId" TEXT NOT NULL,
    "installmentId" TEXT NOT NULL,
    "allocatedAmount" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RepaymentAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScheduleHistory" (
    "id" TEXT NOT NULL,
    "loanId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "previousSchedule" JSONB NOT NULL,
    "newSchedule" JSONB NOT NULL,
    "reason" TEXT,
    "changedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ScheduleHistory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Installment_loanId_idx" ON "Installment"("loanId");

-- CreateIndex
CREATE INDEX "Installment_dueDate_idx" ON "Installment"("dueDate");

-- CreateIndex
CREATE INDEX "Installment_status_idx" ON "Installment"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Installment_loanId_installmentNumber_key" ON "Installment"("loanId", "installmentNumber");

-- CreateIndex
CREATE INDEX "RepaymentAllocation_repaymentId_idx" ON "RepaymentAllocation"("repaymentId");

-- CreateIndex
CREATE INDEX "RepaymentAllocation_installmentId_idx" ON "RepaymentAllocation"("installmentId");

-- CreateIndex
CREATE UNIQUE INDEX "RepaymentAllocation_repaymentId_installmentId_key" ON "RepaymentAllocation"("repaymentId", "installmentId");

-- CreateIndex
CREATE INDEX "ScheduleHistory_loanId_idx" ON "ScheduleHistory"("loanId");

-- CreateIndex
CREATE INDEX "ScheduleHistory_changedById_idx" ON "ScheduleHistory"("changedById");

-- AddForeignKey
ALTER TABLE "Installment" ADD CONSTRAINT "Installment_loanId_fkey" FOREIGN KEY ("loanId") REFERENCES "Loan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepaymentAllocation" ADD CONSTRAINT "RepaymentAllocation_repaymentId_fkey" FOREIGN KEY ("repaymentId") REFERENCES "Repayment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepaymentAllocation" ADD CONSTRAINT "RepaymentAllocation_installmentId_fkey" FOREIGN KEY ("installmentId") REFERENCES "Installment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduleHistory" ADD CONSTRAINT "ScheduleHistory_loanId_fkey" FOREIGN KEY ("loanId") REFERENCES "Loan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduleHistory" ADD CONSTRAINT "ScheduleHistory_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CheckConstraints
ALTER TABLE "Installment" ADD CONSTRAINT "Installment_number_positive" CHECK ("installmentNumber" >= 1);
ALTER TABLE "Installment" ADD CONSTRAINT "Installment_dueAmount_positive" CHECK ("dueAmount" > 0);
ALTER TABLE "Installment" ADD CONSTRAINT "Installment_paidAmount_non_negative" CHECK ("paidAmount" >= 0);
ALTER TABLE "Installment" ADD CONSTRAINT "Installment_paidAmount_lte_dueAmount" CHECK ("paidAmount" <= "dueAmount");
ALTER TABLE "RepaymentAllocation" ADD CONSTRAINT "RepaymentAllocation_allocatedAmount_positive" CHECK ("allocatedAmount" > 0);
