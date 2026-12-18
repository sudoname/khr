-- AlterTable
ALTER TABLE "EmployeeLoan" ADD COLUMN     "signatureAccuracy" DECIMAL(8,2),
ADD COLUMN     "signatureHash" TEXT,
ADD COLUMN     "signatureImage" TEXT,
ADD COLUMN     "signatureIp" TEXT,
ADD COLUMN     "signatureLat" DECIMAL(9,6),
ADD COLUMN     "signatureLng" DECIMAL(9,6),
ADD COLUMN     "signedAt" TIMESTAMP(3),
ADD COLUMN     "signedName" TEXT;
