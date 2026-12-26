-- Purely additive: four new tables that the old app never reads or writes. Adding their foreign keys
-- briefly locks accounts, agents, machines, api_keys and drives against writes; fail fast instead of
-- queueing behind traffic. The new tables are empty, so nothing is scanned.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "sandbox_drives" (
	"sandbox_id" uuid NOT NULL,
	"drive_id" uuid NOT NULL,
	"mount_path" text DEFAULT '/drive' NOT NULL,
	"read_only" boolean DEFAULT false NOT NULL,
	"write_paths" text[] NOT NULL,
	"dedicated_drive" boolean DEFAULT false NOT NULL,
	CONSTRAINT "sandbox_drives_sandbox_id_drive_id_pk" PRIMARY KEY("sandbox_id","drive_id")
);
--> statement-breakpoint
CREATE TABLE "sandbox_secrets" (
	"sandbox_id" uuid PRIMARY KEY NOT NULL,
	"kms_key_id" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sandbox_usage_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"sandbox_id" uuid,
	"period_month" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"checkpointed_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"billable_seconds" integer DEFAULT 0 NOT NULL,
	"billed_cents" integer DEFAULT 0 NOT NULL,
	"stripe_reported_at" timestamp with time zone,
	CONSTRAINT "sandbox_usage_events_period_month_check" CHECK ("sandbox_usage_events"."period_month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "sandbox_usage_events_amounts_check" CHECK ("sandbox_usage_events"."billable_seconds" >= 0 AND "sandbox_usage_events"."billed_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "sandboxes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"machine_id" uuid NOT NULL,
	"api_key_id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider" text DEFAULT 'fly' NOT NULL,
	"provider_app_name" text,
	"provider_network" text,
	"provider_machine_id" text,
	"image" text NOT NULL,
	"size" text DEFAULT 'shared-2x-4g' NOT NULL,
	"status" text DEFAULT 'creating' NOT NULL,
	"error_code" text,
	"error_message" text,
	"mount_health" text DEFAULT 'unmounted' NOT NULL,
	"mount_health_updated_at" timestamp with time zone,
	"pending_uploads" integer DEFAULT 0 NOT NULL,
	"conflicts_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"key_mode" text DEFAULT 'ephemeral_seal' NOT NULL,
	"boot_token_hash" text,
	"daemon_token_hash" text,
	"boot_public_key" text,
	"pending_seal_json" jsonb,
	"idempotency_key" text,
	"idle_timeout_sec" integer DEFAULT 1800 NOT NULL,
	"expires_at" timestamp with time zone,
	"last_active_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandboxes_provider_check" CHECK ("sandboxes"."provider" = 'fly'),
	CONSTRAINT "sandboxes_status_check" CHECK ("sandboxes"."status" IN ('creating', 'starting', 'awaiting_seal', 'running', 'stopping', 'stopped', 'error', 'revoked', 'deleting')),
	CONSTRAINT "sandboxes_mount_health_check" CHECK ("sandboxes"."mount_health" IN ('mounted', 'unmounted', 'degraded')),
	CONSTRAINT "sandboxes_key_mode_check" CHECK ("sandboxes"."key_mode" IN ('ephemeral_seal', 'unattended_bundle')),
	CONSTRAINT "sandboxes_pending_uploads_check" CHECK ("sandboxes"."pending_uploads" >= 0),
	CONSTRAINT "sandboxes_idle_timeout_check" CHECK ("sandboxes"."idle_timeout_sec" BETWEEN 300 AND 3600)
);
--> statement-breakpoint
ALTER TABLE "sandbox_drives" ADD CONSTRAINT "sandbox_drives_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_drives" ADD CONSTRAINT "sandbox_drives_drive_id_drives_id_fk" FOREIGN KEY ("drive_id") REFERENCES "public"."drives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_secrets" ADD CONSTRAINT "sandbox_secrets_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_usage_events" ADD CONSTRAINT "sandbox_usage_events_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_agent_account_fk" FOREIGN KEY ("agent_id","account_id") REFERENCES "public"."agents"("id","account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_machine_account_agent_fk" FOREIGN KEY ("machine_id","account_id","agent_id") REFERENCES "public"."machines"("id","account_id","agent_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sandbox_drives_drive_idx" ON "sandbox_drives" USING btree ("drive_id");--> statement-breakpoint
CREATE INDEX "sandbox_usage_events_account_period_idx" ON "sandbox_usage_events" USING btree ("account_id","period_month","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_usage_events_open_unique" ON "sandbox_usage_events" USING btree ("sandbox_id") WHERE "sandbox_usage_events"."ended_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "sandboxes_account_name_unique" ON "sandboxes" USING btree ("account_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "sandboxes_account_idempotency_unique" ON "sandboxes" USING btree ("account_id","idempotency_key") WHERE "sandboxes"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "sandboxes_account_status_idx" ON "sandboxes" USING btree ("account_id","status");--> statement-breakpoint
CREATE INDEX "sandboxes_expires_idx" ON "sandboxes" USING btree ("expires_at") WHERE "sandboxes"."expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "sandboxes_api_key_idx" ON "sandboxes" USING btree ("api_key_id");