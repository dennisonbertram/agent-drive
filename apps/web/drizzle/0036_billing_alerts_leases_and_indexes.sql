-- Purely additive: nullable verification/lease/fencing columns on billing_accounts and
-- upload_intents, a default-0 revision counter, and two supporting indexes.
-- Applying under the old app is safe: old code ignores the new columns and indexes.
--
-- Large-table note for "audit_events" (see 0020_lean_tomorrow_man.sql precedent):
-- drizzle's migrator runs inside a transaction, so CREATE INDEX CONCURRENTLY cannot run here.
-- On a large live "audit_events" table, run the out-of-transaction concurrent index helper
-- (`ensureAuditEventsApiKeyIndex` / `CREATE INDEX CONCURRENTLY IF NOT EXISTS`) BEFORE running
-- migrations so this statement becomes a no-op without blocking audit writes:
--   SET lock_timeout = '5s';
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS "audit_events_api_key_created_idx"
--     ON "audit_events" USING btree ("api_key_id","created_at") WHERE "api_key_id" IS NOT NULL;
--   SELECT indisvalid FROM pg_index WHERE indexrelid = 'audit_events_api_key_created_idx'::regclass;
-- If indisvalid is false (an interrupted concurrent build), run:
--   DROP INDEX CONCURRENTLY IF EXISTS "audit_events_api_key_created_idx";
-- and rebuild before running migrations.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN IF NOT EXISTS "alert_email_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN IF NOT EXISTS "tier_change_idempotency_key" text;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN IF NOT EXISTS "tier_change_target_plan" text;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN IF NOT EXISTS "tier_change_subscription_id" text;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN IF NOT EXISTS "tier_change_revision" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN IF NOT EXISTS "tier_change_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN IF NOT EXISTS "tier_change_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "upload_intents" ADD COLUMN IF NOT EXISTS "cleanup_lease_owner" uuid;--> statement-breakpoint
ALTER TABLE "upload_intents" ADD COLUMN IF NOT EXISTS "cleanup_lease_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_events_api_key_created_idx" ON "audit_events" USING btree ("api_key_id","created_at") WHERE "audit_events"."api_key_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "upload_intents_cleanup_idx" ON "upload_intents" USING btree ("expires_at","cleanup_lease_until");--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_tier_change_plan_check" CHECK ("billing_accounts"."tier_change_target_plan" IS NULL OR "billing_accounts"."tier_change_target_plan" IN ('developer', 'team'));
