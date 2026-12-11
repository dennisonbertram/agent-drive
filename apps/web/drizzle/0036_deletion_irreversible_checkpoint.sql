-- Purely additive: one nullable timestamp on deletion_jobs marking the start of the
-- irreversible purge phase. Historical rows stay NULL (pre-checkpoint); no backfill.
-- deletion_jobs is small and off the request hot path, but the ALTER still takes a brief
-- table lock, so fail fast instead of queueing behind a long-running claim.
--
-- Also additive: partner_rate_limit_cleanup_cursors, the durable per-namespace
-- keyset position for the bounded partner_rate_limits hygiene pass. One row per
-- limiter namespace, created lazily by the worker — no backfill, no rewrite, and
-- no index on the hot partner_rate_limits table. CREATE TABLE takes no lock on
-- existing tables; IF NOT EXISTS keeps the statement retry-safe.
--
-- Also additive: deletion_s3_progress, the durable per-job/per-prefix S3 listing
-- position for deletion purges that must skip foreign-referenced (preserved)
-- keys. Preserved entries are skipped by set membership rather than by cursor,
-- so a prefix with more preserved entries than one pass's scan budget would
-- restart at the head on every invocation without this table. Rows are written
-- under the job's exact live lease after each processed page, and replayed
-- deletes are idempotent. Versions-mode cursors store the service's opaque
-- NextKeyMarker/NextVersionIdMarker pair, advanced only when the marker entry
-- survived the page; otherwise the page's input pair is kept and replayed.
-- scan_started_at records when the scan a cursor belongs to began, so a clean
-- result reached by resuming a cursor is dated by its scan start. finished_at
-- marks a prefix exhausted in the current logical pass; the job's rows are
-- cleared together, under the exact live claim, once every prefix is done. No
-- backfill; rows cascade away with their deletion_jobs row.
--
-- Also additive: deletion_jobs.clean_sweep_started_at, the start of the scan
-- behind the last clean completed-job sweep. Older releases stamped only
-- last_swept_at with the finish time; NULL marks those rows, which the worker
-- reads conservatively in place. No backfill.
--
-- Rollout gate (see docs/deployment.md): workers running the previous release do not
-- know this column and skip the irreversible-phase rechecks it enables. Before
-- applying this migration, pause deletion maintenance (the `job=cleanup` cron) and let
-- every claimed job lease expire — leases live 10 minutes — then confirm no
-- deletion_jobs row has a live lease_until before deploying the new code. Do not
-- backfill or rewrite existing rows; NULL means "predates the checkpoint" and the new
-- code treats those jobs conservatively.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "deletion_jobs" ADD COLUMN "irreversible_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "deletion_jobs" ADD COLUMN "clean_sweep_started_at" timestamp with time zone;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "partner_rate_limit_cleanup_cursors" (
	"namespace" text PRIMARY KEY NOT NULL,
	"cursor" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "deletion_s3_progress" (
	"job_id" uuid NOT NULL,
	"prefix" text NOT NULL,
	"mode" text NOT NULL,
	"key_marker" text,
	"version_id_marker" text,
	"continuation_token" text,
	"scan_started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deletion_s3_progress_pk" PRIMARY KEY("job_id","prefix"),
	CONSTRAINT "deletion_s3_progress_job_id_deletion_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."deletion_jobs"("id") ON DELETE cascade ON UPDATE no action
);
