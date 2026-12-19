-- CreateEnum
CREATE TYPE "EmploymentStatus" AS ENUM ('EMPLOYED', 'SELF_EMPLOYED', 'UNEMPLOYED', 'RETIRED', 'PART_TIME');

-- CreateEnum
CREATE TYPE "LoanPurpose" AS ENUM ('PERSONAL', 'BUSINESS', 'EDUCATION', 'MEDICAL', 'HOME_IMPROVEMENT', 'DEBT_CONSOLIDATION', 'VEHICLE', 'OTHER');

-- CreateEnum
CREATE TYPE "SyntheticRiskProfile" AS ENUM ('LOW_RISK', 'MEDIUM_RISK', 'HIGH_RISK', 'VERY_HIGH_RISK');

-- AlterTable
ALTER TABLE "CollectionActivity" ADD COLUMN     "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "syntheticKey" TEXT;

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "employmentStatus" "EmploymentStatus",
ADD COLUMN     "employmentTenureMonths" INTEGER,
ADD COLUMN     "existingMonthlyObligations" DECIMAL(12,2),
ADD COLUMN     "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "monthlyIncome" DECIMAL(12,2),
ADD COLUMN     "syntheticKey" TEXT,
ADD COLUMN     "syntheticRiskProfile" "SyntheticRiskProfile";

-- AlterTable
ALTER TABLE "Loan" ADD COLUMN     "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "loanPurpose" "LoanPurpose",
ADD COLUMN     "syntheticKey" TEXT,
ADD COLUMN     "termMonths" INTEGER;

-- AlterTable
ALTER TABLE "Repayment" ADD COLUMN     "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "syntheticKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "CollectionActivity_syntheticKey_key" ON "CollectionActivity"("syntheticKey");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_syntheticKey_key" ON "Customer"("syntheticKey");

-- CreateIndex
CREATE UNIQUE INDEX "Loan_syntheticKey_key" ON "Loan"("syntheticKey");

-- CreateIndex
CREATE UNIQUE INDEX "Repayment_syntheticKey_key" ON "Repayment"("syntheticKey");
