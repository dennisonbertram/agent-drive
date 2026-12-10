# Remote MCP for hosted assistants

The remote MCP server at `https://agentdrive.xyz/mcp` is the preferred way to connect any agent or assistant that can add a remote MCP server, including hosted assistants such as Claude, ChatGPT, OpenAI dots and Grok Bot. You add that address to the assistant, sign in to Agent Drive once, pick a drive, and the assistant can read and write that drive. An agent with a shell that cannot add a remote MCP server uses the [CLI](quickstart.md) instead.

Read [What the service can read](#what-the-service-can-read) before you connect a drive. Signing in is all an assistant needs, so the service keeps the drive's key for it.

## Add the server

Every assistant uses the same address and the same sign-in:

1. Add a remote (HTTP) MCP server with the URL `https://agentdrive.xyz/mcp`. Leave any client ID or secret fields empty; the assistant registers itself.
2. The assistant opens an Agent Drive page in your browser. Sign in if asked.
3. The page names the assistant and where it will send you back. Pick a drive:
   - **A new drive.** Your browser creates its key. The page then shows a recovery kit. Download or print it before you continue.
   - **An existing drive.** If the drive is not connected yet, give its key or its recovery file. The page checks the key against the drive's files, and the server checks it again.
4. Approve. The browser returns to the assistant, which finishes signing in.

Where to add the URL:

- **Claude Code:** `claude mcp add --transport http agent-drive https://agentdrive.xyz/mcp`, then run `/mcp` in Claude Code and choose Authenticate.
- **Claude (claude.ai and the desktop app):** Settings, Connectors, Add custom connector, and paste the URL.
- **ChatGPT and OpenAI dots:** add a custom connector (or MCP server) in the connector settings and paste the URL. Some plans need developer mode turned on first.
- **Grok Bot:** add an MCP server with the URL. Grok Bot signs in through the `cursor://` callback it registers, which Agent Drive accepts.

Menu names change often. If you cannot find the setting, look for "connectors", "MCP" or "custom tools" in the assistant's settings.

## What the assistant can do

The assistant gets one drive with the `read`, `write`, `delete` and `share` scopes. Its tools are the same as the local MCP server's ([MCP tools](mcp-tools.md)), with these differences:

- There is no `download` tool, and `put` takes `text` only (up to 3 MiB), not `localPath`. The hosted server has no disk of yours to read or write.
- To upload many text files, the assistant uses `put_many`: up to 100 files and 3 MiB of text per call, each written like `put`, with per-file results. For a large folder on a machine with a shell, `agent-drive backup <dir>` is faster.
- `get` returns printable UTF-8 text up to 64 KiB. Use the CLI or the console for larger or binary files.
- `driveId` is optional everywhere and defaults to the connected drive.
- The `account` tool shows the plan, subscription status, each allowance with current usage, and links to the billing page. Upgrades and payment happen only on the website; the assistant sends you to the billing page and cannot change the plan or take payment. When a write is refused for a plan limit, the error names the limit and gives the same link.

Requests count against your plan's operations, storage and rate limits like any other agent's, and appear under the assistant's name in the console's activity log.

## What the service can read

For a drive you connect this way, **Agent Drive can read the file contents**:

- The approval page sends the drive key to the server. The server stores it encrypted with a server secret, bound to your account and that drive ([format](crypto.md#remote-mcp-key-escrow-v1)).
- On each request from the assistant, the server opens the key in memory and encrypts or decrypts files for it. Keys, codes and tokens are never logged.
- Anyone with the assistant's access token can use that drive through `/mcp` until you revoke the token. Someone who gets both the service database and the server secret could read connected drives.

Drives you never connect keep the usual guarantee: the service stores only ciphertext and cannot read them. If a drive holds something no hosted service should read, do not connect it; create a separate drive for the assistant instead. The full analysis is in [Threat model](threat-model.md#drives-connected-through-remote-mcp).

## Revoke access

The assistant's access token does not expire. To stop an assistant, open the console, go to API keys, and revoke its key (labelled with the assistant's name and "remote MCP"). Revoking an agent revokes all of its keys.

Revoking does not delete the key the server stores for the drive, so a later approval for that drive does not ask for the key again. The stored key is deleted as soon as you delete the drive or your account.

## Recovery kit

The server's copy of the key is not a backup. Agent Drive cannot give it back to you, and if the server secret is ever lost, the assistant loses access. Keep the recovery kit the approval page shows for a new drive. With it you can open the drive in the console or with the CLI, connect other agents, and reconnect the assistant. See [Back up and recover your drive key](backup-and-recovery.md).

## For self-hosters

Remote MCP is off until `AGENT_DRIVE_MCP_SECRET` is set (at least 32 random characters). While it is unset, `/mcp`, the OAuth metadata, registration and the authorization code grant all return 404. Keep the secret in your secret manager, never change it, and never lose it: escrowed keys cannot be opened without it.

The server implements:

- `GET /.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` (RFC 9728), naming `{origin}/mcp` as the resource.
- `GET /.well-known/oauth-authorization-server` (RFC 8414).
- `POST /api/oauth/register` (RFC 7591) for public clients. Redirect URIs must be `https`, `http` on a loopback address, or a private-use scheme; `javascript:`, `data:`, `file:` and similar schemes are refused. Twenty registrations per IP address per hour.
- `GET /authorize`, the consent page, and `POST /api/oauth/token` with `grant_type=authorization_code`. PKCE with `S256` is required, codes are single-use and live 10 minutes, and a reused code revokes the token it issued. No refresh tokens.
- `POST /mcp`, Streamable HTTP in stateless JSON mode. A missing or invalid token gets a 401 with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. Only tokens issued by this flow are accepted; ordinary API keys are refused.
