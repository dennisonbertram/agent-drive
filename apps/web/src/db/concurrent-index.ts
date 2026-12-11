import type { Pool, PoolClient } from 'pg';

export type ConcurrentIndexSpec = {
  schema?: string;
  table: string;
  indexName: string;
  columnsSql: string;
  whereSql?: string;
  lockTimeout?: string;
};

export type ConcurrentIndexResult = 'already_valid' | 'created' | 'recovered_and_created';

const IDENT = /^[a-z_][a-z0-9_]*$/u;
const LOCK_TIMEOUT = /^\d+(ms|s|min)$/u;

function assertIdent(value: string, label: string) {
  if (!IDENT.test(value)) throw new Error(`Invalid SQL identifier for ${label}: ${value}`);
  return `"${value}"`;
}

async function inspectIndex(client: PoolClient, schema: string, indexName: string) {
  const result = await client.query<{ indisvalid: boolean; indisready: boolean }>(
    `SELECT i.indisvalid, i.indisready
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2`,
    [schema, indexName],
  );
  return result.rows[0] ?? null;
}

/**
 * Creates a B-tree index CONCURRENTLY outside any transaction, with a bounded lock_timeout,
 * idempotent retry safety, and automatic recovery if a previous interrupted build left an
 * INVALID index artifact.
 */
export async function ensureConcurrentIndex(
  pool: Pool,
  spec: ConcurrentIndexSpec,
): Promise<ConcurrentIndexResult> {
  const schema = spec.schema ?? 'public';
  const lockTimeout = spec.lockTimeout ?? '5s';
  if (!LOCK_TIMEOUT.test(lockTimeout)) {
    throw new Error(`Invalid lock_timeout: ${lockTimeout}`);
  }
  const qSchema = assertIdent(schema, 'schema');
  const qTable = assertIdent(spec.table, 'table');
  const qIndex = assertIdent(spec.indexName, 'indexName');

  const client = await pool.connect();
  try {
    await client.query(`SET lock_timeout = '${lockTimeout}'`);
    const existing = await inspectIndex(client, schema, spec.indexName);
    let recovered = false;
    if (existing) {
      if (existing.indisvalid) return 'already_valid';
      // A failed/canceled CREATE INDEX CONCURRENTLY leaves an INVALID index that
      // CREATE INDEX IF NOT EXISTS would silently accept. Drop it concurrently first.
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${qSchema}.${qIndex}`);
      recovered = true;
    }
    const whereClause = spec.whereSql ? ` WHERE ${spec.whereSql}` : '';
    await client.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${qIndex} ON ${qSchema}.${qTable} USING btree (${spec.columnsSql})${whereClause}`,
    );
    const verified = await inspectIndex(client, schema, spec.indexName);
    if (!verified?.indisvalid) {
      throw new Error(`Index ${schema}.${spec.indexName} is not valid after concurrent build.`);
    }
    return recovered ? 'recovered_and_created' : 'created';
  } finally {
    try {
      await client.query('RESET lock_timeout');
    } catch {
      // Connection may already be broken; pool will discard it if needed.
    }
    client.release();
  }
}

export const AUDIT_EVENTS_API_KEY_CREATED_INDEX: ConcurrentIndexSpec = {
  table: 'audit_events',
  indexName: 'audit_events_api_key_created_idx',
  columnsSql: '"api_key_id", "created_at"',
  whereSql: '"api_key_id" IS NOT NULL',
  lockTimeout: '5s',
};

export function ensureAuditEventsApiKeyIndex(pool: Pool) {
  return ensureConcurrentIndex(pool, AUDIT_EVENTS_API_KEY_CREATED_INDEX);
}
