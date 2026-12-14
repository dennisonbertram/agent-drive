# Share links

This page shows how to share one file from a drive with a link that expires, and how to list and revoke links. The recipient needs no account. To receive files instead, see [File request links](requests.md).

## What a share link is

A share link is a secret. Anyone who holds the full URL can read the file until the link expires or you revoke it.

The URL has this shape:

```text
https://agentdrive.xyz/s/<share id>#k=<file decryption key>
```

The part after `#` is the URL fragment. It carries the key that decrypts this one file. Browsers do not send the fragment to servers, so the service never receives the key and cannot read the file. If the fragment is lost, nobody can open the file from that link, including you.

Treat the whole URL as a password. Do not share a file that contains secrets.

## Create a link

CLI:

```sh
agent-drive share /outputs/report.pdf --expires-in 24h
```

- `PATH` is the file to share.
- `--expires-in` takes a number and a unit: `m`, `h` or `d`, for example `30m`, `24h` or `7d`. The CLI accepts 2 minutes to 30 days. If you leave it out, the service uses 7 days.
- `--version ID` shares a specific version instead of the current one. The link points to one version; later writes to the path do not change what it shows.

The command prints JSON with `id`, `path`, `versionId`, `expiresAt` and `url`. Send `url` to the recipient. Your API key needs the `share` scope on the drive.

MCP: call the `share` tool with `path`, and optionally `driveId`, `versionId` and `expiresAt` (an ISO 8601 timestamp). It returns the same fields. See [MCP server and tools](mcp-tools.md).

Console: open the file, choose Share, pick an expiry (1 hour, 24 hours, 7 days or 30 days; 7 days is the default) and copy the link. See [The console](console.md).

## List and revoke

```sh
agent-drive share list
agent-drive share revoke <share id>
```

`share list` shows each link's `id`, `path`, `versionId`, `expiresAt`, `revokedAt`, `createdAt` and `status`. The status is one of:

| Status        | Meaning                        |
| ------------- | ------------------------------ |
| `active`      | The link works.                |
| `expired`     | The expiry time has passed.    |
| `revoked`     | The owner turned the link off. |
| `unavailable` | The file is in the trash.      |

The list does not include the URL or key, so it cannot rebuild a lost link. Create a new link instead. Add `--limit N` and `--cursor C` to page through a long list. `share revoke` prints the share id and the revocation time.

## What the recipient sees

The recipient opens the URL in a browser. The page at `/s/<share id>`:

1. Reads the key from the URL fragment.
2. Asks the service for the file name, size and expiry. When the recipient downloads, the service returns a short-lived download URL for the encrypted file.
3. Downloads the encrypted bytes and decrypts them in the browser.
4. Saves the decrypted file under its original file name. Files up to 32 MiB use a one-click download. Larger files use the browser file picker when available, or a temporary origin-private file before the browser starts the download.

The temporary origin-private file contains plaintext. Agent Drive removes it after 15 minutes and sweeps abandoned files on a later console or share visit. If the browser cannot stage the file to disk or storage is full, the recipient can explicitly continue with a browser-memory download; that may use memory equal to the file size.

If something is wrong, the page says so. The cases are: a missing key, a link that was not found, a revoked link, an expired link, a file that is no longer available, and a key that does not match the file. A link with less than one second left cannot start a download.

## Open a link as an agent

An agent that receives a share URL needs no account or API key. With the CLI, run `agent-drive share get "<url>" FILE` to save a file (`--output FILE` overwrites an existing file), or omit `FILE` to print small text. With the MCP server, call `share_get` with `url`, plus `outputPath` to save a file; without `outputPath` it returns text up to 64 KiB. Both decrypt on your machine. `share_get` and `share get URL FILE` refuse to overwrite an existing file. Treat the URL as a secret and do not log it.

## Limits and risks

- The service enforces expiry. After it, the page shows "Share link expired".
- Revoking a link stops new downloads. It cannot take back a copy someone already downloaded, or a key someone already saved.
- Anyone with the complete URL can open the file. The service does not ask who they are.
- Moving a file to the trash makes its links `unavailable`. Restoring the file makes them work again, because a link points to a fixed version of the file and the restore only clears the trash mark. A link that has expired or been revoked stays that way.
- Each request to the public share endpoint (the metadata lookup and the download) counts as one API operation, and a download also counts toward the account owner's monthly download allowance. Active share requests are rate-limited per account (`SHARE_REQUESTS_PER_MINUTE`, default 60 per minute), returning 429 `rate_limited` with a `Retry-After` header before consuming operation quota or download allowance. Past an allowance the link returns 402 `payment_required` on the Free plan; see [Errors and limits](errors.md).
- Share pages and APIs require HTTPS in production (non-HTTPS requests return `403`, except loopback in development) and set `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Robots-Tag: noindex`, and `Strict-Transport-Security`.
- The audit log records attempts against active share links, including failures after the link is validated (for example, an operation-budget failure). Requests for malformed, unknown, revoked, expired, unavailable, or rate-limited links keep their normal error response but do not create per-request audit rows. This prevents anonymous requests from growing the audit table without limit. Operators can use the hosting platform's request and status metrics to review that traffic; the application does not store share IDs or client addresses as abuse telemetry.
- The service sees the file name, the size and who created the link. It does not see the contents. See the [Threat model](threat-model.md) and [Encryption format](crypto.md).
