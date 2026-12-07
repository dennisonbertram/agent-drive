-- drizzle-orm's migrator runs every pending migration inside one transaction, so CREATE INDEX
-- CONCURRENTLY is not possible here. accounts is small, so a plain unique index is brief; the
-- lock_timeout makes the migration fail fast (and roll back) instead of queueing behind traffic.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "partner_rate_limits" (
	"partner" text PRIMARY KEY NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"requests" integer NOT NULL,
	CONSTRAINT "partner_rate_limits_requests_positive" CHECK ("partner_rate_limits"."requests" > 0)
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "external_partner" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "external_partner_user_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_external_partner_user_unique" ON "accounts" USING btree ("external_partner","external_partner_user_id") WHERE "accounts"."external_partner" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_external_partner_pair_check" CHECK (("accounts"."external_partner" IS NULL) = ("accounts"."external_partner_user_id" IS NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "accounts" VALIDATE CONSTRAINT "accounts_external_partner_pair_check";
