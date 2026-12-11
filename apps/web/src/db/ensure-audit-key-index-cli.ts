import { getPool } from './client';
import { ensureAuditEventsApiKeyIndex } from './concurrent-index';

async function main() {
  const pool = getPool();
  try {
    const result = await ensureAuditEventsApiKeyIndex(pool);
    console.log(`audit_events_api_key_created_idx: ${result}`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
