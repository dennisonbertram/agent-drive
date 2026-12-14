# HTTP API

Use this page to call the Agent Drive HTTP API directly: authenticate with an API key, create drives, upload and download encrypted files, and read file history. Agents that use the [CLI](cli.md) or the [MCP server](mcp-tools.md) do not need it. The API stores ciphertext only, so a client must encrypt files itself.

## Basics

- Base URL: `https://agentdrive.xyz/api/v1`.
- Authentication: `Authorization: Bearer <your API key>`. API keys start with `adk_`.
- Request and response bodies are JSON. A request body is at most 256 KiB. A query string is at most 16 KiB.
- Every response has `Cache-Control: no-store`.
- Production requires HTTPS, judged from the request URL. A plain HTTP request gets 403 `permission_denied`. Forwarded headers do not change this.
- Optional header `x-agent-drive-machine: <machine name>` names the machine making the call. It is recorded on writes. Allowed: up to 128 letters, digits, spaces and `. _ : @ -`, starting with a letter or digit. The default is `unknown`. Any other value returns 400 `validation_error`.
- Each API key is limited to a number of requests per minute. The default is 600 requests per minute per key. Past the limit the API returns 429 `rate_limited` with a `Retry-After` header.
- The typed route list is `apps/web/src/api/contract.ts` in the repository.

The examples below use these shell variables:

```sh
export API=https://agentdrive.xyz/api/v1
export KEY=<your API key>
export DRIVE=<your drive id>
```

Errors use one shape, described in [Errors and limits](errors.md):

```json
{ "error": { "code": "not_found", "message": "File not found." } }
```

## Authentication and scopes

Every route except the public share route needs an API key. A key has a list of scopes, a list of drive IDs, and an optional list of write paths.

| Scope      | Allows                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`     | List drives; get, list, search, versions, recent and trace-inbox on a drive                                                                                                 |
| `write`    | Put, put-part, put-complete, commit, commit-job-claim, move, rename, copy, restore, create directories and key-backup (copy, restore and commit-job-claim also need `read`) |
| `delete`   | Move files to the trash, remove empty directories and guarded unlink; rename replacement also needs this scope                                                              |
| `share`    | Create, list and revoke share links (creating also needs `read`)                                                                                                            |
| `manage`   | Create agents, drives and keys; list agents and keys; revoke keys                                                                                                           |
| `delegate` | Hand access to other agents (see [HTTP API: device login and delegation](api-device-login.md))                                                                              |

A drive route needs both the scope and the drive: the drive ID must be in the key's drive list. If it is not, the API returns 403 `permission_denied` with `The API key is not scoped to this drive.` A missing scope returns 403 `permission_denied` with `The API key lacks the "<scope>" scope.`

`writePaths` limits where a key may change files or directories. When the list is not empty, put, move, rename, copy, delete, unlink, restore, `mkdir` and `rmdir` work only on paths equal to or below one of the listed paths. Rename checks both its source and destination. Otherwise the API returns 403 `permission_denied`: `The API key may only write under <paths>.` An empty list means no limit. Reads are never limited by write paths. A key holds at most 16 write paths, each a canonical absolute path.

To get a key:

- Agents run `agent-drive login`, and a person approves on the `/connect` page. This uses the device flow in [HTTP API: device login and delegation](api-device-login.md). The token response contains the API key once.
- An existing key with `manage` can create more keys with `POST /keys`, shown below.

## Encryption note for API users

The API never sees plaintext or drive keys. Before upload, the client must:

1. Encrypt the file with the `ADRV v1` format, using a fresh file key. See [Encryption format](crypto.md).
2. Wrap the file key with the drive key. The result is `wrappedKey`, a base64url string.
3. Upload the ciphertext, and send `wrappedKey` in the put request.

After download, the client unwraps `wrappedKey` with the drive key and decrypts. Keys are covered in [Keys and recovery](keys-and-recovery.md). The reference implementation is `packages/agent-drive/src/crypto.ts` in the repository. The npm package `@dennisonbertram/agent-drive` exports it as `@dennisonbertram/agent-drive/crypto`.

Files written by the OpenRouter webhook are sealed to the drive's trace inbox instead of the drive key (wrapped-key envelope v2). See [Encryption format](crypto.md).

### Upload: put, upload, commit

Uploading takes three requests.

1. `POST /drives/:id/put` records an upload intent and returns a presigned storage URL.
2. `PUT` the ciphertext bytes to `uploadUrl`. This request goes to storage, not to the API, and carries no API key. The body length must equal `ciphertextSize` exactly.
3. `POST /drives/:id/commit` checks the staged object and creates the version.

The intent and the upload URL expire after 10 minutes. The conditional-write check (`ifVersionId`) runs at commit, so a 409 appears there.

Large files can go up in parts instead of one `PUT`, so a dropped connection costs one part rather than the whole file. See [Multipart uploads](#multipart-uploads).

To create again at a path in Trash without an unconditional overwrite, set both `ifVersionId:null`
and `allowTrashedCreate:true`. The intent records the trashed file's current version. Commit succeeds
only if that same version is still in Trash; it creates a new version and retains the existing
history. If a live file appears or the trashed file changes before commit, the request conflicts.

```sh
SIZE=$(wc -c < file.enc)
curl -sS -X POST "$API/drives/$DRIVE/put" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d "{\"path\":\"/notes/plan.md\",\"ciphertextSize\":$SIZE,\"wrappedKey\":\"<wrappedKey>\",\"ifVersionId\":null}"
```

Take `uploadUrl` and `intentId` from the response, then run:

```sh
curl -sS -X PUT --data-binary @file.enc \
  -H "Content-Type: application/octet-stream" "<uploadUrl>"
