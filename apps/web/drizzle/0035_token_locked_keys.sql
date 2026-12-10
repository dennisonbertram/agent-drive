-- Purely additive: one new table, two nullable columns and a trigger. Applying it under the old
-- app is safe: old code never reads or writes the new columns, and the trigger only acts on rows
-- that have a wrap. Rolling the app back after the new code has run is not: drives whose legacy
-- mcp_drive_keys row was deleted are locked under old code until the owner reconnects them with
-- the drive key (fix-forward only, docs/deployment.md). The api_keys changes briefly lock that
-- table; fail fast instead of queueing behind traffic.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "mcp_recovery_keys" (
	"drive_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"salt" text NOT NULL,
	"wrapped" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_recovery_keys_drive_id_agent_id_pk" PRIMARY KEY("drive_id","agent_id")
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "mcp_wrapped" text;--> statement-breakpoint
ALTER TABLE "oauth_codes" ADD COLUMN "mcp_wrapped" text;--> statement-breakpoint
ALTER TABLE "mcp_recovery_keys" ADD CONSTRAINT "mcp_recovery_keys_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_recovery_keys" ADD CONSTRAINT "mcp_recovery_keys_drive_account_fk" FOREIGN KEY ("drive_id","account_id") REFERENCES "public"."drives"("id","account_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- A key wrapped under its own token must not outlive the key: every revoke path (and a rolled
-- back app) clears it here, as does removing the key's drive.
CREATE FUNCTION "api_keys_clear_mcp_wrapped"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.revoked_at IS NOT NULL OR cardinality(NEW.drive_ids) = 0 THEN
    NEW.mcp_wrapped := NULL;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "api_keys_clear_mcp_wrapped" BEFORE INSERT OR UPDATE ON "api_keys" FOR EACH ROW WHEN (NEW.mcp_wrapped IS NOT NULL) EXECUTE FUNCTION "api_keys_clear_mcp_wrapped"();
