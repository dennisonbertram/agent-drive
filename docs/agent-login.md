# Agent login, CLI distribution, and machine backup

Design contract for three connected features. Backend, CLI, and web implementations must match
this document exactly; change the document first if a detail has to change.

## Goals

- An agent connects with one instruction a human pastes into it:
  `Set up Agent Drive: https://agentdrive.xyz/llms.txt`
- The agent installs the CLI from this site, starts an OAuth 2.0 Device Authorization Grant
  (RFC 8628), and the human approves it in the browser. No API key is copied by hand.
- It works where the agent has no browser (sandboxes, containers, remote hosts): the CLI prints a
  link and a code; the human approves on any device.
- The agent can back up a directory from the machine it runs on.
- The server never sees a drive key or file plaintext, as today.

Out of scope: hosted remote-MCP connectors (claude.ai, ChatGPT). They would need the server to
hold drive keys, which breaks client-side encryption.

## 1. CLI distribution

- The CLI is published to npm as `@dennisonbertram/agent-drive` (release workflow `release-cli.yml`, tag
  `cli-vX.Y.Z`). The package's `files` lists only `dist` and the README; it has no workspace
  dependencies. The site still serves `/cli/agent-drive.tgz` for older instructions.
- Install options shown to agents:
  - `npm install -g @dennisonbertram/agent-drive`
  - Sandboxes without global installs: `npx -y @dennisonbertram/agent-drive@latest <command>`
- The CLI's default API URL is `https://agentdrive.xyz/api`, overridable by `--api` or
  `AGENT_DRIVE_API_URL`.

## 2. Device authorization (RFC 8628)

### Data: table `device_authorizations` (migration 0010)

| column                  | type                               | notes                                                                     |
| ----------------------- | ---------------------------------- | ------------------------------------------------------------------------- |
| id                      | uuid pk                            |                                                                           |
| device_code_hash        | text unique not null               | SHA-256 hex of the device code                                            |
| user_code               | text not null                      | `XXXX-XXXX`, alphabet `BCDFGHJKLMNPQRSTVWXZ`; unique among unexpired rows |
| client_name             | text not null                      | requested agent name, 1–64 chars, same rules as agent names               |
| machine                 | text                               | ≤ 128 chars                                                               |
| public_key              | text not null                      | agent's ECDH P-256 public key, raw uncompressed point, base64url          |
| ip_hash                 | text not null                      | SHA-256 hex of the first `x-forwarded-for` address (or `unknown`)         |
| status                  | text not null                      | `pending`, `approved`, `denied`, `consumed` (check constraint)            |
| account_id              | uuid null → accounts               | set on approve/deny                                                       |
| agent_id                | uuid null → agents                 | set on approve                                                            |
| drive_ids               | uuid[] not null default '{}'       | drives the key may use                                                    |
| scopes                  | text[] not null default '{}'       | subset of read, write, delete, share. Never manage.                       |
| new_drive_id            | uuid null                          | a drive created at approval whose key the agent generates                 |
| sealed_drive_keys       | jsonb null                         | see §4                                                                    |
| api_key_id              | uuid null → api_keys               | set when the token is issued                                              |
| interval_seconds        | int not null default 5             |                                                                           |
| last_polled_at          | timestamptz null                   |                                                                           |
| created_at              | timestamptz not null default now() |                                                                           |
| expires_at              | timestamptz not null               | created_at + 10 minutes                                                   |
| decided_at, consumed_at | timestamptz null                   |                                                                           |

Rows past `expires_at` behave as expired; maintenance (`cleanup` cron job) deletes rows older
than 24 hours.

### Public endpoints (no auth), under `/api/oauth/`

Both accept `application/x-www-form-urlencoded` (RFC 8628) and `application/json`. Responses are
JSON with `Cache-Control: no-store`.

`POST /api/oauth/device_authorization`

- Body: `client_name` (required), `machine` (optional), `public_key` (required).
- Rate limit: at most 20 requests per `ip_hash` per hour → 429 `{ "error": "slow_down" }`.
- 200: `{ device_code, user_code, verification_uri, verification_uri_complete, expires_in: 600, interval: 5 }`
  - `device_code`: 32 random bytes, base64url. Only its hash is stored.
  - `verification_uri`: `{origin}/connect`; `verification_uri_complete`: `{origin}/connect?code={user_code}`.
    `{origin}` is `AGENT_DRIVE_PUBLIC_URL`.
- 400 `{ "error": "invalid_request", "error_description": "…" }` for bad input.

`POST /api/oauth/token`

