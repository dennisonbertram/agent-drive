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
-- Rollout gate (see docs/deployment.md): workers running the previous release do not
-- know this column and skip the irreversible-phase rechecks it enables. Before
-- applying this migration, pause deletion maintenance (the `job=cleanup` cron) and let
-- every claimed job lease expire — leases live 10 minutes — then confirm no
-- deletion_jobs row has a live lease_until before deploying the new code. Do not
-- backfill or rewrite existing rows; NULL means "predates the checkpoint" and the new
-- code treats those jobs conservatively.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "deletion_jobs" ADD COLUMN "irreversible_started_at" timestamp with time zone;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "partner_rate_limit_cleanup_cursors" (
	"namespace" text PRIMARY KEY NOT NULL,
	"cursor" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
