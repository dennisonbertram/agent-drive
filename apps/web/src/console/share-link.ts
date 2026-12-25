import { envelopeVersion, unwrapFileKey } from '../../../../packages/agent-drive/src/crypto.ts';
import type { TraceInboxRecord } from '../../../../packages/agent-drive/src/trace-inbox.ts';

export const MISSING_INBOX = 'This trace was sealed to a trace inbox this drive no longer has.';

/** Builds the inbox from explicit fields so a driveId inside the server record cannot win. */
export const inboxFor = (driveId: string, record: TraceInboxRecord) => ({
  driveId,
  keyId: record.keyId,
  publicKey: record.publicKey,
  wrappedPrivateKey: record.wrappedPrivateKey,
});

export const STALE_VERSION =
  'This file changed since the list loaded. Refresh the file list and try again.';

export type ShareExpiry = '1h' | '24h' | '7d' | '30d';
export const DEFAULT_EXPIRY: ShareExpiry = '7d';

export type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;

const HOUR = 3_600_000;
// The server allows at most 30 days from its own clock; 1 hour of margin covers a fast client clock.
const OFFSET: Record<ShareExpiry, number> = {
  '1h': HOUR,
  '24h': 24 * HOUR,
  '7d': 168 * HOUR,
  '30d': 719 * HOUR,
};

export function expiresAtFor(choice: ShareExpiry, now: number): string {
  return new Date(now + OFFSET[choice]).toISOString();
}

export type ShareRow = {
  id: string;
  path: string;
  versionId: string;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  status: 'active' | 'expired' | 'revoked' | 'unavailable';
};

export type ShareLink = { id: string; url: string; expiresAt: string; createdAt: string };

type SharePage = { items: ShareRow[]; nextCursor?: string | null };

export const shareUrl = (origin: string, id: string, fileKey: string) =>
  `${origin}/s/${id}#k=${fileKey}`;

/** Adds a row unless a row with that id is already listed (a list load and a create can both bring it). */
export function addShareRow(items: ShareRow[], row: ShareRow): ShareRow[] {
  return items.some((item) => item.id === row.id) ? items : [row, ...items];
}

/**
 * Merges a fetched share page into the rows the console already shows. The page is a snapshot
 * that can be older than what happened while it was in flight: a link created after the load
 * began — `beganIds` holds what the list already had — is missing from it, and a revoke
 * confirmed while it was in flight is newer than its answer. `revoked` carries revocations the
 * console saw succeed in another scope (a file's dialog while the drive-wide view loads): its
 * snapshot can predate the DELETE, and without it the link would come back as active. Share
 * rows never disappear server-side (revocation, expiry and Trash only change their status), so
 * a kept row is a real row, never a ghost; a later page that shows it supersedes this merge.
 */
export function mergeSharePage(
  prior: readonly ShareRow[],
  beganIds: ReadonlySet<string>,
  page: readonly ShareRow[],
  revoked?: ReadonlyMap<string, string>,
): ShareRow[] {
  const local = new Map(prior.map((row) => [row.id, row]));
  const listed = new Set<string>();
  const items = page.map((row): ShareRow => {
    listed.add(row.id);
    const mine = local.get(row.id);
    if (mine && mine.revokedAt && !row.revokedAt) return mine;
    const revokedAt = revoked?.get(row.id);
    return revokedAt && !row.revokedAt ? { ...row, revokedAt, status: 'revoked' } : row;
  });
  const kept = prior.filter((row) => !listed.has(row.id) && !beganIds.has(row.id));
  return [...kept, ...items];
}

/**
 * After a failure that may have come after the server created the link (a lost response, a 5xx),
 * scan up to ten pages for one eligible link. Ambiguous or incomplete scans stay unresolved;
 * a unique candidate is not proof that this attempt created it. The key stays local.
 */
export async function recoverShareLink(
  request: Request,
  args: {
    origin: string;
    driveId: string;
    path: string;
    versionId: string;
    fileKey: string;
    knownIds: Set<string>;
    since: number;
  },
): Promise<ShareLink | null> {
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let found: ShareRow | undefined;
  for (let index = 0; index < 10; index += 1) {
    const page: SharePage = await request<SharePage>(
      `drives/${encodeURIComponent(args.driveId)}/shares?limit=100${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      }`,
    );
    for (const row of page.items) {
      if (
        row.path === args.path &&
        row.versionId === args.versionId &&
        row.status === 'active' &&
        !args.knownIds.has(row.id) &&
        Date.parse(row.createdAt) >= args.since
      ) {
        if (found && found.id !== row.id) return null;
        found = row;
      }
    }
    if (!page.nextCursor)
      return found
        ? {
            id: found.id,
            url: shareUrl(args.origin, found.id, args.fileKey),
            expiresAt: found.expiresAt,
            createdAt: found.createdAt,
          }
        : null;
    if (cursors.has(page.nextCursor)) return null;
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return null;
}

export async function createShareLink(
  request: Request,
  args: {
    origin: string;
    driveId: string;
    path: string;
    driveKey: string;
    expiry: ShareExpiry;
    /** The version the file list showed; the link is made for exactly this version. */
    versionId?: string | undefined;
    /** Loads the drive's trace inbox record; only called for a version-2 envelope. */
    inbox?: (driveId: string) => Promise<TraceInboxRecord | null>;
    now?: number;
    // Called once the file key is unwrapped and the POST is about to be sent: from then on a failure
    // can mean the server created the link, so the caller keeps what it needs to look for it.
    onPrepared?: (prepared: { fileKey: string; versionId: string }) => void;
  },
): Promise<ShareLink> {
  const drive = `drives/${encodeURIComponent(args.driveId)}`;
  const meta = await request<{ id: string; wrappedKey: string }>(
    `${drive}/get?path=${encodeURIComponent(args.path)}&metadataOnly=1${
      args.versionId ? `&versionId=${encodeURIComponent(args.versionId)}` : ''
    }`,
  );
  if (args.versionId && meta.id !== args.versionId) throw new Error(STALE_VERSION);
  // Unwrap before the POST so a wrong drive key fails without creating a share.
  let inbox;
  if (envelopeVersion(meta.wrappedKey) === 2) {
    const record = await args.inbox?.(args.driveId);
    if (!record) throw new Error(MISSING_INBOX);
    inbox = inboxFor(args.driveId, record);
  }
  const fileKey = await unwrapFileKey(meta.wrappedKey, args.driveKey, inbox);
  args.onPrepared?.({ fileKey, versionId: meta.id });
  const created = await request<{ id: string; expiresAt: string; createdAt: string }>(
    `${drive}/shares`,
    'POST',
    {
      path: args.path,
      versionId: meta.id,
      expiresAt: expiresAtFor(args.expiry, args.now ?? Date.now()),
    },
  );
  return {
    id: created.id,
    url: shareUrl(args.origin, created.id, fileKey),
    expiresAt: created.expiresAt,
    createdAt: created.createdAt,
  };
}