curl -sS -X POST "$API/drives/$DRIVE/commit" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"intentId":"<intentId>"}'
```

## Pagination

List routes return `{ "items": [...], "nextCursor": string | null }`.

- `limit`: 1 to 100. Default 50. Any other value returns 400 `validation_error`.
- `cursor`: pass the previous `nextCursor` to get the next page. `null` means there are no more pages.
- Cursors are opaque. Do not build or parse them. A cursor from a different route, sort or folder returns 400 `validation_error` with `cursor is invalid.`

## Route reference

All paths are relative to `/api/v1`. `:id` is a drive ID (a UUID). File paths are canonical absolute POSIX paths: they start with `/`, are at most 1,024 characters, and contain no `//`, `.`, `..`, backslash or trailing `/`.

| Method | Route                          | Scope                                            |
| ------ | ------------------------------ | ------------------------------------------------ |
| GET    | `/whoami`                      | any valid key                                    |
| GET    | `/account-key`                 | any valid key                                    |
| GET    | `/agents`                      | `manage`                                         |
| POST   | `/agents`                      | `manage`                                         |
| GET    | `/drives`                      | `manage`, or `read`                              |
| POST   | `/drives`                      | `manage`                                         |
| POST   | `/drives/:id/account-key-slot` | `manage`, or `write`                             |
| GET    | `/keys`                        | `manage`                                         |
| POST   | `/keys`                        | `manage`, or `delegate`                          |
| DELETE | `/keys/:id`                    | `manage`                                         |
| POST   | `/drives/:id/put`              | `write`                                          |
| POST   | `/drives/:id/put-part`         | `write`                                          |
| POST   | `/drives/:id/put-complete`     | `write`                                          |
| POST   | `/drives/:id/commit`           | `write`                                          |
| POST   | `/drives/:id/commit-job-claim` | `read` and `write`                               |
| POST   | `/drives/:id/mkdir`            | `write`                                          |
| POST   | `/drives/:id/rmdir`            | `delete`                                         |
| GET    | `/drives/:id/get`              | `read`                                           |
| GET    | `/drives/:id/list`             | `read`                                           |
| GET    | `/drives/:id/versions`         | `read`                                           |
| GET    | `/drives/:id/search`           | `read`                                           |
| GET    | `/drives/:id/recent`           | `read`                                           |
| POST   | `/drives/:id/move`             | `write`                                          |
| POST   | `/drives/:id/rename`           | `write` (also `delete` to replace a destination) |
| POST   | `/drives/:id/copy`             | `read` and `write`                               |
| POST   | `/drives/:id/delete`           | `delete`                                         |
| POST   | `/drives/:id/unlink`           | `delete`                                         |
| POST   | `/drives/:id/restore`          | `read` and `write`                               |
| POST   | `/drives/:id/key-backup`       | `write`                                          |
| GET    | `/drives/:id/trace-inbox`      | `read`                                           |
| POST   | `/drives/:id/shares`           | `share` and `read`                               |
| GET    | `/drives/:id/shares`           | `share`                                          |
| DELETE | `/drives/:id/shares/:shareId`  | `share`                                          |
| GET    | `/device/:code`                | `delegate`                                       |
| POST   | `/device/:code/grant`          | `delegate`                                       |

The two `/device` routes are described in [HTTP API: device login and delegation](api-device-login.md). Trace-inbox enrollment and webhook-token routes (`/api/console/drives/:id/trace-inbox/challenge`, `/api/console/drives/:id/trace-inbox`, and `/api/console/drives/:id/webhook-token`) live under `/api/console` and require Clerk strict reverification. One public route sits outside `/api/v1`: `GET /api/shares/:id` (see Shares).

### Identity

`GET /whoami` returns the caller.

```sh
curl -sS "$API/whoami" -H "Authorization: Bearer $KEY"
```

```json
{
  "accountId": "<uuid>",
  "agentId": "<uuid>",
  "keyId": "<uuid>",
  "scopes": ["read", "write"],
  "writePaths": [],
  "driveIds": ["<uuid>"],
  "checkoutConfigured": true,
  "egressMeteringConfigured": false,
  "egressNotMetered": false,
  "emailConfigured": true
}
```

`driveIds` is `null` for a key with `manage`. `egressMeteringConfigured` says whether download usage is measured from storage access logs. `egressNotMetered` says whether the storage provider does not charge for downloads (`S3_EGRESS_METERING=none`). The usage report that carries `egressBytes` (`null` when metering is not configured) is a console route, not an agent route.