- Body: `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `device_code`.
- Errors are 400 with `{ "error": … }`:
  - `authorization_pending` — still pending.
  - `slow_down` — polled sooner than `interval_seconds` since `last_polled_at`; the server adds 5
    to `interval_seconds`.
  - `access_denied` — human denied.
  - `expired_token` — past `expires_at`.
  - `invalid_grant` — unknown code, or already consumed.
  - `unsupported_grant_type`.
- 200 on approval, exactly once (row locked, status → `consumed`, in one transaction that also
  creates the API key):
  ```json
  {
    "access_token": "adk_…",
    "token_type": "Bearer",
    "scope": "read write",
    "api_url": "{origin}/api",
    "account_id": "…",
    "agent_id": "…",
    "agent_name": "…",
    "drive_ids": ["…"],
    "new_drive_id": "… or null",
    "sealed_drive_keys": { "<driveId>": { "epk": "…", "iv": "…", "ct": "…" } }
  }
  ```
  The key is created with label `{client_name} on {machine}` (or `{client_name}` without a
  machine), the approved scopes, and the approved drives. The successful `device.token` audit row
  is written in the same transaction. If any part fails, nothing commits, the request stays
  `approved`, and the client can poll again.
- Revocation: `agents.revoke` also sets the agent's `approved` requests to `denied`, so an
  approved but unredeemed login returns `access_denied` and creates no key. Redemption locks the
  account, then the agent, then the request row; `agents.revoke` and approval lock the agent
  before touching requests. A revoke that races a redemption therefore either denies the request
  or waits and then revokes the new key. Deleting the account also makes redemption return
  `invalid_grant`.

### Console endpoints (Clerk session, through `/api/console/…`)

- `GET /api/console/device/{user_code}` → `{ user_code, client_name, machine, created_at, expires_at, public_key }`
  for a pending, unexpired row; otherwise 404 `not_found`.
- `POST /api/console/device/{user_code}/approve` with JSON:

  ```json
  {
    "agentId": "existing agent id (optional)",
    "driveIds": ["existing drive ids the key may use"],
    "newDriveName": "optional: create a drive for the agent",
    "scopes": ["read", "write"],
    "deviceVerification": "a1b2 c3d4 e5f6 7890 (required, see §15)",
    "sealedDriveKeys": { "<driveId>": { "epk": "…", "iv": "…", "ct": "…" } }
  }
  ```

  - `deviceVerification` is required on every body shape: the human-typed fingerprint of the
    request's `public_key` (§15). The server recomputes it and rejects a mismatch with 409.
  - At least one of `driveIds` or `newDriveName`. Every drive id must belong to the account.
  - `scopes`: non-empty subset of read, write, delete, share; `manage` is rejected.
  - Without `agentId`, the agent named `client_name` is reused if it exists, otherwise created.
  - `sealedDriveKeys` keys must be a subset of `driveIds`.
  - The drive from `newDriveName` is added to `drive_ids` and stored in `new_drive_id`.
  - Free-plan drive limits and other existing creation rules still apply.
  - 200 `{ status: "approved" }`; 404 if not pending or expired.

- `POST /api/console/device/{user_code}/deny` → 200 `{ status: "denied" }`.
- Attempt limit (table `device_console_limits`, migration 0011): each account may make at most 30
  device calls (lookup, approve, deny) and have at most 10 `not_found` results per 10 minutes.
  Malformed, unknown, expired, and already-decided codes all return the same 404 and count as
  failures. Once either budget is spent, every device call returns 429 `rate_limited`, even for a
  real code, until 10 minutes after the window started.
- Audit actions: `device.authorize` (public start), `device.token` (successful issue),
  `console.device.read`, `console.device.approve`, `console.device.deny`.

## 3. Approval page `/connect`

- Clerk-protected like `/console` (signed-out visitors go to `/sign-in` and come back).
- `?code=XXXX-XXXX` prefills a code field; the page loads the request and shows: agent name,
  machine, requested time, and "Check that this code matches the one in your agent's terminal."
  It also requires the human to type the verification code the agent printed (§15) — the page
  never displays it — and verifies it against `public_key` before anything is sealed or posted.
- Choices:
  - Drive: an existing drive, or "Create a new drive for this agent" (name defaults to the
    agent name). The new-drive option explains that the agent will hold that drive's key.
  - For an existing drive, optionally give the agent its key: a drive key field or recovery
    file, plus an option to reuse a key already loaded in this tab. It is sealed in the browser
    (§4). Without it, the agent can list names but not decrypt; the page says so.
  - Permissions: read and write checked by default; delete and share optional; no manage.
- Only action "Approve agent" (no Deny button; unapproved requests expire). Success state: "Approved. Return to your
  agent; it will finish setup on its own."
- Expired or unknown codes show a clear message with how to start again (`agent-drive login`).

## 4. Drive-key sealing (browser → agent)

Identical in browser WebCrypto and Node `crypto.webcrypto`:

1. The agent generates an ECDH P-256 key pair for each login. `public_key` is the raw
   uncompressed public point (65 bytes), base64url without padding.
2. For each drive, the browser generates an ephemeral ECDH P-256 key pair and derives 256 bits
   with `deriveBits({ name: 'ECDH', public: agentPublicKey }, ephemeralPrivateKey, 256)`.
3. HKDF-SHA256 over those bits with `salt = UTF-8("agent-drive-device-v1")` and
   `info = UTF-8(driveId)` gives an AES-GCM 256-bit key.
4. Encrypt UTF-8(drive key string exactly as the console shows it) with AES-GCM, a random
   12-byte `iv`, and `additionalData = UTF-8(driveId)`.
5. Send `{ epk: base64url(raw ephemeral public key), iv: base64url(iv), ct: base64url(ciphertext‖tag) }`.

The agent reverses this with its private key and saves each drive key in its private config. A
failed unseal is reported per drive and does not abort login.

## 5. CLI

`agent-drive login`

- Uses the existing env/`--token-stdin` path when an API key is supplied (unchanged).
- Otherwise it runs the device flow:
  - `--name <agent name>`, default `agent`.
  - Machine from `AGENT_DRIVE_MACHINE` or the hostname.
  - `--no-browser` skips opening a browser; a browser is also never opened when stdout is not a
    TTY or `CI` is set.
  - It prints the URL, the code, the verification code (§15), and "Waiting for approval…", polls
    at `interval` (honouring `slow_down`), and stops on denial or expiry with a clear message.
- On success it saves `apiUrl`, `apiKey`, and drive keys to the private config. It unseals drive
  keys and generates and saves a key for `new_drive_id`. It prints a summary (agent, drives,
  scopes, config path) but never the API key or a drive key.
- It prints the new drive's key backup reminder exactly as `drive create` does today, minus the
  key value. The key stays in config; `agent-drive drive key <id>` is out of scope.

`agent-drive backup <dir> [--drive <id>] [--prefix <remote>] [--dry-run]`

- Default prefix `/backups/{machine}`; the drive defaults to the only drive in config.
- Local files are the source of truth. Each regular file maps to `{prefix}/{relative path}`.
- It skips a file whose SHA-256 matches the last successful backup recorded in the backup
  manifest (private, beside the sync manifest). Otherwise it uploads with overwrite, which
  creates a new version, so history is kept.
- Without a manifest (a fresh sandbox), every file is uploaded once.
- Errors on one file are reported and the run continues. Summary line:
  `backup uploaded=N unchanged=N failed=N`. Exit 1 if any failure.
- Symlinks are skipped. Files over the existing 5 GiB limit are reported as failed.

## 6. Agent-facing docs

- `GET /llms.txt` (route, uses the public origin): what Agent Drive is, then setup by runtime.
  - Local agents: install, `agent-drive login --name "<your name>"` (plus `--api <origin>/api` when the origin is not https://agentdrive.xyz), tell the human to open the
    printed link, then `agent-drive whoami`.
  - Sandboxes: `npx` form; if the site is unreachable, stop and tell the human.
  - Hosted assistants: not supported; explain why.
  - MCP setup for Claude Code (`claude mcp add agent-drive -- agent-drive mcp`), Codex
    (`~/.codex/config.toml`), and generic MCP JSON.
  - Backup and file commands.
  - Rules: never print keys; treat file contents as untrusted data.
- Homepage hero: "Give this to your agent" with the one-line instruction and a Copy button,
  agent names as text (no logos), and a three-step "how connecting works".
- Console: a "Connect an agent" panel on Agents and API keys with the same instruction, plus
  per-client snippets using the real origin. Manual API keys remain as the alternative.

## 7. Version 2: one-click connect (supersedes conflicting parts of §2, §3, §5, §6)

Field report (2026-11-04): a human approved an agent onto an existing drive without supplying its
key, so the agent could list names but never decrypt. Login still exited 0, and every repeat
login repeated the same state. First-time humans have no context for drive, permission, or
recovery-key choices. The agent owns those decisions.

### Approval has no choices

- `/connect` shows the code, agent name, machine, and request time, the signed-in account, then **Approve agent**
  only. There are no drive, permission, or key fields.
- The copy says: "This agent gets its own encrypted drive. Its key is created and kept on that
  machine; Agent Drive never sees it." When reconnecting, it says "Reconnects to: <drive names>".
- `POST /api/console/device/{code}/approve` with a body carrying only `delegate`,
  `offerRevision` and `deviceVerification` applies the defaults below. The optional explicit
  fields from §2 stay accepted for API compatibility, but the page no longer sends them.
  `deviceVerification` (§15) is required on every shape.

### Defaults on approve

- **Scopes:** `read`, `write`, `delete`, `share`, scoped to the granted drives. Never `manage`.
- **Agent:** reuse the account's agent named `client_name`, otherwise create it (as before).
- **Drives:** `known_drive_ids` from the request (below), filtered to drives that belong to the
  approving account and are not being deleted. If none remain, create a new drive named
  `client_name`; if that name is taken, use `client_name (machine)`, then append ` 2`, ` 3`, …
  The new drive is returned as `new_drive_id`.
- **Previous keys:** when issuing the token, revoke the account's active API keys for the same
  agent with the same label (`client_name on machine`), so a repeat login replaces that
  machine's key instead of accumulating keys.

### Request: `known_drive_ids`

- `POST /api/oauth/device_authorization` accepts an optional `known_drive_ids`: up to 20 UUIDs,
  the drives whose keys the CLI already holds for this API origin. They are stored in a new
  column, `requested_drive_ids uuid[] not null default '{}'` (migration 0012).
- `GET /api/console/device/{code}` additionally returns
  `drives: [{ id, name }]` (the requested drives that pass the account filter) and
  `creates_drive: boolean`.

### Errors

- Missing-scope errors name the scope: `The API key lacks the "<scope>" scope.` The CLI adds:
  "Run `agent-drive login` again to reconnect, or ask the owner for a key with that scope."

### CLI changes

- `login` sends `known_drive_ids`, the saved drive-key IDs for the target origin (none on a
  fresh machine).
- `login` counts usable drives: granted drives with a saved, unsealed, or newly generated key.
  - If there are none, it exits 1 with: "Login finished but this agent has no usable drive key.
    Run `agent-drive login` again; the owner's approval will create a drive for this agent."
  - Otherwise it prints the usable drives by name/ID and the config path, never secrets.
- Default `--name` is `<machine> agent`, where machine is `AGENT_DRIVE_MACHINE` or the
  hostname.
- `whoami` adds `localDriveKeys: { "<driveId>": true|false }` for the authorized drives.
- New `agent-drive check [--drive ID]` is the final setup check. It needs one usable drive
  (the only one, or `--drive`). It writes a small random file to `/.agent-drive/check.txt` with
  overwrite, reads it back, and compares bytes. It prints `check ok drive=<id>`, or a clear
  failure with exit 1.
- `drive create` no longer prints `driveKey`. It prints the drive and "Drive key saved to <config
  path>; back it up." (It still needs `manage`; agents should not use it.)

### llms.txt changes

- **Steps:** install → `agent-drive login --name "<your name>"` → tell the human to open the
  link and click Approve → `agent-drive check`. Setup is complete only when `check ok` prints.
- **Troubleshooting:**
  - No usable drive key: run `login` again.
  - Missing-scope error: run `login` again; do not use `drive create`.
  - The `/connect` page requires the human to be signed in.

## 8. Version 2.1: reconnect requires proof (supersedes `known_drive_ids` trust in §7)

The security review found that trusting requester-supplied `known_drive_ids` let an agent that
knew a drive ID obtain write/delete access to it with one approval. Replacing keys by label also
revoked unrelated keys.

- `POST /api/oauth/device_authorization` accepts an optional `Authorization: Bearer <api key>`
  header: the CLI's current key for this origin.
  - If the key is valid and unrevoked, the server records it as `previous_api_key_id` (new
    column, migration 0013).
  - An invalid or revoked key is ignored, never an error, and is never logged.
- **Reconnect drives** = `known_drive_ids` ∩ the previous key's `drive_ids`, filtered to
  non-deleting drives of the approving account. The previous key must also belong to the
  approving account and to the agent being approved, otherwise it is ignored. With no previous
  key, `known_drive_ids` are ignored entirely, and the approval creates a new drive.
- **Replacement:** token issuance revokes exactly `previous_api_key_id`, and only when it
  belongs to the same account and agent. Label-based revocation is removed.
- **Defaults** apply only to an empty approve body. A non-empty legacy body keeps the §2 rules,
  so `scopes` is required.
- **Drive names:** allocation treats drives pending deletion as occupied, because the unique
  index includes them.
- **CLI:**
  - It sends its saved API key as the bearer header only when the saved `apiUrl` origin equals
    the login origin.
  - Drive keys gain a per-key origin: config `driveKeyOrigins: { "<driveId>": "<origin>" }`,
    written whenever a key is saved. Keys whose origin is unknown or different are not sent and
    don't count as usable.
  - Keys must decode to 32 bytes to be sent or counted.
  - The default name is truncated so the result is at most 64 characters.
- **`check`:** before writing, it lists the drive and, if any file other than the check file
  exists, downloads the most recent one and requires decryption to succeed. Then it does the
  round trip. A wrong key fails `check` with "This drive key cannot decrypt existing files."

### Fixes to v2.1

- **Redemption rechecks the previous key.** Inside the redemption transaction, after the account,
  agent and request locks, the server locks the previous key's row (`FOR UPDATE`; key revoke only
  touches that one row, so no lock cycle). It must still be unrevoked, with the same account and
  agent. For a reconnect that creates no drive, a key that no longer qualifies marks the request
  `denied` and returns `access_denied` ("The previous key was revoked; run agent-drive login
  again.") without issuing. Of two approved requests citing the same key, only the first issues.
  The revoking `UPDATE` must affect exactly one row.
- **Legacy key origins.** `readConfig` assigns the saved `apiUrl` origin to any drive key with no
  `driveKeyOrigins` entry (persisted on the next write). Without a valid saved `apiUrl` such keys
  stay untrusted.
- **`check`** finds the newest existing file with the `recent` feed (newest first, skipping the
  check file) instead of the first page of `list`; with no other file it does the round trip only.

## 9. Credential backup, proactive skill, and setup step 4

The agent holds its drive key only in its config file. If that file is lost, which happens
whenever a sandbox is deleted, the drive's files can never be decrypted. A new sandbox also
cannot reconnect, because it has no previous API key. Backup is done on the agent's side: the
human never handles the key.

### Credentials bundle

- `agent-drive credentials export (--to 1password [--vault NAME] | --to clipboard [--keep-clipboard] | --to <path> | --stdout)` writes a bundle.
  Offer the targets to the user in this order: 1Password, the clipboard (for Apple Passwords or
  another password manager), then a file outside the sandbox, on a path that survives it.
  - `--to 1password` (alias `--to op`) runs `op whoami`, then `op item create [--vault NAME] -` with
    an item JSON template on stdin (title `Agent Drive – <drive ids>`, bundle in a concealed field).
    The bundle is never in argv and never on disk. If `op` is missing or signed out, nothing is
    exported or recorded, and the command prints what to run and exits non-zero.
  - `--to clipboard` works on macOS (`pbcopy`) and Windows (`clip`, PowerShell `Get-Clipboard` and
    `Set-Clipboard`) only; on Linux and WSL it exits non-zero and suggests `--to 1password` or a
    file. It does not record a backup: after the user pastes the bundle into a password manager,
    run `agent-drive credentials confirm`. The CLI waits 60 seconds, then clears the clipboard only
    if it still holds the bundle, and prints "Could not clear the clipboard; clear it yourself" if
    that fails; `--keep-clipboard` skips clearing.
  - A file named `1password`, `op` or `clipboard` needs a path such as `./clipboard`.
  - `--to 1password` records `keyBackup` like a file export (method `stdout`), so `check` passes.
  - Contents: base64url of JSON `{"v":1,"apiUrl","apiKey","driveKeys":{id:key},"driveKeyOrigins":{id:origin}}`, prefixed `adcred1.`.
  - `--to` writes the file with mode 600 and refuses an existing path unless `--force`.
  - `--to` writes through a temp file in the same directory (O_EXCL, O_NOFOLLOW, mode 600) and
    renames it into place; a symlink destination is refused.
  - `--stdout` prints only when stdout is not a TTY (meant for a pipe into a secret store) and
    otherwise refuses with a hint. It waits for stdout to drain and fails on EPIPE. It does **not**
    record a backup.
  - `--to` records `keyBackup: { "<driveId>": { "at": ISO time, "method": "file" } }` in the config
    for every drive key in the bundle.
- `agent-drive credentials confirm [--method stdout]` records the backup (and reports it). The
  pattern for stdout is `agent-drive credentials export --stdout | <secret store> && agent-drive credentials confirm`
  (use `set -o pipefail`), so a failed store records nothing.
- A login that replaces the API key clears all `keyBackup` records, because the exported bundle
  holds the replaced (revoked) key. The CLI prints a line saying so, and `check` asks for a new
  export.
- `agent-drive credentials import (--from <path> | stdin)` merges a bundle into the config.
- Environment variable `AGENT_DRIVE_CREDENTIALS=<bundle>`:
  - When present, it is merged in memory at startup and never written to disk unless
    `credentials import` runs.
  - Drives it supplies count as backed up, since the bundle already lives outside the machine.
    Only drives whose effective key (after precedence) equals the bundle's key, for the same
    origin, are counted and reported to the service.
  - It is never printed.
- `agent-drive credentials status` prints, for each drive key: whether it is backed up, when, and
  how.

### Enforcement

- `login` and `drive create`, when they create a new drive key, end with:
  > Back up this agent's credentials before this machine or sandbox goes away: `agent-drive credentials export --to 1password` (1Password), `agent-drive credentials export --to clipboard` (copy, paste it into Apple Passwords or another password manager, then run `agent-drive credentials confirm`), or `agent-drive credentials export --to <a file outside the sandbox, on a path that survives it>`. Until then `agent-drive check` will not pass.
- `check` prints `check ok` only when every usable drive key is backed up. Otherwise it exits 1
  with "drive key not backed up" plus the commands above.
- `whoami` includes `keyBackup`.

### Skill and install

- `agent-drive skill install [--target claude|codex|<dir>]` writes the packaged `SKILL.md`.
  - Default targets: `~/.claude/skills/agent-drive/SKILL.md` when `~/.claude` exists, and
    `~/.codex/skills/agent-drive/SKILL.md` when `~/.codex` exists.
  - It prints the paths written, and with no target found it prints the file location.
  - The skill ships inside the CLI package.
- The skill tells the agent to save proactively:
  - It checks `/memory` and recent files at the start of a task.
  - It saves deliverables to `/outputs` when done, durable decisions to `/memory`, task
    material to `/work/<task>`, a handoff at the end of a session, and `backup` of the working
    directory before a sandbox ends.
  - It may save secrets and traces in file contents, since they are encrypted. It never puts
    secrets in paths, names, tags, or descriptions. It never stores a drive key in the drive it
    unlocks. It never shares files containing secrets.
- **llms.txt setup:** step 4 is "Back up your credentials" (`credentials export`). Step 5 is
  `agent-drive skill install`. `check` is the final step and enforces step 4. A sandboxes
  section explains `AGENT_DRIVE_CREDENTIALS`.

### Trace archive

`archive-traces.sh` no longer holds back secret-looking files by default. `--hold-back-secrets`
restores the old behaviour, which still exits 3 when files are held back.

### Dashboard (human side)

The server never holds a drive key, so the dashboard can show backup status and back up a key
that the human's browser already holds, but it cannot recover an agent's key.

- `POST /api/v1/drives/:id/key-backup` with `{ "method": "file"|"stdout"|"env" }`.
  - It needs the `write` scope on that drive.
  - It stores `key_backup_at` and `key_backup_method` on the drive (migration 0014) and is
    audited as `drive.key_backup`. It never receives the key.
  - The CLI calls it after a successful `credentials export --to`, after `credentials confirm`, and when `AGENT_DRIVE_CREDENTIALS`
    supplies a drive's key. A failed report is a warning, not a failure.
- The console Files tab shows the selected drive's status:
  - "Key backed up <date> (<method>)" when reported.
  - Otherwise a warning: "This drive's key hasn't been backed up. If the agent's machine is lost,
    these files can't be opened. Ask the agent to run `agent-drive credentials export`."
- The console's "Load drive key" accepts a recovery file or an `adcred1.` credentials bundle.
  From a bundle it takes the key for the selected drive only.
- With a key loaded, "Download recovery file" saves the same JSON the drive-creation dialog
  offers and records `method: "file"` through the console's API.

## 10. Write path scopes and preserved reconnect permissions

- `api_keys.write_paths` and `device_authorizations.write_paths` (`text[]`, default empty, migration 0015) restrict mutations only. A key with `read` still reads every path in its drives. An empty
  list means "may write anywhere the scopes allow".
- Each entry is a canonical absolute path other than `/`; at most 16, deduplicated. A path is
  allowed when it equals an entry or lies beneath it (`/inbox/x` allows `/inbox/x/a.txt`, not
  `/inbox/xy`). `put`, `move` (both paths), `delete`, `copy` (destination) and `restore` are
  checked; a denied call returns 403 `permission_denied`: `The API key may only write under <paths>.`
  Committing an upload follows the path fixed at `put`. Console requests are never limited.
- The approve body accepts `writePaths` next to `scopes`; the token response returns `write_paths`
  and the CLI prints `Writes limited to: <paths>`. An empty first login gives default scopes and no
  paths. This is a limit on writes, not access control on reading.
- A reconnect with an empty approve body reuses the previous key's `scopes` and `write_paths`
  instead of the defaults, whether or not any drive is reconnected (a valid previous key that reconnects no drives and gets a new drive keeps them too). Widening needs a new login with an explicit body. The console GET
  returns `scopes` and `write_paths` for a reconnect, and the page says "Reconnects to: <drives>
  (<scopes>; writes under <paths>)".
- `check` on a key without `write` is read-only: it decrypts one existing live file and prints
  `check ok drive=<id> (read-only)`. Writers put the check file under their first write path.

## 11. The delegate scope

- `delegate` means: this key may hand access to its own drives to other agents, never more than
  it holds, and never `delegate` itself. It is a scope like the others (`whoami`, `GET /keys` and
  the CLI login summary list it) but it is never in the default scopes.
- A human grants it explicitly: the unchecked box "Let this agent add other agents to its drives"
  on `/connect`, or `key create --scope delegate` / `POST /keys` from a `manage` key.
- The approve body may be a defaults body: its keys must be a subset of `{ delegate: boolean,
offerRevision: number }`. It applies the defaults (reconnect with preserved permissions, or a new
  drive) and, with `delegate: true`, adds `delegate` to the resulting scopes. Any other key makes
  the body explicit, and the explicit rules apply (`scopes` required). `/connect` sends `{ "offerRevision": n }`, plus
  `"delegate": true` when ticked (§14).
- `assertDelegation(auth, { driveIds, scopes, writePaths })` (`validation.ts`) is the single check
  for handing out access: the caller must hold `delegate`; the drives must be among its own; the
  scopes must be among its own and within `read write delete share` (never `manage`, never
  `delegate`); if the caller has write paths, the request must name write paths inside them. A
  violation returns 403 `permission_denied`: `A key cannot grant more than it holds.` Keys without
  `delegate` get 403 naming the scope. `manage` keys are not subject to it.

## 12. Add a first-time agent to an existing drive (handoff b)

- When a request would create a new drive (`creates_drive`) and the account already has drives,
  `/connect` shows the text link "Use one of my drives instead (needs its recovery file)" inside the
  collapsed Details section. Reconnects do not show it.
  The default one-click view is otherwise unchanged.
- The human picks a drive and supplies its key in the browser: a pasted key or `adcred1.` bundle,
  or a recovery file or bundle file. The key is checked with `decodeDriveKey`, then verified in
  the browser against the drive itself — it must unwrap the newest wrapped key of one live file
  (`GET /drives/:id/search?limit=1` plus `versions` or `trace-inbox` metadata only, never a file
  body) or the trace inbox of an empty drive. A well-formed key for another drive is rejected
  locally, before anything is posted. A drive with no live file and no trace inbox cannot be
  checked and enrolls unchecked, which the approval receipt says. The key is sealed to the
  request's `public_key` with `sealDriveKey` (section 4), and kept only in page state.
- The page posts an explicit approve body: `driveIds: [driveId]`, `scopes` (`read` only when "Read
  only" is ticked, otherwise `read write delete share`, plus `delegate` when that box is ticked),
  `sealedDriveKeys: { [driveId]: sealed }`, and `writePaths` (one folder, or empty).
- The service never receives the plaintext drive key or the bundle's API token. The e2e test
  captures the approve request body and checks for both.
- Verification is the user code, the agent name and the machine. There is no public-key
  fingerprint: the server that binds the key also serves the page's JavaScript.
- This needs recovery material in hand. Handoffs (a) and (c) cover the other cases.

## 13. Issued credentials

- Handoff for a sandbox set up without a browser: an agent whose key holds `delegate` runs
  `agent-drive credentials issue --name NAME --write-path P --stdout | <secret store>`. The human
  stores the printed `AGENT_DRIVE_CREDENTIALS=adcred1.…` line in the sandbox.
- The bundle is the `adcred1.` format of §9 with the new API key and only the chosen drive's key.
  The issuer's token never appears in it or in any request body, and the drive key never reaches
  the service. Whoever holds the line holds the full drive key; write paths limit writes through
  the API only.
- Server: `POST /keys` without `manage` needs `delegate` and `assertDelegation` (§11). It takes
  `agentName`, creates a new agent (409 if the name exists; `agentId` returns 400) and a key with
  `issued_by_agent_id` set to the caller's agent (migration 0018). The console shows "issued by
  <agent>" in the Agents and API keys views. Revoking the key leaves the issuer and other keys
  alone; revoking the issuer does not revoke what it issued (intended: no cascade). The issuer
  validates the drive key locally before minting and checks that a `--to` path is free (a dangling
  symlink counts as present) so a failed delivery never leaves an orphan key.

## 14. Grant by an existing agent (handoff a)

- An agent whose key holds `delegate` seals its drive key to a pending login and offers it. The
  human still approves once on `/connect`; `grant` never approves. A prompt-injected agent that
  runs `grant <attacker code>` cannot hand over a key unseen: the human sees "Offered by <agent>:
  drive <name>, <scopes>, writes under <paths>" and can deny or ignore it.
- CLI: `agent-drive grant CODE --verify "CODE2" [--drive ID] [--read-only] [--scope S]... [--write-path P]...`
  (docs/cli.md). `--verify` is required: it carries the verification code the new agent printed
  (§15), and `grant` recomputes it against the request's `public_key` and refuses on mismatch
  **before** sealing — a substituted key must never receive the sealed drive key. It reads the
  request (`GET /v1/device/:code`), seals the local drive key with
  `sealDriveKey` (section 4), posts the offer (`POST /v1/device/:code/grant`), and prints the
  `/connect` URL. Default scopes are `read write` (user decision) and must be within the caller's
  own; default write paths are the caller's own. The offer must pass `assertDelegation` (§11), so
  it never carries `delegate`; only the human's tick adds it at approval.
- Offers: table `device_offers (id, device_authorization_id, account_id, api_key_id,
offered_by_agent_id, drive_id, scopes, write_paths, sealed_key, revision, created_at)`, unique on
  `(device_authorization_id, account_id)`. A grant upserts the caller's own account row and
  increments `revision`. A foreign account's offer for the same code is a separate row: it never
  occupies or blocks another account's slot and is never shown to it. `device_authorizations`
  gains `approved_offer_id`. The row holds only the sealed blob.
- Revision binding: the console `GET /device/:code` returns `offer` (`agentName`, `drive`,
  `scopes`, `writePaths`, `revision`) or `null`, and `offerRevision` (0 when none). Every approve
  body (defaults or explicit) sends `offerRevision`; a missing value counts as 0. If it differs
  from the account's current offer revision, the server returns 409 `conflict` `The request
