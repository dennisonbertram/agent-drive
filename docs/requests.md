# File request links

This page shows how to create a link that anyone can use to send you files, encrypted in their browser for you only. The sender needs no account and no software. Files land in a folder of your drive, and you open them with your drive key like any other file.

## Create a link

```sh
agent-drive request create --path /inbox/acme --expires-in 7d
```

The command prints JSON with `id`, `path`, the limits and `url`. Send `url` to the people who should send you files.

| Option         | Meaning                                                        | Default  | Range                                        |
| -------------- | -------------------------------------------------------------- | -------- | -------------------------------------------- |
| `--path`       | Folder the files land in.                                      | `/inbox` | Not under `/jobs` or a `.agent-drive` folder |
| `--expires-in` | How long the link works, as a number and `m`, `h` or `d`.      | `7d`     | 2m to 30d                                    |
| `--max-size`   | Largest file the link accepts, such as `500K`, `100M` or `2G`. | `100M`   | Up to `4G`                                   |
| `--max-files`  | Most files the link accepts.                                   | `20`     | Up to 1000                                   |
| `--max-total`  | Most bytes the link accepts in total.                          | `1G`     | Up to `50G`                                  |

Your API key needs the `read`, `write` and `share` scopes on the drive, and a write path that includes the folder if the key has write paths. The first link on a drive creates the drive's inbox, which needs a key without write-path restrictions; after that, a key confined to some folders can create links in them.

MCP: call `request_create` with optional `path`, `expiresAt` (ISO 8601), `maxFiles`, `maxFileBytes` and `maxTotalBytes`. See [MCP server and tools](mcp-tools.md).

## What the sender does

1. Opens the link.
2. Drops files on the page, or chooses them.

Each file shows its progress and then "Sent". The page encrypts every file in the browser before it uploads anything. If something goes wrong, the page says what in one sentence: for example the file is larger than the link accepts, the link expired or was turned off, the link is full, or your drive is full.

## Read what arrives

Files appear under the folder you chose, with the sender's file name. They are tagged `file-request` and listed under the agent `file-request`. Read them like any other file:

```sh
agent-drive ls --prefix /inbox/acme/
agent-drive get /inbox/acme/report.pdf --output ./report.pdf
```

The console, the MCP server and the Finder and Linux mounts open them too. Nothing extra is needed.

If a file with the same name already exists, the new file gets a short random suffix, such as `report-3f9a1c.pdf`. A sender can never replace or restore one of your files.

## List and turn off links

```sh
agent-drive request list
agent-drive request revoke <request id>
```

`request list` needs the same scopes as `request create`, and a key with write paths sees only links whose folder it can write, because a link's id is enough to send files. It shows each link's `id`, `path`, limits, `filesReceived`, `bytesReceived`, `expiresAt`, `revokedAt`, `createdAt` and `status`:

| Status        | Meaning                                                         |
| ------------- | --------------------------------------------------------------- |
| `active`      | The link accepts files.                                         |
| `full`        | The link reached its file or byte limit.                        |
| `expired`     | The expiry time has passed.                                     |
| `revoked`     | You turned the link off.                                        |
| `unavailable` | The drive's inbox changed, so the link no longer accepts files. |

The list does not include the URL. To hand out a link again, create a new one. Files already received stay in the drive after a link expires or is revoked.

## How it is encrypted

The link looks like `https://agentdrive.xyz/r/<request id>#p=<public key>`. The part after `#` is the public key of your drive's inbox. Browsers do not send it to the service. The sender's page checks that the service reports the same key, then encrypts each file with a fresh file key and seals that file key to the inbox public key. Only the inbox private key opens it, and that private key is stored encrypted under your drive key. The service stores ciphertext and never holds a key that opens it.

This is the same inbox that [Capture traces](trace-capture.md) uses for the OpenRouter webhook. The first `request create` on a drive creates the inbox if the drive has none, and every `request create` checks that the inbox opens with your drive key before it prints a link. Formats: [Encryption format](crypto.md#trace-inbox-v1-and-envelope-v2).

## What the service sees and limits

- **File names are visible.** Every path in a drive is metadata the service can see, and a received file's path includes the sender's file name. File contents are encrypted. The sender's page says so.
- The service also sees each file's encrypted size, when it arrived and which link it came through. The page shows senders no owner name and no folder path.
- Asking for an upload slot and saving an upload each count as one API operation on your account and are rate-limited per account (`SHARE_REQUESTS_PER_MINUTE`, default 60 per minute, counted separately from share links). Opening the page costs you no operation and is limited to 120 reads per minute per link.
- Stored files count against your drive quota and plan. An upload in progress reserves its size from the moment the sender asks for a slot until the file is saved, or until cleanup has removed an abandoned upload (a few minutes after its 10-minute slot ends). When your drive or plan is full, senders see "This link can't accept files right now" and nothing is stored; the message shows no plan or usage details.
- The service never tells a sender the stored name, so a sender cannot learn which names already exist in the folder.
- Link pages and APIs require HTTPS and send `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Robots-Tag: noindex` and `Strict-Transport-Security`.
- The audit log records requests against active links only, like share links.

See the [Threat model](threat-model.md) for who can do what with a link, and [Share links](sharing.md) to send a file the other way.
