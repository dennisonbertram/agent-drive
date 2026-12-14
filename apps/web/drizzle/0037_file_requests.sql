-- Purely additive: two new tables for file request links (docs/plans/file-requests.md).
-- The foreign keys briefly take SHARE ROW EXCLUSIVE locks on drives, versions and api_keys, so
-- the migration sets a short lock_timeout and is safe to retry. Old code ignores the new tables.
-- All indexes are on the new, empty tables.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "file_request_uploads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL,
	"path" text NOT NULL,
	"staging_key" text NOT NULL,
	"ciphertext_size" bigint NOT NULL,
	"wrapped_key" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"committed_version_id" uuid,
	"commit_lease_until" timestamp with time zone,
	"commit_object_key" text,
	"cleanup_lease_owner" uuid,
	"cleanup_lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_request_uploads_size_positive" CHECK ("file_request_uploads"."ciphertext_size" > 0)
);
--> statement-breakpoint
CREATE TABLE "file_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"drive_id" uuid NOT NULL,
	"folder" text NOT NULL,
	"api_key_id" uuid,
	"user_id" text,
	"inbox_key_id" uuid NOT NULL,
	"inbox_record_hash" text NOT NULL,
	"max_files" integer NOT NULL,
	"max_file_bytes" bigint NOT NULL,
	"max_total_bytes" bigint NOT NULL,
	"files_received" integer DEFAULT 0 NOT NULL,
	"bytes_received" bigint DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_requests_expires_after_created_check" CHECK ("file_requests"."expires_at" > "file_requests"."created_at"),
	CONSTRAINT "file_requests_limits_check" CHECK ("file_requests"."max_files" > 0 AND "file_requests"."max_file_bytes" > 0 AND "file_requests"."max_total_bytes" > 0),
	CONSTRAINT "file_requests_received_check" CHECK ("file_requests"."files_received" >= 0 AND "file_requests"."files_received" <= "file_requests"."max_files" AND "file_requests"."bytes_received" >= 0)
);
--> statement-breakpoint
ALTER TABLE "file_request_uploads" ADD CONSTRAINT "file_request_uploads_request_id_file_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."file_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_request_uploads" ADD CONSTRAINT "file_request_uploads_committed_version_id_versions_id_fk" FOREIGN KEY ("committed_version_id") REFERENCES "public"."versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_requests" ADD CONSTRAINT "file_requests_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_requests" ADD CONSTRAINT "file_requests_drive_account_fk" FOREIGN KEY ("drive_id","account_id") REFERENCES "public"."drives"("id","account_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "file_request_uploads_staging_key_unique" ON "file_request_uploads" USING btree ("staging_key");--> statement-breakpoint
CREATE INDEX "file_request_uploads_request_created_idx" ON "file_request_uploads" USING btree ("request_id","created_at");--> statement-breakpoint
CREATE INDEX "file_request_uploads_committed_version_idx" ON "file_request_uploads" USING btree ("committed_version_id") WHERE "file_request_uploads"."committed_version_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "file_request_uploads_pending_idx" ON "file_request_uploads" USING btree ("request_id") WHERE "file_request_uploads"."committed_version_id" IS NULL;--> statement-breakpoint
CREATE INDEX "file_request_uploads_cleanup_idx" ON "file_request_uploads" USING btree ("expires_at","cleanup_lease_until");--> statement-breakpoint
CREATE INDEX "file_requests_drive_created_idx" ON "file_requests" USING btree ("drive_id","created_at","id");--> statement-breakpoint
CREATE INDEX "file_requests_account_idx" ON "file_requests" USING btree ("account_id");