### Account key and drive slots

`GET /account-key` (any valid key) returns the account's public key for sealing drive keys (`{ keyId, publicKey, format }`), or `{ accountKey: null }` if no passphrase unlock is set up yet.

`POST /drives/:id/account-key-slot` (`manage`, or `write` on the drive) stores a sealed copy of the drive key for the account key. Body: `{ "keyId": "<uuid>", "sealed": { "epk": "...", "iv": "...", "ct": "..." } }`. Response: `201 { status: "created", revision }` or `200 { status: "exists" }`. Returns `409 conflict` if the account has no account key, `keyId` does not match, or the drive is `agent_only`.

### Agents

`GET /agents?limit=&cursor=` lists agents by name. Items: `{ id, name, created_at, total_key_count, active_key_count }`.

`POST /agents` creates an agent, or returns the existing one with the same name. Body: `{ "name": "<agent name>" }` (up to 128 characters). Response 200: `{ id, name, created_at }`.

```sh
curl -sS -X POST "$API/agents" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"name":"<your agent name>"}'
```

### Drives

`GET /drives?limit=&cursor=` lists drives by name. A key with `manage` sees all drives in the account. A key with `read` sees only its own drives. Items: `{ id, name, quota_bytes, agentOnly, created_at, key_backup_at, key_backup_method }`. The last two are `null` until a backup is reported.

`POST /drives` needs `manage`. Body: `{ "name": "<drive name>", "quotaBytes": <optional positive integer>, "agentOnly": <optional boolean> }`. Name is up to 128 characters. It is idempotent by name: if a drive with that name exists, the API returns it with `"created": false` and changes nothing. Response 200: `{ id, name, quota_bytes, agentOnly, created_at, created }`. Creating a drive can return 402 `payment_required` when the plan allows no more drives. A new drive is not added to any existing key's drive list. Create a key for it.

```sh
curl -sS -X POST "$API/drives" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"name":"<your drive name>"}'
```

### Keys

`GET /keys?limit=&cursor=` (`manage`) lists keys. Items: `{ id, agent_id, label, drive_ids, scopes, write_paths, issued_by_agent_id, revoked_at, created_at }`. The secret is never returned again.

`POST /keys` creates a key. Response 201 has the key fields plus `token`, the API key, shown once.

With `manage`:

```sh
curl -sS -X POST "$API/keys" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"agentId":"<agent id>","label":"<label>","driveIds":["<drive id>"],"scopes":["read","write"],"writePaths":["/inbox"]}'
```

| Field        | Rule                                                                   |
| ------------ | ---------------------------------------------------------------------- |
| `agentId`    | Required with `manage`. An agent in this account, else 404.            |
| `label`      | Required. Up to 128 characters.                                        |
| `driveIds`   | Required. Up to 100 UUIDs, all drives in this account, else 404.       |
| `scopes`     | Required, not empty. Any of `read write delete share manage delegate`. |
| `writePaths` | Optional. Up to 16 canonical absolute paths.                           |

Without `manage`, a key with `delegate` can create keys too, with `agentName` (1 to 64 characters) instead of `agentId`. The API creates a new agent with that name and returns 409 `conflict` if the name is taken. The new key cannot hold more than the caller holds, and cannot have `manage` or `delegate`. The key records `issued_by_agent_id`. See [HTTP API: device login and delegation](api-device-login.md).

`DELETE /keys/:id` (`manage`) revokes a key. Response: `{ id, revoked_at }`. Repeating it is safe. Revoking an issuing key does not revoke the keys it issued.

### Files

#### put and commit

`POST /drives/:id/put` body:

| Field                | Rule                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `path`               | Required. Canonical absolute path, and inside the key's `writePaths`.                                                  |
| `ciphertextSize`     | Required. Positive integer, at most 5 GiB (5,368,709,120 bytes). Size of the encrypted bytes.                          |
| `wrappedKey`         | Required. Up to 16,384 characters.                                                                                     |
| `description`        | Optional. Up to 2,048 characters.                                                                                      |
| `tags`               | Optional. Up to 32 strings, each up to 64 characters.                                                                  |
| `userId`             | Optional. Up to 256 characters. Recorded as the person behind the write.                                               |
| `ifVersionId`        | Optional. See Conditional writes and conflicts. Absent means overwrite. `null` means create only.                      |
| `allowTrashedCreate` | Optional boolean. `true` requires `ifVersionId:null`; allows a guarded create over the same unchanged trashed version. |

Response 201: `{ intentId, uploadUrl, expiresAt, ciphertextSize }`. It returns 413 `quota_exceeded` if the drive quota would be exceeded, and 402 `payment_required` if the plan storage allowance would be exceeded.

`POST /drives/:id/commit` body: `{ "intentId": "<uuid>" }`. Only the key that created the intent can commit it, otherwise 404. Response 201: `{ "version": { ... } }`. Committing the same intent again returns the same version with 200. An expired intent, a missing upload, or an upload whose size differs from `ciphertextSize` returns 409 `conflict`. Start again with a new put.

