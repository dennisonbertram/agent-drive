-- Purely additive: nullable verification/lease/fencing columns on billing_accounts and
-- upload_intents, a default-0 revision counter, and a small supporting index on upload_intents.
-- Applying under the old app is safe: old code ignores the new columns and index.
--
-- Hot-table index note:
-- `audit_events_api_key_created_idx` is intentionally NOT created inside this transactional
-- Drizzle migration because a non-concurrent CREATE INDEX would block live `audit_events` writes
-- while holding locks on `billing_accounts` and `upload_intents`. Build it out-of-transaction
-- with `pnpm --filter @agent-drive/web db:index:audit-key` (uses `CREATE INDEX CONCURRENTLY`,
-- bounded `lock_timeout`, and automatic invalid-index recovery; see docs/deployment.md).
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
CREATE INDEX IF NOT EXISTS "upload_intents_cleanup_idx" ON "upload_intents" USING btree ("expires_at","cleanup_lease_until");--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_tier_change_plan_check" CHECK ("billing_accounts"."tier_change_target_plan" IS NULL OR "billing_accounts"."tier_change_target_plan" IN ('developer', 'team'));