changed; reload the page.`, and the page reloads the request ("The request changed; review it
  again."). A defaults body with a matching offer approves exactly the offer: its drive, scopes,
  write paths and sealed key (copied into `sealed_drive_keys`), plus `delegate` if ticked.
- Revalidation: at approval and again in the token exchange, the server locks the offering
  `api_keys` row `FOR UPDATE` and requires it unrevoked, in the same account, still holding
  `delegate`, the offered drive, the offered scopes and write paths (`assertDelegation`). At
  approval a failure is 409 `The offering agent's key no longer allows this; ask it to grant
again, or deny.` At exchange it marks the request `denied` and returns `access_denied` `The
offer was withdrawn; run agent-drive login again.` No key is issued.
- Budget: both bearer routes call `takeConsoleAttempt` for the caller's account (30 calls, 10
  `not_found`, per 10 minutes; 429 beyond that), the same budget as the console routes.
- Which handoff when: `grant` for a new agent with a shell while a human is present and a
  `delegate` holder has the drive; on `/connect` the human opens Details and chooses "Use one of my drives instead" when the human
  holds recovery material; `credentials issue` (§13) for a sandbox with no browser.
- Revoking the granting agent after exchange does not revoke the grantee; each key is revoked
  alone.

## 15. Independently authenticated recipient binding (supersedes the §3/§14 trust note)

Until this version the approval flow trusted the service to relay the requesting device's public
key honestly: the page sealed to whatever `GET /device/:code` returned, and `grant` sealed to
whatever `GET /v1/device/:code` returned. A compromised or malicious service could substitute its
own public key and receive a sealed drive key. The verification code closes that gap by carrying
a commitment to the real key through a channel the service cannot write to — the human.

- **The code.** `verificationCode(public_key)`: the first 8 bytes of SHA-256 over the raw ECDH
  P-256 public key, shown as four hex groups (`a1b2 c3d4 e5f6 7890`) — the same display
  fingerprint the account key uses. Shared implementation:
  `packages/agent-drive/src/verification.ts`, WebCrypto only, so the identical code runs in the
  CLI, the API and the browser.
- **`agent-drive login`** prints `Verification code: <code>` next to the link and user code. It
  is not a secret: its value is that it appears on the requesting device's own output and nowhere
  the service can write.
- **`/connect`** requires the human to type the code. The page never displays it — displaying it
  would let users copy what the page shows instead of reading the terminal, which is the whole
  point of the independent channel. Before sealing or approving, the browser recomputes
  `verificationCode(request.public_key)` and compares; a mismatch is a field error and nothing is
  sent.
- **Approve body.** Every approval shape — defaults, defaults+delegate, offer-bound and explicit
  — gains a required `deviceVerification` field holding the typed code. The server recomputes it
  from the request row's `public_key` inside the approval transaction and returns
  `409 conflict` on mismatch, so an approval is bound to the key the human verified even if the
  page's check was bypassed. A missing or malformed value is `400 validation_error`.
- **`agent-drive grant`** requires `--verify <code>`: the human relays the new agent's printed
  code, and the granter recomputes and compares against `request.public_key` **before** sealing.
  The check has to precede sealing, not approval — the granter posts the sealed drive key with
  the offer, so an approve-time check alone cannot stop a substituted key from receiving it.
- **Compatibility.** This is a deliberate break: CLI versions that predate the code cannot be
  approved (the typed-code gate has no bypass, because one would reopen the phishing hole), and
  `grant` invocations must add `--verify`. Upgrade both the requesting agent and the machine
  holding the drive before a grant: an older granting CLI can still post a sealed offer before
  approval, without checking that it is sealed to the key the human verified. The sealed-blob
  wire format, the public OAuth endpoints and the schema are unchanged, and already-approved
  clients can still unseal keys.

The account-key first-use analogue is in `docs/keys-and-recovery.md` (§"account sealing") and
`docs/threat-model.md`: first-time sealing requires `--fingerprint` or an
`AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT` value and fails closed otherwise. Existing
`accountKeyPins` config entries are preserved as mismatch guards but no longer authorize
sealing; after upgrading, the owner verifies the Settings fingerprint once with `--fingerprint`.
That first verification depends on trusting the console session displaying the fingerprint. A
malicious deploy controlling the console can show a false fingerprint, so use a separately
recorded value if protecting against a malicious console deploy. If the verified value matches
an old pin, the origin is marked verified; if the account key changed, the owner must use
`--repin --fingerprint`.

## 16. Use my drive from the account vault (handoff d)

A second machine of the same person needs no key paste when the account vault already holds the
drive key (agents seal their keys to the account; see `docs/keys-and-recovery.md`).

- `/connect` builds the same `Vault` as the console. For a request that would create a new drive
  in an account that already has drives (`creates_drive`, `account_has_drives`, no offer, no
  previous permissions, no held key), the default choice becomes the user's existing drive:
  every drive that is not agent-only and has a slot in the unlocked vault, newest first, with a
  picker when there is more than one. The page follows the drive-list cursor (at most 20 pages
  of 100) before it chooses. Agent-only drives have no slot and are never offered. An explicit
  "Use a new drive instead" or "Use a recovery file instead" always wins over the vault.
- A key kept by "Keep this browser unlocked" opens the vault with no prompt. A locked vault shows
  the console's passphrase form (or its passkey form, when the account has a passkey this
  browser can use) inline, but only after the typed verification code matches the request's
  `public_key` (§15). Before that, no unlock form is shown and the unlock handler refuses, so
  the account private key is never unwrapped for an unverified request. On `/connect`, "Keep
  this browser unlocked" starts unticked. Approve waits for the unlock. No passphrase, a vault
  that fails to load, or an unlocked vault with no slotted drive fall back to the new-drive and
  paste flows (§12).
- On Approve the verification code is checked first (§15), exactly as before. Then the browser
  opens the drive key from its slot (`slotKey`), checks it against the drive with
  `verifyDriveKey` (§12), seals it to the request's `public_key` with `sealDriveKey` (§4), and
  posts the §12 approve body (`driveIds`, `scopes`, `sealedDriveKeys`, `writePaths`). The vault
  epoch is captured at `slotKey` and checked after each await and right before the POST: a lock
  in any tab, or leaving the page, aborts the approval and nothing is sent. When the drive has no
  file or trace inbox to check against (`unverifiable`), nothing is sealed until the user ticks
  "Connect anyway". The plaintext key lives only in a local variable of the approval call: never
  in React state, a URL, storage, a log or a request.
- The page drops the account private key and slots from memory and cancels a pending unlock on
  approval, Deny, "Use a new drive instead", "Use a recovery file instead", a new code, the
  request's expiry and leaving the page. A key the user chose to keep in this browser stays in
  IndexedDB and is restored for the next request.
- `/connect`, `/console` and `/authorize` send `X-Frame-Options: DENY` and
  `Content-Security-Policy: frame-ancestors 'none'`.
- The e2e test records, in both browser contexts it uses (the one kept unlocked and the one where
  the passphrase is typed), every request's method, URL, headers (`allHeaders`, including
  `Cookie`) and body, and every response's headers (including `Set-Cookie`). It samples cookies,
  localStorage, sessionStorage and IndexedDB values before and after approval, and checks that
  neither the drive key nor the passphrase appears in any of them.