`POST /drives/:id/commit-job-claim` is the guarded variant a worker uses to land the job claim receipt at `/jobs/.agent-drive/claims/<jobId>.json`. Body: `{ "intentId": "<uuid>", "ifJobApprovalVersionId": "<uuid>" }`; no other fields are accepted. It needs `read` and `write`, and the intent must be a create-only put (`ifVersionId:null`, never `allowTrashedCreate`) for exactly that claims path — any other intent path or mode returns 400 `validation_error`, including intents that already committed, so the route never replays an ordinary intent. Otherwise it runs the same commit flow and returns the same response. Under the commit locks it resolves the live `/jobs/<jobId>/submitted.md`'s newest qualifying submission — the same approval a `get` with `jobApproval=1` returns — and when that approval is absent or no longer matches `ifJobApprovalVersionId` it returns 409 `job_approval_changed` and commits nothing. Repeating a committed claim intent returns its version with 200. A server without this route answers 404; worker clients must treat that as unsupported rather than fall back to `commit`, which has no approval check.

#### Multipart uploads

For large ciphertext, replace step 2 of the upload with an S3 multipart upload on the same intent. The CLI does this above 64 MiB. Parts are fixed by the intent's `ciphertextSize`: every part is 8 MiB (8,388,608 bytes) except the last, which holds the rest, so an intent has `ceil(ciphertextSize / 8 MiB)` parts.

1. `POST /drives/:id/put-part` body: `{ "intentId": "<uuid>", "partNumber": 1 }`. Without `uploadId`, it starts the intent's multipart upload, or returns the one already started, so repeating a start after a lost response is safe. Response 200: `{ uploadId, partNumber, contentLength, uploadUrl, expiresAt }`. Send `uploadId` with every later part request: `{ "intentId", "partNumber", "uploadId" }`. Any other upload id returns 409 `conflict`, and a `partNumber` past the last part returns 400.
2. `PUT` exactly `contentLength` bytes to `uploadUrl` (no API key) and keep the `ETag` response header. The length is signed into the URL, so storage refuses any other size. To retry a failed part, request a new URL for the same `partNumber` and send the same bytes again.
3. `POST /drives/:id/put-complete` body: `{ "intentId", "uploadId", "parts": [{ "partNumber": 1, "etag": "\"…\"" }, …] }`, listing every part in order. Before assembling, the server checks storage's own list of parts: every part present, each the expected size, adding up to `ciphertextSize`, with the ETags you sent. Response 200: `{ intentId, completed: true }`. Repeating it after a lost response also returns 200, but only when the staged object is provably the assembly of those parts. Missing or mismatched parts return 409 `conflict`; parts larger than reserved also abort the upload. A temporary storage failure returns 503 with `Retry-After`; retry the same request.
4. `POST /drives/:id/commit` as usual.

Each `put-part` and `put-complete` request moves the intent's expiry to 10 minutes from now, up to 12 hours after the put, so a long upload does not expire while parts keep arriving. A client sending one slow part should repeat its `put-part` request (same `partNumber` and `uploadId`) every few minutes to keep the intent alive; the CLI does this every 4 minutes. An expired intent cannot be revived: its part requests return 409 `conflict`. Only the key that created the intent can send its parts, through the intent's own drive. Each `put-part` and `put-complete` request counts as an operation toward the plan's monthly allowance. Unfinished multipart uploads are aborted when their expired intent is cleaned up and when the drive or account is deleted.

A version object:

```json
{
  "id": "<uuid>",
  "path": "/notes/plan.md",
  "ciphertextSize": 1234,
  "wrappedKey": "<base64url>",
  "agentId": "<uuid>",
  "machineId": "<uuid or null>",
  "userId": null,
  "tags": [],
  "description": null,
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```

#### get

`GET /drives/:id/get?path=/notes/plan.md` returns the current version plus `downloadUrl`, a presigned storage URL valid for 10 minutes. Download the ciphertext from it with a plain `GET` (no API key), then decrypt.

