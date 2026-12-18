-- AlterTable
ALTER TABLE "EmployeeLoan" ADD COLUMN     "employerSignatureAccuracy" DECIMAL(8,2),
ADD COLUMN     "employerSignatureHash" TEXT,
ADD COLUMN     "employerSignatureImage" TEXT,
ADD COLUMN     "employerSignatureIp" TEXT,
ADD COLUMN     "employerSignatureLat" DECIMAL(9,6),
ADD COLUMN     "employerSignatureLng" DECIMAL(9,6),
ADD COLUMN     "employerSignedAt" TIMESTAMP(3),
ADD COLUMN     "employerSignedById" TEXT,
ADD COLUMN     "employerSignedName" TEXT;
