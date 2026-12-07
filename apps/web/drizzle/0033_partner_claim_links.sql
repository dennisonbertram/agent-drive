-- drizzle-orm runs pending migrations in one transaction. Adding the foreign key and the two
-- backfills briefly lock accounts and api_keys rows; the lock_timeout makes the migration fail fast
-- (and roll back) instead of queueing behind traffic.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "partner_claim_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"display_name" text,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "partner_drive_id" uuid;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "partner" text;--> statement-breakpoint
ALTER TABLE "partner_claim_links" ADD CONSTRAINT "partner_claim_links_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "partner_claim_links_token_hash_unique" ON "partner_claim_links" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "partner_claim_links_account_idx" ON "partner_claim_links" USING btree ("account_id");--> statement-breakpoint
-- Backfills. Both fill NULLs only and never overwrite a value.
-- Until this migration no partner account could have a login (claiming did not exist), so every key
-- on a partner account was minted by that partner.
UPDATE "api_keys" k SET "partner" = a."external_partner"
  FROM "accounts" a
 WHERE a."id" = k."account_id" AND a."external_partner" IS NOT NULL AND k."partner" IS NULL;--> statement-breakpoint
-- The partner drive is the live drive named for the partner profile in src/api/partner.ts
-- (freepi -> "freepi"); drives_account_name_unique allows at most one per account. Accounts with no
-- such drive stay NULL, which provisioning treats as "partner drive deleted" (409).
UPDATE "accounts" a SET "partner_drive_id" = d."id"
  FROM "drives" d
 WHERE a."external_partner" = 'freepi' AND a."partner_drive_id" IS NULL
   AND d."account_id" = a."id" AND d."name" = 'freepi' AND d."deleting_at" IS NULL;