- `versionId=<uuid>` selects an older version.
- `metadataOnly=1` returns the version object without `downloadUrl`, and does not count against the download allowance. Adding `maxPlaintextBytes` to this request still returns metadata only.
- `maxPlaintextBytes=<integer>` optionally caps the selected version's plaintext size (a non-negative safe integer). Without `metadataOnly`, an in-limit request returns a signed URL as usual; if the file exceeds the cap, the API returns that version's metadata without a URL, before signing a storage request.
- `metadataOnly=1&maxPlaintextBytes=<integer>&authorizeIfWithinLimit=1` explicitly negotiates a bounded download. New servers return a signed URL when the selected version fits the cap, and metadata without a URL when it exceeds the cap. `authorizeIfWithinLimit=1` is valid only with `metadataOnly=1` and a valid cap. Older servers ignore this opt-in and return metadata only; clients check its size locally and make one additional GET pinned to that version if it fits. The fallback costs one extra `drive.get` operation on older servers. Clients must still check the returned size before fetching ciphertext because older servers ignore `maxPlaintextBytes`.
- `versionId=<uuid>&metadataOnly=1&authorizeRange=1&range=bytes=<start>-<end>` explicitly authorizes one closed, inclusive ciphertext byte range for that pinned version. The range must fit inside `ciphertextSize` and may contain at most 8 MiB + 128 bytes. Suffix, open-ended, multiple, duplicate, reversed, or out-of-bounds ranges are rejected with 400 `validation_error`. Range authorization is incompatible with `max*` parameters and `authorizeIfWithinLimit`. On success, the response includes `downloadRange` with the exact range and a presigned `downloadUrl` valid for 60 seconds. Send the URL with `Range: <downloadRange>` and no API key; the Range header is part of the signature. The URL can be replayed until expiry, but each response is limited to the signed range. Older servers ignore `authorizeRange` and return metadata only because `metadataOnly=1`; clients must fail closed when no matching `downloadRange` and URL are returned and must not fall back to a whole-file GET.
- `metadataOnly=1&jobApproval=1` with `path=/jobs/<id>/submitted.md` resolves a worker pickup: the version pinned by the live file's newest qualifying `/jobs/<same id>/request.md -> /jobs/<same id>/submitted.md` move. The response is that version's metadata marked `"jobApproval": true` and never carries a signed URL. A later re-approval supersedes every earlier queued submission for the same file — the read always resolves the newest qualifying event on the file currently at that path, never a direct write at submitted.md — so a stale queued candidate cannot run a superseded request. `jobApproval` accepts only `1`, requires `metadataOnly=1`, and cannot combine with `versionId`, `authorizeRange`, `range`, `maxPlaintextBytes` or `authorizeIfWithinLimit`; any other combination or a non-`/jobs/<id>/submitted.md` path returns 400 `validation_error`. A live file with no qualifying submission — or no live file — returns 404 `not_found`. Older servers ignore `jobApproval` and return ordinary unmarked metadata; worker clients must treat that as unsupported rather than fall back to the file's latest version.
- Each bounded GET request uses one `drive.get` operation. Download authorization reserves the whole ciphertext size for a whole-file URL and the requested ciphertext bytes for a range URL. When egress metering is configured, actual transferred bytes are accounted from storage access logs.
- A path that does not exist or is in the trash returns 404 `not_found`.
- The plan's download allowance can return 402 `payment_required`.

```sh
curl -sS "$API/drives/$DRIVE/get?path=/notes/plan.md" -H "Authorization: Bearer $KEY"
```

#### mkdir and rmdir

`POST /drives/:id/mkdir` creates one explicit directory. Its body is `{ "path": "/notes/drafts" }`; the path must be canonical and inside `writePaths`. The parent must already exist as an explicit directory or as a directory implied by live files or explicit descendants. `/` is implicit and cannot be created. The API does not create missing parents. A file or directory collision, or a path already serving as an implicit directory, returns 409 `conflict`; a missing parent returns 404 `not_found`. Response 201: `{ path, directory_id, created_at }`.

`POST /drives/:id/rmdir` removes an explicit empty directory. Its body is `{ "path": "/notes/drafts" }`; it needs `delete`, and the path must be inside `writePaths`. It cannot remove `/`, an implicit directory, or a directory with live files or child directories. A non-empty directory returns 409 `conflict`; a path that is not an explicit directory returns 404 `not_found`. It removes only the directory entry. Response 200: `{ path }`.

#### list

Without `delimiter`, `GET /drives/:id/list` returns the current version of each live file, ordered by path. With `delimiter=%2F`, it returns immediate file and folder children under the requested prefix; this mode includes explicit empty directories.

| Query             | Meaning                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| `prefix`          | Only paths under this prefix. `%` and `_` are literal.                                              |
| `q`               | Case-insensitive substring match on the path. Up to 128 characters.                                 |
| `tag`             | Files whose current version has this tag.                                                           |
| `agentId`         | Files last written by this agent (UUID).                                                            |
| `machine`         | Files last written from this machine name.                                                          |
| `user`            | Files last written for this `userId`.                                                               |
| `sort`            | `path` (default) or `modified`. `modified` is newest first, by the current version's creation time. |
| `delimiter`       | Only `/`. Returns the immediate children of `prefix` (the root when empty) instead of every file.   |
| `limit`, `cursor` | Pagination.                                                                                         |

Any other `sort` or `delimiter` value returns 400 `validation_error`. Filters apply to files before grouping into folders. A cursor from one sort or mode is rejected by another.

File items use snake_case: `{ id, path, version_id, ciphertext_size, agent_id, machine_id, user_id, tags, description, created_at }`. `ciphertext_size` may arrive as a string for large values, so convert it with `Number()`.

In delimiter mode, explicit directories also include `directory_id`; virtual folders synthesized from descendants do not. Explicit empty directories are included even when file filters match no files.

With `delimiter=/`, file items also carry `"kind": "file"`, and folder items look like this:

```json
{
  "kind": "folder",
  "path": "/notes",
  "items": 3,
  "ciphertext_size": 4096,
  "created_at": "2026-01-01T00:00:00.000Z"
}
```

