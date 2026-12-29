// Random interleavings of claims, device logins, OAuth codes, log ingest, plan changes and sandbox
// time against real Postgres. Every random value comes from a seeded generator, so a failure repeats;
// the seed is part of every assertion message.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST as PROVISION } from '../../app/api/partner/accounts/route';
import { POST as CLAIM_LINK } from '../../app/api/partner/accounts/claim-link/route';
import { POST as REVOKE_ALL } from '../../app/api/partner/accounts/revoke/route';
import { SLOT_VECTOR } from '../console/account-key.vectors';
import { withTransaction } from '../db/client';
import { checkpointUsage, startUsage, type SandboxRow } from '../sandboxes/lifecycle';
import { splitSandboxUsage } from '../sandboxes/policy';
import { confirmClaim } from './claim';
import { handleOAuthRequest } from './device';
import { handleApiRequest, handleConsoleApiRequest } from './handler';
import { withinWritePaths } from './validation';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const origin = 'http://localhost:3100';
const secret = `partner-${randomUUID()}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const accounts = new Set<string>();
const clients: string[] = [];
const SCALE = Number(process.env.FUZZ_SCALE ?? 1);
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const read = async (response: Response) => (await response.json()) as Json;

/** mulberry32 */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(items: ArrayLike<T>): T => items[int(items.length)]!;
  const some = <T>(items: T[]) => items.filter(() => next() < 0.5);
  const shuffle = <T>(items: T[]) => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = int(i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };
  return { next, int, pick, some, shuffle, chance: (p: number) => next() < p };
}

const call = (path: string, method: string, headers: Record<string, string>, body?: unknown) =>
  new Request(`${origin}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const api = (key: string, method: string, path: string, body?: unknown) =>
  handleApiRequest(call(`/api/v1/${path}`, method, { authorization: `Bearer ${key}` }, body));
const consoleApi = (user: string, method: string, path: string, body?: unknown) =>
  handleConsoleApiRequest(call(`/api/console/${path}`, method, { origin }, body), user, true);
const partner = (route: typeof PROVISION, path: string, body: unknown) =>
  route(call(`/api/partner/accounts${path}`, 'POST', { authorization: `Bearer ${secret}` }, body));
let ip = 0;
const oauth = (path: string, body: Json, form = false) =>
  handleOAuthRequest(
    new Request(`${origin}/api/oauth/${path}`, {
      method: 'POST',
      headers: {
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        'x-forwarded-for': `10.${(ip += 1) >> 16}.${(ip >> 8) & 255}.${ip & 255}`,
        ...(body.bearer ? { authorization: `Bearer ${body.bearer}` } : {}),
      },
      body: form ? new URLSearchParams(body as Record<string, string>) : JSON.stringify(body),
    }),
  );

async function login(user: string) {
  const id = (await read(await consoleApi(user, 'GET', 'session'))).account.id as string;
  accounts.add(id);
  return id;
}
async function provision(user: string) {
  const response = await partner(PROVISION, '', { partner_user_id: user });
  const body = await read(response);
  if (body.account_id) accounts.add(body.account_id);
  return { status: response.status, ...body } as Json;
}
async function link(user: string) {
  const response = await partner(CLAIM_LINK as never, '/claim-link', { partner_user_id: user });
  const body = await read(response);
  return new URLSearchParams(new URL(body.url).hash.slice(1)).get('t')!;
}
const rows = async (sql: string, values: unknown[] = []) =>
  (await pool.query<Json>(sql, values)).rows;

