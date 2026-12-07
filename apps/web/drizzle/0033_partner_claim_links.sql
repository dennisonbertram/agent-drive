-- Adding the foreign key briefly locks accounts against writes; the lock_timeout makes the
-- migration fail fast (and roll back) instead of queueing behind traffic.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "partner_claim_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "partner_claim_links" ADD CONSTRAINT "partner_claim_links_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "partner_claim_links_token_hash_unique" ON "partner_claim_links" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "partner_claim_links_account_idx" ON "partner_claim_links" USING btree ("account_id");