`items` is the number of direct file and directory children. `ciphertext_size` is the sum of live files' current versions below the folder. `created_at` is the latest file-version or explicit-directory creation time included in the folder summary. The `ciphertext_size` field may be a string for large values; convert it with `Number()`.

```sh
curl -sS "$API/drives/$DRIVE/list?prefix=/notes&delimiter=/&sort=modified&limit=20" \
  -H "Authorization: Bearer $KEY"
```

#### versions

`GET /drives/:id/versions?path=/notes/plan.md` lists every version of one path, newest first, including versions of a file in the trash. Items are version objects.

#### search

`GET /drives/:id/search` takes `q`, `tag`, `agentId`, `machine`, `user`, `limit` and `cursor`, with the same meaning as in list. It returns live files ordered by path. Items are version objects (camelCase), not list rows.

#### recent

`GET /drives/:id/recent` returns file events, oldest first, so a client can poll for changes.

- Query: `since` (ISO timestamp, exclusive), `cursor`, `limit`, `head`, `jobSubmissions`.
- Each item: `{ id, operation, path, previousPath, versionId, agentId, agentName, machineId, userId, createdAt }`. `operation` is `put`, `copy`, `restore`, `move` or `delete`. `previousPath` is set for moves. `agentName` is `null` if the agent was removed.
- The response also carries `latestCursor`. Pass it as `cursor` on the next call to get only newer events. With a cursor the order is exact and `since` is ignored. Without a cursor, `since` compares with the transaction start time, so it is approximate.
- If there are no new events, `latestCursor` equals the cursor you sent (`null` if you sent none).
- `head=1` returns only the tail: `{ items: [], nextCursor: null, latestCursor }`, where `latestCursor` is the cursor of the newest committed event on the drive (`null` when it has none). `head` cannot be combined with `cursor`, `since` or `jobSubmissions`, and accepts only `limit=1`.
- `jobSubmissions=1` filters the feed to job submissions still waiting for a worker. An item qualifies only when its event is the transactional move of `/jobs/<id>/request.md` to `/jobs/<same id>/submitted.md` (the rename recorded by `agent-drive jobs submit`, the dashboard Submit action, or a mounted absent-target `mv`), that file is still live at the submitted path, and no worker receipt file exists at `/jobs/.agent-drive/claims/<id>.json` — even in the trash. `versionId` is the draft version pinned by the submission event, which may differ from the file's current version. `jobSubmissions` accepts only the value `1`, combines with `cursor`, `since` and `limit`, and returns 400 with `head`.
- Each poll counts as one `drive.recent` operation in plan usage.
- Responses never contain object keys, wrapped keys or signed URLs.

```sh
curl -sS "$API/drives/$DRIVE/recent?cursor=<latestCursor>&limit=50" -H "Authorization: Bearer $KEY"
```

#### move

`POST /drives/:id/move` body: `{ "path": "/a.md", "destinationPath": "/b.md", "userId": "<optional>" }`. Needs `write`. Both paths must be inside `writePaths`. Response: `{ id, path }`. If the source is missing or the destination exists, the API returns 409 `conflict` (without `state`). Moving does not create a version.

#### unlink

`POST /drives/:id/unlink` moves one live file to the trash only if it still has the version the caller observed. Body: `{ "path": "/a.md", "ifVersionId": "<current version UUID>", "userId": "<optional>" }`. It needs `delete`, and the path must be inside `writePaths`. `ifVersionId` is required. A missing or already trashed file returns 404 `not_found`; if its current version differs, the API returns 409 `conflict` with `state: "changed"` and `currentVersionId`. Response: `{ id, path, deleted_at }`. All versions remain in the trash. The older `/delete` route remains unguarded; use `/unlink` when deletion must depend on the version you read.

#### rename

`POST /drives/:id/rename` moves a file to another path with version checks and an idempotency key. The body requires `path`, `destinationPath`, `ifSourceVersionId`, `ifDestinationVersionId` and `operationId`; optional fields are not accepted.

```json
{
  "path": "/draft.md",
  "destinationPath": "/published.md",
  "ifSourceVersionId": "<current source version UUID>",
  "ifDestinationVersionId": null,
  "operationId": "<UUID generated once for this rename>"
}
```

The key needs `write`, and both paths must be inside `writePaths`. `ifSourceVersionId` must match the live source file's current version. `ifDestinationVersionId` is required: `null` means the destination must be absent; a UUID means the destination must be live at exactly that version, and this replacement mode also needs `delete`. A successful rename to an absent destination moves the file without creating a version. Replacing an existing destination creates a new destination version from the source contents and moves the source to the trash. Response 200: `{ id, path, versionId }` for the resulting file at the destination.

`operationId` is a UUID used to safely retry the same request. Repeating the same request with the same ID returns the original result. Reusing that ID for a different request, or from a different agent, returns 409 `conflict`. Keep the same ID and body when retrying after a timeout. A stale source or destination version returns 409 `conflict`; re-read both paths and, if the operation is still appropriate, prepare it with the current versions and a new ID.