beforeAll(async () => {
  vi.stubEnv('AGENT_DRIVE_PARTNERS', `freepi:${sha(secret)}`);
  vi.stubEnv('AGENT_DRIVE_PUBLIC_URL', origin);
  vi.stubEnv('AGENT_DRIVE_MCP_SECRET', randomBytes(32).toString('base64url'));
  vi.stubEnv('VERCEL', '1');
  for (const name of ['CONSOLE', 'PARTNER', 'API_KEY'])
    vi.stubEnv(`${name}_REQUESTS_PER_MINUTE`, '10000');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
});
afterAll(async () => {
  const ids = [...accounts];
  for (const table of [
    'sandbox_usage_events',
    'deletion_jobs',
    'audit_events',
    'device_authorizations',
  ])
    await pool.query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [ids]);
  for (const table of ['file_events', 'versions', 'files'])
    await pool.query(
      `DELETE FROM ${table} WHERE drive_id IN (SELECT id FROM drives WHERE account_id = ANY($1::uuid[]))`,
      [ids],
    );
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM oauth_clients WHERE id = ANY($1::uuid[])', [clients]);
  await pool.end();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function addFile(accountId: string, driveId: string, path: string, size: number) {
  const [agent] = await rows('SELECT id FROM agents WHERE account_id = $1 LIMIT 1', [accountId]);
  const id = randomUUID();
  const [file] = await rows('INSERT INTO files (drive_id, path) VALUES ($1, $2) RETURNING id', [
    driveId,
    path,
  ]);
  await rows(
    `INSERT INTO versions (id, file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
     VALUES ($1, $2, $3, $4, $5, 'wrapped', $6)`,
    [id, file!.id, driveId, `objects/${accountId}/${driveId}/${id}`, size, agent!.id],
  );
  await rows('UPDATE files SET current_version_id = $2 WHERE id = $1', [file!.id, id]);
  await rows(
    `INSERT INTO billing_egress_events (id, account_id, agent_id, drive_id, object_key, bytes_sent, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [`fuzz:${id}`, accountId, agent!.id, driveId, `objects/${accountId}/${driveId}/${id}`, size],
  );
}

describe('claims', () => {
  it('conserves every drive, key, share and usage record over random interleavings', async () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 12 * SCALE; seed += 1) {
      const r = random(seed);
      const partners = Array.from(
        { length: 1 + r.int(2) },
        () => `fz_${randomUUID().replaceAll('-', '')}`,
      );
      const logins = Array.from(
        { length: 1 + r.int(2) },
        () => `user_${randomUUID().replaceAll('-', '')}`,
      );
      const keys: { key: string; drive: string; partner: string }[] = [];
      const drives = new Set<string>();
      const tokens: string[] = [];
      for (const user of partners) {
        const made = await provision(user);
        drives.add(made.drive_id);
        keys.push({ key: made.api_key, drive: made.drive_id, partner: user });
        for (let n = r.int(3); n > 0; n -= 1)
          await addFile(made.account_id, made.drive_id, `/f${n}`, 1 + r.int(5000));
        if (r.chance(0.5))
          await rows(
            `INSERT INTO shares (id, account_id, drive_id, file_id, version_id, agent_id, expires_at)
             SELECT $1, $2, f.drive_id, f.id, f.current_version_id, v.agent_id, now() + interval '1 day'
               FROM files f JOIN versions v ON v.id = f.current_version_id WHERE f.drive_id = $3 LIMIT 1`,
            [randomUUID(), made.account_id, made.drive_id],
          );
        tokens.push(await link(user));
      }
      for (const user of logins) {
        if (r.chance(0.2)) continue;
        await login(user);
        if (r.chance(0.6)) {
          const made = await read(
            await consoleApi(user, 'POST', 'drives', { name: r.pick(['FreePi', 'freepi', 'x']) }),
          );
          drives.add(made.id ?? made.drive?.id);
        }
      }
      const totals = async () =>
        (
          await rows(
            `SELECT (SELECT count(*) FROM drives WHERE id = ANY($1)) AS drives,
                    (SELECT count(*) FROM versions WHERE drive_id = ANY($1)) AS versions,
                    (SELECT COALESCE(sum(ciphertext_size),0) FROM versions WHERE drive_id = ANY($1)) AS bytes,
                    (SELECT COALESCE(sum(e.bytes_sent),0) FROM billing_egress_events e JOIN drives d ON d.id = e.drive_id AND d.account_id = e.account_id WHERE d.id = ANY($1)) AS egress,
                    (SELECT count(*) FROM shares s JOIN drives d ON d.id = s.drive_id AND d.account_id = s.account_id WHERE d.id = ANY($1)) AS shares`,
            [[...drives]],
          )
        )[0];
      const before = await totals();
      const upload = async (k: { key: string; drive: string }) => {
        const response = await api(k.key, 'POST', `drives/${k.drive}/put`, {
          path: `/up-${randomUUID()}`,
          ciphertextSize: 9,
          wrappedKey: 'w',
        });
        return `upload:${response.status}`;
      };
      const actions = r.shuffle([
        ...tokens.flatMap((token) =>
          logins.flatMap((user) =>
            Array.from({ length: 1 + r.int(2) }, () => async () => {
              const { state } = await confirmClaim(token, user);
              return `claim:${state}:${tokens.indexOf(token)}`;
            }),
          ),
        ),
        ...r.some(partners).map((user) => async () => {
          const made = await provision(user);
          if (made.api_key) keys.push({ key: made.api_key, drive: made.drive_id, partner: user });
          return `provision:${made.status}:${made.created}`;
        }),
        ...r.some(partners).map((user) => async () => {
          tokens.push(await link(user));
          return 'link';
        }),
        ...r
          .some(keys)
          .map(
            (k) => async () =>
              r.chance(0.3) ? upload(k) : `who:${(await api(k.key, 'GET', 'whoami')).status}`,
          ),
        ...r.some(logins).map((user) => async () => {
          await login(user);
          return 'login';
        }),
      ]);
      const results = await Promise.all(
        actions.map((action) =>
          action().catch((error: Json) => `error:${error.code}:${error.message}`),
        ),
      );
      for (const result of results) {
        const k = result.replace(/(claim:\w+):\d+/u, '$1');
        seen[k] = (seen[k] ?? 0) + 1;
      }
      const at = `seed ${seed}: ${results.join(' ')}`;
      // A key request that authenticated before the merge names an account that is gone (404 or 500).
      expect(
        results.filter((x) => /^error|:5\d\d/u.test(x) && !/^(upload|who)/u.test(x)),
        at,
      ).toEqual([]);
      partners.forEach((_, n) =>
        expect(results.filter((x) => x === `claim:claimed:${n}`).length, at).toBeLessThanOrEqual(1),
      );
      expect(await totals(), at).toEqual(before);
      for (const user of partners) {
        const owned = await rows(
          `SELECT a.id, d.id AS drive FROM accounts a LEFT JOIN drives d ON d.id = a.partner_drive_id AND d.account_id = a.id
            WHERE a.external_partner = 'freepi' AND a.external_partner_user_id = $1`,
          [user],
        );
        expect(owned.length, at).toBe(1);
        expect(owned[0]!.drive, at).toBe(keys.find((k) => k.partner === user)!.drive);
        accounts.add(owned[0]!.id);
      }
      for (const k of keys) {
        const response = await api(k.key, 'GET', `drives/${k.drive}/list`);
        expect(response.status, `${at} key`).toBe(200);
      }
      const orphans = await rows(
        `SELECT 'key' AS kind FROM api_keys k JOIN agents g ON g.id = k.agent_id JOIN drives d ON d.id = ANY(k.drive_ids)
          WHERE d.id = ANY($1) AND (k.account_id <> d.account_id OR g.account_id <> k.account_id)
         UNION ALL SELECT 'intent' FROM upload_intents u JOIN drives d ON d.id = u.drive_id WHERE d.id = ANY($1) AND u.account_id <> d.account_id
         UNION ALL SELECT 'agent' FROM versions v JOIN drives d ON d.id = v.drive_id JOIN agents g ON g.id = v.agent_id WHERE d.id = ANY($1) AND g.account_id <> d.account_id`,
        [[...drives]],
      );
      expect(orphans, at).toEqual([]);
    }
    if (process.env.FUZZ_SCALE) console.info('claims', JSON.stringify(seen));
  });
});

describe('claims racing deletion', () => {
  it('never deletes a partner drive that the login did not claim', async () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 12 * SCALE; seed += 1) {
      const r = random(6000 + seed);
      const user = `user_${randomUUID().replaceAll('-', '')}`;
      const partnerUser = `fz_${randomUUID().replaceAll('-', '')}`;
      const made = await provision(partnerUser);
      const own = await login(user);
      const name = `d-${seed}`;
      if (r.chance(0.6)) await consoleApi(user, 'POST', 'drives', { name });
      const token = await link(partnerUser);
      const wait = () => new Promise((done) => setTimeout(done, r.int(12)));
      const [claim, deletion, again] = await Promise.all([
        wait().then(() =>
          confirmClaim(token, user).then(
            (x) => x.state,
            (error: Json) => `error:${error.code}`,
          ),
        ),
        wait().then(
          async () =>
            (await consoleApi(user, 'DELETE', 'account', { confirmation: 'DELETE MY ACCOUNT' }))
              .status,
        ),
        wait().then(() => provision(partnerUser)),
      ]);
      const at = `seed ${seed}: claim ${claim} deletion ${deletion} provision ${again.status}`;
      seen[`${claim} ${deletion} ${again.status}`] =
        (seen[`${claim} ${deletion} ${again.status}`] ?? 0) + 1;
      expect(
        ['claimed', 'expired', 'has_own', 'error:unauthorized', 'error:conflict'],
        at,
      ).toContain(claim);
      expect([202, 401, 404, 409], at).toContain(deletion);
      const [row] = await rows(
        `SELECT a.id, a.deleting_at, a.external_clerk_user_id AS login, d.id AS drive FROM drives d JOIN accounts a ON a.id = d.account_id WHERE d.id = $1`,
        [made.drive_id],
      );
      expect(row, at).toBeTruthy();
      accounts.add(row!.id);
      if (claim !== 'claimed') {
        expect(row!.deleting_at, at).toBeNull();
        expect(row!.login, at).toBeNull();
        expect((await api(made.api_key, 'GET', 'whoami')).status, at).toBe(200);
      } else expect(row!.login, at).toBe(user);
      void own;
    }
    if (process.env.FUZZ_SCALE) console.info('deletion', JSON.stringify(seen));
  });
});

describe('device logins', () => {
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url');
  const verification = createHash('sha256')
    .update(Buffer.from(publicKey, 'base64url'))
    .digest('hex')
    .slice(0, 16)
    .replace(/(.{4})(?=.)/gu, '$1 ');
  const blob = { ...SLOT_VECTOR.sealed };

  type Key = { token: string; drives: string[]; scopes: string[]; paths: string[]; live: boolean };
  const within = (child: Key, parent: Key) =>
    child.drives.every((d) => parent.drives.includes(d)) &&
    child.scopes.every((s) => parent.scopes.includes(s)) &&
    !child.scopes.includes('manage') &&
    (parent.paths.length === 0 ||
      (child.paths.length > 0 && child.paths.every((p) => withinWritePaths(parent.paths, p))));
  const who = async (token: string): Promise<Key | null> => {
    const response = await api(token, 'GET', 'whoami');
    if (response.status !== 200) return null;
    const me = await read(response);
    return { token, drives: me.driveIds, scopes: me.scopes, paths: me.writePaths, live: true };
  };

  it('never issues more than the approver, the offering key or the previous key held', async () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 8 * SCALE; seed += 1) {
      const r = random(1000 + seed);
      const user = `device_${randomUUID()}`;
      const account = await login(user);
      const names = ['alpha', 'beta'];
      const known: Key[] = [];
      const byName: Record<string, Key[]> = { alpha: [], beta: [] };
      for (let step = 0; step < 14; step += 1) {
        await rows('DELETE FROM device_console_limits WHERE account_id = $1', [account]);
        const at = `seed ${seed} step ${step}`;
        const name = r.pick(names);
        const previous = r.chance(0.6) && known.length ? r.pick(known) : undefined;
        const started = await read(
          await oauth('device_authorization', {
            client_name: name,
            machine: 'm',
            public_key: publicKey,
            ...(previous ? { bearer: previous.token, known_drive_ids: previous.drives } : {}),
          }),
        );
        expect(started.user_code, at).toBeTruthy();
        const code = started.user_code as string;
        // An offer by a delegate key, asking for a random part of everything.
        const granter = known.find((k) => k.live && k.scopes.includes('delegate'));
        let offered: { scopes: string[]; paths: string[]; drive: string; by: Key } | undefined;
        if (granter && r.chance(0.6)) {
          const every = [...new Set(known.flatMap((k) => k.drives))];
          const ask = {
            driveId: r.pick(every),
            scopes: [...new Set([r.pick(['read', 'write', 'delete', 'share']), 'read'])],
            writePaths: r.pick([[], ['/a'], ['/a/b'], ['/ab'], ['/a', '/z']]),
          };
          const response = await api(granter.token, 'POST', `device/${code}/grant`, {
            ...ask,
            sealedDriveKey: blob,
          });
          seen[`offer:${response.status}`] = (seen[`offer:${response.status}`] ?? 0) + 1;
          const child = {
            token: '',
            drives: [ask.driveId],
            scopes: ask.scopes,
            paths: ask.writePaths,
            live: true,
          };
          if (response.status === 200) {
            expect(within(child, granter), `${at} offer exceeds ${JSON.stringify(ask)}`).toBe(true);
            offered = {
              scopes: ask.scopes,
              paths: ask.writePaths,
              drive: ask.driveId,
              by: granter,
            };
          } else
            expect(response.status, `${at} ${await response.text()} ${JSON.stringify(ask)}`).toBe(
              403,
            );
        }
        const page = await read(await consoleApi(user, 'GET', `device/${code}`));
        const delegate = r.chance(0.3);
        const explicit = r.chance(0.3);
        // Between the page and the approval, or between the approval and the exchange, a key dies.
        const kill = async () => {
          const live = known.filter((k) => k.live);
          if (!live.length || !r.chance(0.25)) return;
          const victim = r.pick(live);
          const [row] = await rows('SELECT id FROM api_keys WHERE token_hash = $1', [
            sha(victim.token),
          ]);
          expect((await consoleApi(user, 'DELETE', `keys/${row!.id}`)).status, at).toBe(200);
          victim.live = false;
        };
        await kill();
        const body: Json = explicit
          ? {
              driveIds: r.some([...new Set(known.filter((k) => k.live).flatMap((k) => k.drives))]),
              scopes: [r.pick(['read', 'write'])],
              writePaths: r.pick([[], ['/q']]),
            }
          : { ...(delegate ? { delegate } : {}) };
        if (explicit && !body.driveIds.length) body.newDriveName = `n-${randomUUID()}`;
        const approved = await consoleApi(user, 'POST', `device/${code}/approve`, {
          ...body,
          offerRevision: page.offerRevision,
          deviceVerification: verification,
        });
        const receipt = await read(approved);
        seen[`approve:${approved.status}`] = (seen[`approve:${approved.status}`] ?? 0) + 1;
        expect(approved.status, `${at} ${JSON.stringify(receipt)}`).toBeLessThan(500);
        await kill();
        // A reconnect may replace the very key that made the offer, so look before the exchange.
        const offererLive = offered?.by.live;
        // Two pollers race for one code.
        const issued = await Promise.all(
          [0, 1].map(async () =>
            read(
              await oauth('token', {
                grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                device_code: started.device_code,
              }),
            ),
          ),
        );
        const tokens = issued.filter((x) => x.access_token);
        for (const x of issued)
          seen[`token:${x.error ?? 'ok'}`] = (seen[`token:${x.error ?? 'ok'}`] ?? 0) + 1;
        expect(tokens.length, at).toBeLessThanOrEqual(approved.status === 200 ? 1 : 0);
        for (const k of known) if (k.live) k.live = !!(await who(k.token));
        if (!tokens.length) continue;
        const key = (await who(tokens[0]!.access_token))!;
        expect(key, at).toBeTruthy();
        expect([...key.scopes].sort(), at).toEqual([...receipt.scopes].sort());
        expect(key.paths, at).toEqual(receipt.write_paths);
        expect(key.scopes, at).not.toContain('manage');
        expect(key.scopes.includes('delegate'), at).toBe(!explicit && delegate);
        if (previous?.live && !explicit && !offered && byName[name]!.includes(previous))
          expect.fail(`${at} the replaced key still works`);
        if (!explicit && offered) {
          expect(offererLive, `${at} issued from a revoked key`).toBe(true);
          expect(
            within({ ...key, scopes: key.scopes.filter((s) => s !== 'delegate') }, offered.by),
            at,
          ).toBe(true);
          expect(key.drives, at).toEqual([offered.drive]);
        }
        if (!explicit && !offered && previous && byName[name]!.includes(previous)) {
          const plain = previous.scopes.filter((s) => s !== 'delegate');
          if (receipt.created_drive === null)
            expect(
              key.scopes.filter((s) => s !== 'delegate').every((s) => plain.includes(s)) &&
                JSON.stringify(key.paths) === JSON.stringify(previous.paths),
              at,
            ).toBe(true);
        }
        known.push(key);
        byName[name]!.push(key);
        // A delegate key mints a child directly.
        if (key.scopes.includes('delegate')) {
          const every = [...new Set(known.flatMap((k) => k.drives))];
          for (let n = 0; n < 4; n += 1) {
            const ask = {
              driveIds: r.some(every),
              scopes: [r.pick(['read', 'write', 'delete', 'share', 'delegate', 'manage'])],
              writePaths: r.pick([[], ['/a'], ['/q'], ['/q/x'], ['/qq']]),
            };
            const response = await api(key.token, 'POST', 'keys', {
              ...ask,
              agentName: `c-${randomUUID()}`,
              label: 'c',
            });
            const allowed =
              !['delegate', 'manage'].includes(ask.scopes[0]!) &&
              within(
                {
                  token: '',
                  drives: ask.driveIds,
                  scopes: ask.scopes,
                  paths: ask.writePaths,
                  live: true,
                },
                key,
              );
            seen[`child:${response.status}`] = (seen[`child:${response.status}`] ?? 0) + 1;
            expect(response.status, `${at} ${JSON.stringify(ask)} by ${JSON.stringify(key)}`).toBe(
              allowed ? 201 : 403,
            );
          }
        }
      }
    }
    if (process.env.FUZZ_SCALE) console.info('device', JSON.stringify(seen));
  });
});

describe('authorization codes', () => {
  it('issues at most one live token per code under concurrent redemption and revocation', async () => {
    const seen: Record<string, number> = {};
    const user = `oauth_${randomUUID()}`;
    const account = await login(user);
    const redirect = 'https://claude.ai/api/mcp/auth_callback';
    const client = (
      await read(await oauth('register', { client_name: 'C', redirect_uris: [redirect] }))
    ).client_id;
    clients.push(client);
    const drive = (await read(await consoleApi(user, 'POST', 'drives', { name: 'mcp' }))).id;
    const driveKey = randomBytes(32).toString('base64url');
    const verifiers = Array.from({ length: 2 }, () => randomBytes(32).toString('base64url'));
    for (let seed = 1; seed <= 25 * SCALE; seed += 1) {
      const r = random(2000 + seed);
      await rows('DELETE FROM device_console_limits WHERE account_id = $1', [account]);
      const verifier = verifiers[0]!;
      const params = {
        client_id: client,
        redirect_uri: redirect,
        response_type: 'code',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state: 's',
        resource: `${origin}/mcp`,
        scope: 'drive',
      };
      const approved = await read(
        await consoleApi(user, 'POST', 'oauth/approve', { params, driveId: drive, driveKey }),
      );
      expect(approved.redirectUrl, JSON.stringify(approved)).toBeTruthy();
      const code = new URL(approved.redirectUrl).searchParams.get('code')!;
      const [agent] = await rows('SELECT agent_id FROM oauth_codes WHERE code_hash = $1', [
        sha(code),
      ]);
      const redeem =
        (over: Json = {}) =>
        async () => {
          const body = await read(
            await oauth(
              'token',
              {
                grant_type: 'authorization_code',
                code,
                client_id: client,
                redirect_uri: redirect,
                code_verifier: verifier,
                resource: `${origin}/mcp`,
                ...over,
              },
              true,
            ),
          );
          return body.access_token ? `token:${body.access_token}` : `refused:${body.error}`;
        };
      let revoked = false;
      const bad = r.pick([
        { code_verifier: verifiers[1] },
        { redirect_uri: `${redirect}/` },
        { client_id: randomUUID() },
      ]);
      const actions = r.shuffle([
        ...Array.from({ length: 1 + r.int(3) }, () => redeem()),
        ...(r.chance(0.3) ? [redeem(bad)] : []),
        ...(r.chance(0.4)
          ? [
              async () => {
                revoked = true;
                return `revoke:${(await consoleApi(user, 'POST', `agents/${agent!.agent_id}/revoke`, {})).status}`;
              },
            ]
          : []),
      ]);
      const results = await Promise.all(actions.map((action) => action()));
      const at = `seed ${seed}: ${results.map((x) => x.slice(0, 22)).join(' ')}`;
      for (const x of results)
        seen[x.replace(/token:.*/u, 'token')] = (seen[x.replace(/token:.*/u, 'token')] ?? 0) + 1;
      const tokens = results.filter((x) => x.startsWith('token:'));
      expect(tokens.length, at).toBeLessThanOrEqual(1);
      expect(
        results.filter((x) => x.includes('server_error')),
        at,
      ).toEqual([]);
      if (!tokens.length) continue;
      const status = (await api(tokens[0]!.slice(6), 'GET', 'whoami')).status;
      const redemptions = actions.length - (revoked ? 1 : 0);
      if (revoked) expect(status, at).toBe(401);
      // The one redemption works; any second use of the code after it revokes what it issued.
      else if (redemptions === 1) expect(status, at).toBe(200);
      const replay = await redeem()();
      expect(replay, at).toBe('refused:invalid_grant');
      expect((await api(tokens[0]!.slice(6), 'GET', 'whoami')).status, at).toBe(401);
    }
    if (process.env.FUZZ_SCALE) console.info('oauth', JSON.stringify(seen));
  });
});

describe('expiry', () => {
  it('refuses a claim link or code from its expiry on, also when that passes in a lock wait', async () => {
    const redirect = 'https://claude.ai/api/mcp/auth_callback';
    const client = (
      await read(await oauth('register', { client_name: 'E', redirect_uris: [redirect] }))
    ).client_id;
    clients.push(client);
    const verifier = randomBytes(32).toString('base64url');
    for (const kind of ['claim', 'code'] as const)
      for (const when of ['before', 'at', 'waiting'] as const) {
        const user = `expiry_${randomUUID()}`;
        let account: string;
        let secretHash: string;
        let use: () => Promise<boolean>;
        if (kind === 'claim') {
          const partnerUser = `fz_${randomUUID().replaceAll('-', '')}`;
          account = (await provision(partnerUser)).account_id;
          const token = await link(partnerUser);
          secretHash = sha(token);
          use = async () => (await confirmClaim(token, user)).state === 'claimed';
        } else {
          account = await login(user);
          const params = {
            client_id: client,
            redirect_uri: redirect,
            response_type: 'code',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256',
            state: 's',
            resource: `${origin}/mcp`,
            scope: 'drive',
          };
          const driveKey = randomBytes(32).toString('base64url');
          const approved = await read(
            await consoleApi(user, 'POST', 'oauth/approve', {
              params,
              newDriveName: 'e',
              driveKey,
            }),
          );
          const code = new URL(approved.redirectUrl).searchParams.get('code')!;
          secretHash = sha(code);
          use = async () =>
            !!(
              await read(
                await oauth(
                  'token',
                  {
                    grant_type: 'authorization_code',
                    code,
                    client_id: client,
                    redirect_uri: redirect,
                    code_verifier: verifier,
                    resource: `${origin}/mcp`,
                  },
                  true,
                ),
              )
            ).access_token;
        }
        const [table, column] =
          kind === 'claim' ? ['partner_claim_links', 'token_hash'] : ['oauth_codes', 'code_hash'];
        const wait = { before: 5000, at: 0, waiting: 150 }[when];
        const lock = await pool.connect();
        await lock.query('BEGIN');
        if (when === 'waiting')
          await lock.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [account]);
        const changed = await pool.query(
          `UPDATE ${table} SET expires_at = clock_timestamp() + $2 * interval '1 millisecond' WHERE ${column} = $1`,
          [secretHash, wait],
        );
        expect(changed.rowCount).toBe(1);
        const used = use();
        if (when === 'waiting') await lock.query('SELECT pg_sleep(0.3)');
        await lock.query('COMMIT');
        lock.release();
        expect(await used, `${kind} ${when}`).toBe(when === 'before');
      }
  });
});

describe('partner keys', () => {
  it('keeps each partner user apart and at most the allowed number of live keys', async () => {
    for (let seed = 1; seed <= 3 * SCALE; seed += 1) {
      const r = random(3000 + seed);
      const users = Array.from({ length: 3 }, () => `fz_${randomUUID().replaceAll('-', '')}`);
      const made: Json[] = [];
      await Promise.all(
        Array.from({ length: 24 }, async (_, n) => {
          const user = n < 13 ? users[0]! : r.pick(users);
          if (r.chance(0.15))
            await partner(REVOKE_ALL as never, '/revoke', { partner_user_id: user });
          else made.push({ user, ...(await provision(user)) });
        }),
      );
      const at = `seed ${seed}`;
      expect(
        made.every((m) => m.status === 200),
        `${at} ${JSON.stringify(made.map((m) => [m.status, m.error]))}`,
      ).toBe(true);
      for (const user of users) {
        const mine = made.filter((m) => m.user === user);
        if (!mine.length) continue;
        expect(new Set(mine.map((m) => `${m.account_id} ${m.drive_id}`)).size, at).toBe(1);
        expect(mine.filter((m) => m.created).length, at).toBe(1);
        const live = await rows(
          "SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1 AND partner = 'freepi' AND revoked_at IS NULL",
          [mine[0]!.account_id],
        );
        expect(live[0]!.n, at).toBeLessThanOrEqual(10);
        for (const other of made.filter((m) => m.user !== user).slice(0, 2))
          for (const path of ['list', 'recent', 'trash'].map(
            (x) => `drives/${other.drive_id}/${x}`,
          ))
            expect([401, 403, 404], at).toContain(
              (await api(mine[0]!.api_key, 'GET', path)).status,
            );
      }
    }
  });
});

describe('sandbox time', () => {
  it('adds up to the whole-second duration however it is checkpointed, month by month', async () => {
    // Pure split first: exact boundaries, one millisecond either side.
    for (let seed = 1; seed <= 400; seed += 1) {
      const r = random(4000 + seed);
      const month = Date.UTC(2026, r.int(14), 1);
      const near = () => month + r.pick([-1, 0, 1, -1000, 999, 1000, -999, r.int(4e9) - 2e9]);
      const [a, b] = [near(), near()].sort((x, y) => x - y) as [number, number];
      const parts = splitSandboxUsage(new Date(a), new Date(b));
      const at = `seed ${seed} ${new Date(a).toISOString()} ${new Date(b).toISOString()}`;
      expect(
        parts.reduce((n, p) => n + p.billableSeconds, 0),
        at,
      ).toBe(Math.floor(b / 1000) - Math.floor(a / 1000));
      for (const p of parts) {
        expect(p.startedAt.toISOString().slice(0, 7), at).toBe(p.periodMonth);
        expect(new Date(p.endedAt.getTime() - 1).toISOString().slice(0, 7), at).toBe(p.periodMonth);
        expect(p.billableSeconds, at).toBeGreaterThanOrEqual(0);
      }
    }
    const accountId = await login(`sbx_${randomUUID()}`);
    for (let seed = 1; seed <= 6 * SCALE; seed += 1) {
      const r = random(5000 + seed);
      const id = randomUUID();
      const start = Date.UTC(2026, 3 + r.int(3), 1) - r.int(3e6);
      let clock = start;
      await withTransaction((c) =>
        startUsage(c, { id, account_id: accountId } as SandboxRow, new Date(start)),
      );
      let last = start;
      for (let n = 0; n < 12; n += 1) {
        clock += r.pick([0, 1, 999, 60_000, 3.6e6, -5000, 2.7e9]);
        last = Math.max(last, clock);
        await withTransaction((c) => checkpointUsage(c, id, new Date(clock), n === 11));
      }
      const usage = await rows('SELECT * FROM sandbox_usage_events WHERE sandbox_id = $1', [id]);
      const expected: Record<string, number> = {};
      for (const p of splitSandboxUsage(new Date(start), new Date(last)))
        expected[p.periodMonth] = (expected[p.periodMonth] ?? 0) + p.billableSeconds;
      const actual: Record<string, number> = {};
      for (const u of usage)
        actual[u.period_month] = (actual[u.period_month] ?? 0) + Number(u.billable_seconds);
      expect(actual, `seed ${seed}`).toEqual(expected);
      expect(
        usage.every((u) => u.ended_at),
        `seed ${seed}`,
      ).toBe(true);
    }
  });
});
