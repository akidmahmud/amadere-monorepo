-- Lead Center: the columns and statuses of the team's lead sheet.
ALTER TYPE "LeadStatus" ADD VALUE 'MISSED_CALL';
ALTER TYPE "LeadStatus" ADD VALUE 'NOT_REACHED';
ALTER TYPE "LeadStatus" ADD VALUE 'LAPSED';
ALTER TABLE "leads" ADD COLUMN "sub_source" TEXT;
ALTER TABLE "leads" ADD COLUMN "prior_calls" INTEGER NOT NULL DEFAULT 0;