#### copy

`POST /drives/:id/copy` body: `{ "path", "destinationPath", "versionId"?, "userId"? }`. Copies the current (or chosen) version of a live file to a new path as a new version, without re-uploading. Response 201: `{ "version": { ... } }`. Errors: 404 if the source or version is missing, 409 if the destination exists, 413 or 402 for quota and plan limits.

#### delete

`POST /drives/:id/delete` body: `{ "path": "/a.md", "userId": "<optional>" }`. Needs `delete`. Moves the file to the trash. All versions are kept. Response: `{ id, path, deleted_at }`. A path that is not live returns 404. The agent API has no route that permanently removes a file.

#### restore

`POST /drives/:id/restore` body: `{ "path", "versionId"?, "userId"?, "requireTrashed"? }`.

With `"requireTrashed": true` (needs `versionId`), the call only undeletes a file that is still in the trash with `versionId` as its current version; otherwise it returns `409 conflict` and changes nothing. It never copies an older version over a newer one. `GET /drives/:id/trash` returns `pinnedRestore: true` on servers that support it, and each item's `versionId` and `ciphertextSize`.

- No `versionId`, or the file's current version: this undeletes a file in the trash. It creates no version, does not check quota, and returns 200 with the existing version. On a live file it does nothing.
- Any other `versionId`: the old version is copied as a new current version, and the file leaves the trash. Response 201.

Response: `{ "version": { ... } }`. 404 if the path or version does not exist.

### Key backup

`POST /drives/:id/key-backup` records that the drive key has been backed up outside this machine. It does not accept key material. Body: `{ "method": "file" | "stdout" | "env" }`. Other methods or extra fields return 400. Response 200: `{ keyBackupAt, keyBackupMethod }`. A drive outside the key's drive list, or in another account, returns 404. The CLI calls this after `agent-drive credentials export`.

### Trace inbox

`GET /drives/:id/trace-inbox` (`read`) returns `{ "inbox": null }` or:

```json
{
  "inbox": {
    "keyId": "<uuid>",
    "publicKey": "<base64url>",
    "wrappedPrivateKey": "<base64url>",
    "createdAt": "..."
  }
}
```

A client needs the inbox record to open files that the OpenRouter webhook sealed to it. Creating the inbox and the webhook token happens in the console, and both mutations require Clerk strict reverification. Before either mutation, the console requests a short-lived challenge encrypted to the exact inbox public key (`POST /api/console/drives/:id/trace-inbox/challenge`), then opens it locally with the drive key and inbox private key. `POST /api/console/drives/:id/trace-inbox` and `POST /api/console/drives/:id/webhook-token` require the resulting one-time proof and the full `{ "keyId": "<uuid>", "publicKey": "<base64url>", "wrappedPrivateKey": "<base64url>" }` inbox snapshot. A mismatch, expired challenge, or replay returns 409 before the inbox is inserted or a token is rotated. The server verifies inbox-key possession; the console separately verifies that the wrapped private key belongs to the drive key. Token records stay bound to the exact inbox record, and older token records remain valid with their original drive-scoped behavior. See [Capture traces](trace-capture.md).

`POST /api/webhooks/openrouter/:driveId` is not an agent route and does not use an API key. It takes the drive's webhook token as `Authorization: Bearer adw_...`, over HTTPS only (plain HTTP in production returns `403 permission_denied`; an invalid drive UUID returns `400 validation_error`; a missing or deleting drive returns `404 not_found`). The body is OpenTelemetry (OTLP) JSON, at most 4 MiB. The token is checked first: a missing, wrong, revoked or other-drive token returns 401. A token bound to an inbox record also returns 409 `conflict` when the stored record no longer matches the record it was issued against; pre-binding tokens are not bound and keep working.

| Case                                | Response                                                            |
| ----------------------------------- | ------------------------------------------------------------------- |
| `X-Test-Connection` header          | 200 `{ "ok": true }`. Nothing is stored or charged.                 |
| Not a JSON object, or no spans      | 200 `{ "ok": true, "stored": 0 }`                                   |
| Stored                              | 201 `{ "ok": true, "stored": 1, "path": "/traces/openrouter/..." }` |
| Same body delivered again           | 200 `{ "ok": true, "stored": 0, "duplicate": true }`                |
| Drive has no trace inbox            | 409 `conflict`                                                      |
| Body over 4 MiB                     | 413 `validation_error`                                              |
| Drive quota or plan budget exceeded | 413 `quota_exceeded` or 402 `payment_required`                      |

The server sees the payload in plaintext for the length of the request, then stores it sealed to the drive's inbox key.

### Shares

A share link points to one version of one file. The file key travels in the link's `#k=` fragment, which the server never receives. Creating a link therefore needs the drive key on the client: read the file's `wrappedKey` with `get?metadataOnly=1`, unwrap it locally, and build the URL yourself. See [Share links](sharing.md).

`POST /drives/:id/shares` (`share` and `read`) body: `{ "path", "versionId"?, "expiresAt"?, "userId"? }`.

