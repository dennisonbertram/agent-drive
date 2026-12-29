import type { PoolClient } from 'pg';
import { ApiError } from './errors';

/**
 * Call after locking the caller's account row, before creating anything that outlives the request.
 * The key was authenticated without a lock, so a revocation may have committed since; every
 * revocation holds the account lock, so none can commit after this check. Console calls have no key.
 */
export async function assertKeyLive(client: PoolClient, keyId: string | null) {
  if (!keyId) return;
  const live = await client.query('SELECT 1 FROM api_keys WHERE id = $1 AND revoked_at IS NULL', [
    keyId,
  ]);
  if (!live.rowCount) throw new ApiError('unauthorized', 'The API key is invalid or revoked.');
}
