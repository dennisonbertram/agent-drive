# Remote MCP for hosted assistants

The remote MCP server at `https://agentdrive.xyz/mcp` is the preferred way to connect any agent or assistant that can add a remote MCP server, including hosted assistants such as Claude, ChatGPT, OpenAI dots and Grok Bot. You add that address to the assistant, sign in to Agent Drive once, pick a drive, and the assistant can read and write that drive. An agent with a shell that cannot add a remote MCP server uses the [CLI](quickstart.md) instead.

Read [What the service can read](#what-the-service-can-read) before you connect a drive. Signing in is all an assistant needs, so the server keeps the drive's key for it, locked to that assistant's access.

## Add the server

Every assistant uses the same address and the same sign-in:

1. Add a remote (HTTP) MCP server with the URL `https://agentdrive.xyz/mcp`. Leave any client ID or secret fields empty; the assistant registers itself.
2. The assistant opens an Agent Drive page in your browser. Sign in if asked.
3. The page names the assistant and where it will send you back. Pick a drive:
   - **A new drive.** Your browser creates its key. The page then shows a recovery kit. Download or print it before you continue.
   - **An existing drive.** If the drive is not connected yet, give its key or its recovery file. The page checks the key against the drive's files, and the server checks it again. If the drive is already connected, the key is optional: without it, the assistant unlocks the drive with its saved recovery code (see [Recovery code](#recovery-code)).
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
- `share_get` takes only `url` and opens share links from this service (`https://agentdrive.xyz/s/...`). It returns printable UTF-8 text up to 64 KiB. The hosted server decrypts the share, so the link's key and the file text reach Agent Drive's server during the call; the link itself authorizes the read, and requests count against the share owner's allowance. Open links from other hosts, and larger or binary shares, with `agent-drive share get` or a browser, which decrypt on your machine.
- `driveId` is optional everywhere and defaults to the connected drive.
- Three tools exist only here: `recovery_code`, `unlock` and `recovery_kit` (see [Recovery code](#recovery-code)).
- The `account` tool shows the plan, subscription status, each allowance with current usage, and links to the billing page. Upgrades and payment happen only on the website; the assistant sends you to the billing page and cannot change the plan or take payment. When a write is refused for a plan limit, the error names the limit and gives the same link.

Requests count against your plan's operations, storage and rate limits like any other agent's, and appear under the assistant's name in the console's activity log.

## Recovery code

Each connection holds its own lock on the drive key. A connection approved without the key starts locked, and tools that need the key say so.

- **`recovery_code`** returns the assistant's recovery code for the drive, while the drive is unlocked. The server's instructions tell the assistant to save it once, with the drive ID, in its own memory. Calling again, from any connection of the same assistant, returns the same code, so a second connection or a malicious file cannot replace a saved code.
- **`unlock`** takes that code and unlocks the current connection. Through the service, a code works only together with a valid sign-in for the same account and drive. Keep it secret anyway: with a copy of Agent Drive's database and server secret, the code alone would open the drive.
- If the assistant has lost its code, reconnect and enter the drive key or recovery file on the approval page. To make a new code, revoke the assistant (console, Agents), reconnect with the key, and let it call `recovery_code` again.
- **`recovery_kit`** returns the drive's recovery kit, the same one the approval page shows for a new drive: drive name, drive ID, the drive key, and the recovery file contents. Ask the assistant for it to save the key, or to email it to you with its own email tool. Agent Drive sends no email and stores or logs nothing from the kit; the activity log only records that a kit was exported. It works only while the connection is unlocked. Anyone holding the key can read the drive, and unlike a connection, a key cannot be revoked.

## What the service can read

For a drive you connect this way, **the server handles the file contents while the assistant works**:

- Each stored copy of the drive key is encrypted with a server secret together with a credential only the assistant holds (its access token or its recovery code). The server keeps only hashes of tokens, so its stored data and its secret cannot open the key ([format](crypto.md#remote-mcp-key-escrow)).
- On each request from the assistant, the server opens the key in memory and encrypts or decrypts files for it. Keys, codes, tokens and file contents are never logged.
- A malicious or compromised server could still capture the key and files during a request. Anyone with the assistant's access token can use that drive through `/mcp` until you revoke the token.
- Drives connected before this locking had one copy encrypted with the server secret alone. It is replaced the next time each old connection calls, and deleted once a connection has its own copy and every unrevoked connection does. A drive whose connections are all revoked keeps it until you connect the assistant again or delete the drive. Database backups keep a deleted copy until those backups expire.

Drives you never connect keep the usual guarantee: the service stores only ciphertext and never receives their key. If a drive holds something no hosted service should handle, do not connect it; create a separate drive for the assistant instead. The full analysis is in [Threat model](threat-model.md#drives-connected-through-remote-mcp).

## Revoke access

The assistant's access token does not expire. To stop an assistant, open the console, go to API keys, and revoke its key (labelled with the assistant's name and "remote MCP"). That deletes the key's stored copy of the drive key. Revoking an agent revokes all of its keys and deletes its recovery codes.

Revoking one key keeps the assistant's recovery code, if it has one, so a later approval for that drive does not need the key. Every stored copy is deleted as soon as you delete the drive or your account.

## Recovery kit

The server's copies of the key are not a backup. Agent Drive cannot open them without the assistant, and if the server secret is ever lost, the assistant loses access. Keep the recovery kit the approval page shows for a new drive. With it you can open the drive in the console or with the CLI, connect other agents, and reconnect the assistant. See [Back up and recover your drive key](backup-and-recovery.md).

## For self-hosters

Remote MCP is off until `AGENT_DRIVE_MCP_SECRET` is set (at least 32 random characters). While it is unset, `/mcp`, the OAuth metadata, registration and the authorization code grant all return 404. Keep the secret in your secret manager, never change it, and never lose it: stored keys cannot be opened without it.

The server implements:

- `GET /.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` (RFC 9728), naming `{origin}/mcp` as the resource.
- `GET /.well-known/oauth-authorization-server` (RFC 8414).
- `POST /api/oauth/register` (RFC 7591) for public clients. Redirect URIs must be `https`, `http` on a loopback address, or a private-use scheme; `javascript:`, `data:`, `file:` and similar schemes are refused. Twenty registrations per IP address per hour.
- `GET /authorize`, the consent page, and `POST /api/oauth/token` with `grant_type=authorization_code`. PKCE with `S256` is required, codes are single-use and live 10 minutes, and a reused code revokes the token it issued. No refresh tokens.
- `POST /mcp`, Streamable HTTP in stateless JSON mode. A missing or invalid token gets a 401 with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. Only tokens issued by this flow are accepted; ordinary API keys are refused.
