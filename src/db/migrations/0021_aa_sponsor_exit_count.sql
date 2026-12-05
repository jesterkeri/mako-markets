-- Exit allowance for the order-book exchange (OFFCHAIN_MATCHING_PLAN §6.4, owner question Q7, approved 2026-10-24).
-- `mx_cancel_all` and `mx_withdraw` count against a separate allowance of 4 sponsored operations a day per account
-- (exit_count), never against the 20-a-day general count, and nothing else counts against the 4.
--
-- exit_count: the day's exit operations. ADD COLUMN ... DEFAULT 0 is the truth for every existing row (none has made an
-- exit operation) and for any row an older app instance writes during a rollout, which never names the column.
-- Additive only: older code that does not name the column keeps working.
-- Rollout: either order is safe. Code before this migration answers every exit operation 503 mx_unavailable
-- (counted nowhere, never sponsored; SponsorExitNotReady) and the general bucket works. Apply it before the exchange
-- release record is filled, or exits stay unavailable.
--
-- Verification (after `pnpm db:migrate`):
--   \d aa_sponsor_limits
--   SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'aa_sponsor_limits_exit_nonneg';
ALTER TABLE "aa_sponsor_limits" ADD COLUMN IF NOT EXISTS "exit_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "aa_sponsor_limits" DROP CONSTRAINT IF EXISTS "aa_sponsor_limits_exit_nonneg";--> statement-breakpoint
ALTER TABLE "aa_sponsor_limits" ADD CONSTRAINT "aa_sponsor_limits_exit_nonneg" CHECK ("exit_count" >= 0);
