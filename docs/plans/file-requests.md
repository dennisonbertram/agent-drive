# File request links (design note)

A file request link lets anyone send files into a drive without an account. The sender's browser encrypts each file for the drive owner only. The service stores ciphertext it cannot open, and it never receives a key that opens it.

## Reuse: the trace inbox already does "anonymous write sealed to the drive"

The [trace inbox](../crypto.md#trace-inbox-v1-and-envelope-v2) is a per-drive P-256 key pair whose private key is wrapped under the drive key. Anyone who holds only the public key can seal a file key to it (envelope v2). Every reader already opens envelope v2 with the normal drive key: the CLI (`ls`, `get`, sync), the MCP server, the Finder and FUSE mounts (all through `client.ts`) and the console (`open-version.ts`). So a file request upload is an ordinary `ADRV v1` file whose wrapped key is an envelope v2 sealed to the drive's inbox. **No new crypto primitive, format or envelope version is added.** The sender page calls the existing `sealStream` (ADRV v1 body) and `sealFileKeyToInbox` (envelope v2). The owner reads uploads with zero extra steps.

## The link

`https://<origin>/r/<request id>#p=<inbox public key>`

- `request id`: 16 random bytes, base64url (22 characters), like a share id.
- `p`: the inbox's 65-byte raw P-256 public key (87 characters). It is in the fragment, so browsers never send it to the service. The public key is not secret; it is in the fragment so the sender's page seals to the exact key the owner's client verified, and not to whatever key the service returns. The page fetches `keyId` and `driveId` from the service and refuses to upload when the service's public key differs from the fragment.

## Owner flow (`agent-drive request create`)

1. The client fetches the drive's inbox. If the drive has none, it creates one with the existing `createTraceInbox` and stores it through a new bearer route (`POST drives/:id/trace-inbox` for API keys with `read`, `write` and `share` on the drive; create-only, so it never replaces an inbox).
2. The client runs the existing `verifyInboxKeypair` with its drive key. If the inbox does not open with the drive key, or the pair does not match, it stops (fail closed).
3. It sends the verified record with `POST drives/:id/requests`. The service checks it equals the stored record and binds the request to `inbox_key_id` and `inbox_record_hash` (the same digest as webhook tokens). If the stored record changes later, uploads stop with 409 instead of sealing to a record the owner never verified.
4. It prints one URL. `request list` and `request revoke ID` mirror `share list` and `share revoke`.

## Sender flow (`/r/<id>`)

Two steps: open the link, drop or choose files. For each file the page generates a random file key, encrypts the file (`sealStream`), seals the file key (`sealFileKeyToInbox`), asks the service for an upload slot (`POST /api/requests/:id/uploads` with name, ciphertext size and envelope), uploads the ciphertext to the presigned URL with progress, then commits (`POST /api/requests/:id/uploads/:uploadId`). Errors are one sentence per case.

## Where an upload lands

- Path: `<folder>/<sanitized name>`. If a live, trashed or directory entry already holds that path, the service adds `-<6 random hex>` before the extension. The name is chosen at commit under the drive lock and never returned to the sender. The commit claims the slot before copying, uses create-only mode, and is idempotent, so an upload never overwrites or restores an owner file.
- Attributed to an agent named `file-request` (like `openrouter` for webhooks), tagged `file-request`.
- Name sanitizing: last path segment only, Unicode NFC, control characters, `/`, `\` and leading dots removed, at most 120 UTF-8-safe characters, `file` when nothing is left.

## Server-visible metadata

The file name is **plaintext**, because every drive path is plaintext metadata and readers list by path. Encrypting names would need a new format and would break `ls`, search and the mounts. The sender page says so in one line. The service also sees ciphertext sizes, upload times and which link was used. It does not see contents or file keys.

## Abuse limits

- Per link: `max_files` (default 20, at most 1000), `max_file_bytes` (plaintext, default 100 MiB, at most 4 GiB so the ciphertext fits one presigned PUT), `max_total_bytes` (default 1 GiB, at most 50 GiB). Pending uploads count against the link limits and against the shared drive-quota and account write-budget reservations (with `upload_intents`) until the cleanup worker deletes their staging object and row; the commit re-checks the limits under the request row lock. Metadata reads use a per-link limit and no owner operation; billing errors reach senders as a generic message.
- Expiry 2 minutes to 30 days (default 7 days), and revocation.
- Rate limit: the share pattern (`enforceShareRateLimit`) counted on its own action, `request.access`, per account (`SHARE_REQUESTS_PER_MINUTE`, default 60). Each public request also reserves one operation of the owner's budget.
- Storage: the owner's drive quota and write budget are checked when the slot is issued and again at commit. Errors: `quota_exceeded` ("The owner's drive is full"), `payment_required` ("The owner's plan limit is reached").
- Content-type neutral: the service sees only ciphertext; it never sniffs or serves the uploaded type.
- Envelope format check: the service accepts only a canonical 183-character envelope v2 with an uncompressed ephemeral point.
- Audit rows only for valid, active links, like shares. HTTPS only, `no-store`, `noindex`, `no-referrer`, HSTS on `/r/*` and `/api/requests/*`.

## Threat-model additions

- A link holder can write new files into one folder up to the limits. It cannot read, list, overwrite, rename or delete anything, and it cannot see the folder path or other senders' uploads.
- A sender cannot read another sender's upload, because only the inbox private key opens it, and that key is wrapped under the drive key.
- The owner's drive key and inbox private key never leave the owner's client.
- An agent with `write` and `share` but without the drive key can create the drive's inbox first with a key pair it controls. Owner clients and the console then refuse it (`verifyInboxKeypair` fails), so this is a denial of the request and webhook features for that drive, not a read. The service does not replace an inbox; this is accepted in the same way as the account-key slot case.
- A malicious service could serve page code that seals to its own key; the fragment check does not protect against a malicious deploy (same as share links and the console).
- The page shows no owner name, so a link proves nothing about who made it.