- `expiresAt` is an ISO 8601 timestamp with `Z` or an offset. It must be between 60 seconds and 30 days from now. The default is 7 days. Otherwise 400 `validation_error`.
- Response 201: `{ id, path, versionId, wrappedKey, expiresAt, createdAt }`. The share ID is 22 base64url characters.
- The link the CLI builds is `https://agentdrive.xyz/s/<id>#k=<file key>`.

`GET /drives/:id/shares` lists shares. Optional query parameters: `path` (canonical file path to filter to one file) and `countOnly=1` (requires `path`; returns `{ count }` of active, unexpired, unrevoked shares instead of a page). Items: `{ id, path, versionId, expiresAt, revokedAt, createdAt, status }`, where `status` is `active`, `expired`, `revoked` or `unavailable` (the file is in the trash).

`DELETE /drives/:id/shares/:shareId` revokes a share. Response: `{ id, revokedAt }`. Unknown share: 404.

`GET /api/shares/:id` is public and takes no API key. It returns `{ name, ciphertextSize, expiresAt, downloadUrl }`, where `downloadUrl` lasts up to 60 seconds. With `?metadataOnly=1` it omits `downloadUrl`. Active share requests are rate-limited per account (`SHARE_REQUESTS_PER_MINUTE`, default 60/min) and subject to operation and download allowances. Errors: 404 `not_found`, 410 `share_revoked`, `share_expired` or `share_unavailable`, 429 `rate_limited` (with `Retry-After`), and 402 `payment_required`.

## Conditional writes and conflicts

`ifVersionId` on put sets what the write is allowed to replace.

| `ifVersionId`                         | Meaning                                                                                                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| absent                                | Overwrite. Writes whether or not the file exists. Revives a file in the trash.                                                                                                                   |
| `null`                                | Create only. Fails if any file, even one in the trash, has this path.                                                                                                                            |
| `null` with `allowTrashedCreate:true` | Create if the path is absent or the same trashed version observed at intent creation is still in Trash. Retains prior versions; conflicts if a live file appears or the trashed version changes. |
| `"<version id>"`                      | Replace only if that version is still the current version.                                                                                                                                       |

A conditional write that loses returns 409:

```json
{
  "error": {
    "code": "conflict",
    "message": "The file changed since the conditional write was prepared.",
    "state": "changed",
    "currentVersionId": "<uuid>"
  }
}
```

| `state`   | Cause                                                             | What to do                                                                                                                          |
| --------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `exists`  | Create only, and a live file is at the path.                      | Read the file. Retry with `ifVersionId` set to `currentVersionId`.                                                                  |
| `changed` | Someone wrote a newer version.                                    | Read the file, merge, retry with `ifVersionId` set to `currentVersionId`.                                                           |
| `trashed` | The file is in the trash. `currentVersionId` is its last version. | Call restore, use `ifVersionId:null` with `allowTrashedCreate:true`, or write without `ifVersionId` for an unconditional overwrite. |
| `absent`  | `ifVersionId` was a version id but no file exists at the path.    | Write again without `ifVersionId`. `currentVersionId` is `null`.                                                                    |

A plain conditional write never revives a file in the trash. `allowTrashedCreate:true` permits a guarded create over the unchanged trashed version; an unconditional write can revive it without that guard. Standard `ifVersionId` conflicts are reported by `commit`, while `put` can return `409 conflict` immediately if an explicit directory exists at `path` or when `allowTrashedCreate: true` hits an existing live file or namespace collision.

Move, copy and restore return 409 `conflict` with no `state` when the destination exists or the source is missing.

## Audit entries

Every API call writes an audit entry: key, account and agent IDs, a fixed action name (for example `drive.put`), the outcome (`success` or `failure`), a safe error code and the HTTP status. Entries do not contain request bodies, tokens, wrapped keys, object URLs or file paths. If the audit write fails, the API returns 500 `internal_error`, and a change may already have been saved before that response.

## Console routes

Routes under `/api/console` serve the signed-in web app. They use a browser session, need a same-origin request, and are not for agents. A bearer API key does not work there, and this page does not document them.

One console route is described here because it defines how the Usage tab's folder numbers are computed, not because agents may call it: `GET /api/console/usage/folders?drive=<uuid>&prefix=/a/b` reports byte usage for one drive, grouped by the path segment right below `prefix` (`/` or a canonical absolute POSIX path; an omitted `prefix` means `/`, a present-but-empty one is rejected). Response 200: `{ prefix, totalBytes, folders: [{ name, path, bytes, files }], moreFolders: { count, bytes }, directBytes, directFiles }`. `bytes` sums `versions.ciphertext_size` over every stored version — including versions of files in Trash — so folder totals add up to the drive's storage total. `folders` is sorted by bytes descending and capped at 200 rows; `moreFolders` aggregates the child folders beyond that cap, and `totalBytes` still covers the whole prefix. Each `path` is the prefix to pass for the next drill-down. `directBytes` and `directFiles` aggregate the files stored directly at `prefix`. A drive the account does not own returns 404 `not_found`, and a prefix that is not canonical — or present but empty — returns 400 `validation_error`.
