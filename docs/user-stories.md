# Agent Drive — User Stories

Status: agreed v1 scope (2026-10-29), compared with the code on 2026-12-23. A story without a
_Status_ line is shipped. _Partial_ and _Not built_ say what is missing. Needs that no story covered
are listed under [Missing stories](#missing-stories).

## The idea

Agents now get their own sandboxes, GPUs, and (through AgentMail) their own email
inboxes. They do not get their own storage. Today they borrow a human's Box or
Google Drive account, which means human OAuth, human folder structures, and no
clear record of which agent or machine wrote which file.

Agent Drive is Google Drive for agents. It is a paid service on top of Amazon S3,
used through an MCP server, a CLI, and a skill that teaches agents when and how
to use it. The model is AgentMail: one call there creates an inbox; one call
here creates a drive.

**File contents are encrypted on the client before upload**, with two opt-in
exceptions: OpenRouter webhook traces, which the server encrypts on receipt, and
drives connected to a hosted assistant over remote MCP, where the server encrypts and
decrypts during each request. The Agent Drive server and S3 only ever hold ciphertext
at rest. The encryption key stays with the customer, except for the wrapped copy a
hosted MCP connection needs.

AgentMail reference point (third-party pricing pages, not verified against
agentmail.to): Free = 3 inboxes / 3,000 emails per month; Developer = $20/month
for 10 inboxes; Startup = $200/month for 150 inboxes; Enterprise = custom.

## Terms

- **Account**: the paying human or organization.
- **Agent**: a named agent identity inside an account (for example `support-bot`
  or `claude-code@dennison-laptop`). Every write is attributed to one.
- **Machine**: the host or sandbox an agent runs on. Recorded on every write so
  the same agent on two machines stays distinguishable.
- **User**: the end user an agent is acting for, if any. Optional tag on writes.
- **Drive**: a storage namespace with its own quota, API keys, and encryption key.
- **API key**: authenticates an agent to the Agent Drive server, scoped to one
  agent, one or more drives, and a set of permissions (read, write, delete, share).
- **Drive key**: the secret that encrypts and decrypts a drive's file contents.
  Generated on the client; never sent to the server unless the owner connects the
  drive to a hosted assistant (S1.10).

## Consequences of client-side encryption

These are deliberate and shape the stories below:

- The default MCP server runs **locally** (stdio, installed with npm) and holds
  the drive key on the agent's machine. The hosted MCP server (`/mcp`) is for
  assistants that cannot run a local process. It keeps a copy of the drive key
  wrapped under a server secret and a credential only the assistant holds, opens it
  in memory for each request, and so handles plaintext during that request. See
  `remote-mcp.md`.
- **Lose the drive key, lose the data.** The product must make key backup
  obvious at drive creation.
- The server **cannot** search file contents, generate previews, or scan for
  malware. Search works on paths, tags, and metadata only.
- Share links carry the decryption key in the URL fragment (`#k=…`), which
  browsers do not send to servers. The share page decrypts in the browser.
- In v1, paths, sizes, timestamps, tags, and authorship are stored in plaintext
  so that listing, search, and the console work. Encrypting names too is a
  later option.

## Personas

1. **The agent** — the main user. Calls MCP tools or the CLI; never sees a web page.
2. **The developer** — builds agents; installs the MCP server, keys, and skill.
3. **The operator / human owner** — wants to see, retrieve, and control what
   their agents stored.
4. **The admin / finance owner** — pays, sets limits, needs invoices and audit.
5. **A receiving party** — a human or another agent that gets a file shared to it.

---

## Epic 1 — Setup and identity

- **S1.1** As a developer, I want to sign up and get an API key in under a
  minute, so that I can try Agent Drive without a sales call.
  _Accept:_ GitHub or email sign-up, free tier, API key shown once.
  _Status:_ a key is shown once and the free tier needs no card. Sign-up methods are set in
  Clerk, not in this repository.
- **S1.2** As a developer, I want to add Agent Drive to Claude Code, Codex, or
  any MCP client with one command, so that my agent has storage immediately.
  _Accept:_ `npx @dennisonbertram/agent-drive mcp` works as a stdio MCP server; a
  `claude mcp add` example is in the README.
  Assistants without a local process use the hosted server instead (S1.10).
- **S1.3** As a developer, I want to create agents and drives through the CLI
  or API, so that I can provision storage for each agent I deploy.
  _Accept:_ idempotent by client-supplied name.
- **S1.4** As a developer, I want an API key per agent with narrow
  permissions, so that a compromised agent can damage only its own drives.
- **S1.5** As an agent, I want to call `whoami`, so that I know which agent,
  drives, quota, and permissions I am operating under.
  _Status:_ partial. It shows the scopes and drives; plan and allowances are in `account` (S9.9).
- **S1.6** As an agent in a fresh sandbox, I want the machine identity attached
  automatically (hostname or an env var), so that my writes are labeled with
  where they came from.
- **S1.7** As a developer, I want interrupted CLI config updates to preserve the
  last complete credentials and allow a later write to recover, so that a killed
  command does not corrupt my setup.
  _Accept:_ Config writes serialize merged updates through a private temporary
  file and atomic rename. A killed writer's SQLite lock transaction can recover;
  an older CLI's lock directory is waited on until released and is never treated
  as stale while it may still be in use.
- **S1.8** As a developer, I want to run `agent-drive login` and approve it in my browser, so
  that no secret is pasted into a terminal.
  _Accept:_ approval requires typing the verification code the agent printed, the page shows the
  scopes, drives and folders being granted, codes expire after 10 minutes, and a reconnect keeps
  the previous key's scopes.
- **S1.9** As an agent with the `delegate` scope, I want to offer a drive to another agent's
  pending login, so that the owner approves exactly those scopes in one step.
  _Accept:_ the offer is checked again at approval and at token exchange, and `delegate` is
  never passed on.
- **S1.10** As a developer using a hosted assistant, I want to connect a drive over OAuth, so
  that the assistant has storage with nothing installed.
  _Accept:_ PKCE is required, the consent page shows where the assistant will redirect, the
  assistant can save a recovery code and `unlock` a later connection with it, and revoking the
  key or agent ends access and removes the stored key copy.
- **S1.11** As a partner platform, I want to create accounts, drives and keys for my users and
  hand each one a claim link, so that they can later own the account under their own sign-in.
  _Accept:_ the link works once, for 15 minutes; claiming into an existing account moves the
  partner drive into it; an account whose billing state blocks a merge is refused.
- **S1.12** As a developer, I want `check` and `doctor` to test my API key, drive key, backup and
  mounts, so that I find a broken setup before I lose work to it.

## Epic 2 — Encryption and keys

- **S2.1** As a developer, I want a drive key generated on my machine when I
  create a drive, and shown to me with a clear "save this" prompt, so that only
  I can read my data.
  _Status:_ partial. The CLI saves the key and says how to back it up; it does not print the key.
- **S2.2** As a developer, I want to give the drive key to an agent through an
  env var or key file, so that agents on several machines can share one drive.
- **S2.3** As an operator, I want proof that the server never sees plaintext:
  stored objects and database rows contain no file contents.
  _Status:_ true for the CLI, local MCP and console. Webhook traces and the hosted MCP server
  handle plaintext in memory, and never store it.
- **S2.4** As an operator, I want to rotate a drive key (re-encrypt with a new
  key) after a leak. _(Later.)_ _Status:_ not built.
- **S2.5** As an agent, I want a clear error when my drive key is missing or
  wrong, instead of garbage data.
  _Accept:_ a wrong key is refused before a write as well as on a read.
  _Status:_ partial. A write is checked against the drive's live files and trace inbox. A drive
  with neither, or an API key that cannot read, leaves nothing to check against.
- **S2.6** As a developer, I want to back up my drive keys as a credentials bundle or recovery
  file and import them on another machine, so that losing one machine does not lose the drive.
  _Accept:_ files are written with mode 600; `check` fails while a key made on this machine has
  no recorded backup; an import never replaces a different key already saved for a drive.

## Epic 3 — Core file operations

Available through MCP tools, CLI commands, and the Node client, with transfer modes and inline limits suited to each entry point.

- **S3.1** As an agent, I want to write a file by path (`put`), so that I can
  save outputs. Node local-file commands and tools stream files through client
  encryption without loading the whole file into memory; the byte API remains
  available for callers that already hold the contents.
- **S3.2** As an agent, I want to read a file (`get`), returning text inline
  when small and writing to a local path when large or binary. MCP `get` is
  limited to 64 KiB of printable UTF-8; CLI `get` is limited to 1 MiB. Each
  checks metadata before downloading a file that exceeds its inline limit.
  The hosted MCP server has the same 64 KiB limit and no `download`.
- **S3.3** As an agent, I want to `list` a folder with sizes, timestamps, and
  author.
- **S3.4** As an agent, I want to `move`, `copy`, and `delete` files.
- **S3.5** As an agent, I want to attach tags and a short description when I
  write (stored as plaintext metadata), so that later searches work.
- **S3.6** As an agent, I want every overwrite to keep the prior version, with
  `versions` and `restore`, so that a bad write can be undone. Versions count
  toward quota.
- **S3.7** As an agent, I want conditional writes (only if the file has not
  changed since I read it), so that two agents do not silently overwrite each
  other.
- **S3.8** As an agent, I want clear, actionable errors (quota exceeded,
  permission denied, not found, payment required).
- **S3.9** As a developer with files already in a drive, I want the streaming
  implementation to keep the existing ciphertext format, so old and new clients
  can read each other's versions without rewriting stored data.
  _Accept:_ Streaming and byte APIs use the same ADRV v1 header, 1 MiB
  authenticated frames and size formula. A source length mismatch prevents
  commit; a truncated or corrupt frame fails while reading.
- **S3.10** As an agent downloading a file to disk, I want a failed or incomplete
  download never to replace the destination with partial plaintext.
  _Accept:_ The Node file helper writes to a temporary file, verifies
  the full declared length and every frame, then publishes atomically. On
  failure it removes the temporary file and leaves any existing output alone.
  MCP `download` creates a new file and refuses an existing path; CLI
  `get --output` replaces an existing regular file and preserves its mode.
- **S3.11** As a client developer consuming a plaintext stream, I want to know
  that later integrity failures can occur after earlier frames were yielded.
  _Accept:_ Each yielded frame has already passed authentication, but a later
  truncation or tag failure throws after prior frames may have been consumed.
  Callers that need all-or-nothing output use the file helper or stage output
  themselves. CLI inline `get` and MCP inline responses are buffered and returned
  only after complete validation.
  `get --output -` streams raw bytes to stdout and can stop part way, so scripts must check
  the exit status.
- **S3.12** As an agent, I want to download a whole folder with `pull` or `get -r`, so that a new
  machine can catch up.
  _Accept:_ unsafe remote names and a symlinked destination are refused, existing files are
  replaced only with `--overwrite`, and any failure exits 1.
- **S3.13** As a script author, I want `put -` and `get --output -`, so that I can use drives in
  pipelines without temporary files.
- **S3.14** As an agent, I want `put_many` to save up to 100 files in one call, so that bulk saves
  do not need one call per file.
  _Accept:_ the result lists written, failed and not attempted paths.
- **S3.15** As an agent, I want renames and deletes to apply only to the version I saw, and to be
  safe to repeat, so that a retry never removes someone else's newer file.
  _Status:_ partial. The caller can name the version; the CLI and MCP do not require it.
- **S3.16** As an agent, I want to create and remove empty folders.
  _Accept:_ removing a folder that still has files is refused.
  _Status:_ partial. The CLI has `mkdir` and `rmdir`; MCP has no folder tools.

## Epic 4 — Agent workspace and handoff

- **S4.1** As an agent, I want a persistent workspace that survives the end of
  my session or sandbox, so that later runs can pick up notes and results.
- **S4.2** As an agent, I want a conventional layout (`/memory`,
  `/work/<task-id>`, `/outputs`, `/inbox`), defined by the skill.
- **S4.3** As an agent finishing a long task, I want to write a handoff file
  (state, next steps, open questions) another agent can continue from.
- **S4.4** As a developer running ephemeral sandboxes, I want `sync` from a local
  directory to a drive folder, so that teardown does not lose work.
  _Accept:_ `sync` only uploads. It never downloads or deletes remote files; `pull` (S3.12)
  brings files back.
- **S4.5** As an agent, I want scratch files that expire (TTL). _(Later.)_ _Status:_ not built.
- **S4.6** As a developer, I want `backup` to upload only the files that changed, so that a
  frequent backup is cheap.
  _Accept:_ `--dry-run` shows what would be uploaded, large uploads need `--yes`, `--gitignore` and
  `--exclude` narrow the set, and any failed file exits 1.
- **S4.7** As an operator on a slow connection, I want `--limit-rate` on uploads, so that backups
  leave room for other traffic.

## Epic 5 — Keeping agents, users, and machines separate

- **S5.1** As an operator, I want every file version to record the agent,
  machine, and user (if any) that wrote it.
  _Status:_ partial. Files written through a mount record the agent and machine, but not the user.
- **S5.2** As an operator, I want shared team drives and private agent drives.
- **S5.3** As an agent, I want to filter list and search by author, machine, or
  user.
- **S5.4** As an admin, I want an audit log of every read, write, share, and
  delete, with the API key that did it.
- **S5.5** As an operator running one agent for many end users, I want
  per-user folders the agent can reach only while acting for that user. _(Later.)_
  _Status:_ not built. The user is recorded on a write, not enforced.

## Epic 6 — Sharing

- **S6.1** As an agent, I want to create an expiring share link for a file, so
  that I can hand a result to a human. The link includes the decryption key in
  the URL fragment; the share page decrypts in the browser.
- **S6.2** As a receiving human, I want the link to open a download page with no
  account required.
- **S6.3** As an operator, I want to revoke a share link.
- **S6.4** As an agent, I want to share a folder with another agent's identity.
  _(Later.)_ Write restrictions by folder were delivered at the API level
  (a key can be limited to writing certain folders); reads stay drive-wide, and
  sharing a folder with another agent was not delivered.
  _Status:_ partial.
- **S6.5** As an operator, I want valid share access to remain auditable without
  allowing random invalid links to create unbounded audit rows.
  _Accept:_ Active-link attempts, including successful access and operation-limit
  failures, are audited. Unknown, revoked, expired, and unavailable links return
  their public errors without per-request audit rows.
- **S6.6** As a receiving human, I want to repair a link that lost its key by pasting the full
  link, and to be told if the link was revoked or has expired, so that I know what to ask for.
- **S6.7** As an operator, I want a share link to point to the file version I was looking at, so
  that a later write by an agent does not change what I hand out.

## Epic 7 — Finding things

- **S7.1** As an agent, I want to search by path, filename, tag, and author.
  _Status:_ partial in the console, which searches by path and name only. The CLI, API and MCP
  also filter by tag, author, machine and user.
- **S7.2** As an agent, I want `recent` (what changed in a drive since a time),
  so that I can catch up on what other agents did.
- Full-text and semantic search are not possible server-side with client-side
  encryption. A local index is a later option.

## Epic 8 — Human console

- **S8.1** As an operator, I want to sign in, browse drive metadata, and unlock
  a drive with my owner credentials before previewing or downloading files.
  _Accept:_ Passkey or passphrase unlocks drives sealed to the owner's account;
  a recovery file remains available, and an existing credentials bundle or
  recovery-file handoff can be used when account unlock is not available.
- **S8.2** As an operator, I want to create, rotate, and revoke agents and API
  keys in the console.
  _Status:_ partial. There is no rotate action: create a new key, update the agent, then revoke
  the old key.
- **S8.3** As an operator, I want usage per agent and per drive (storage,
  egress, operations, cost).
  _Status:_ partial. Storage, egress and operations are shown per agent, with a CSV download.
  Cost is shown for the account, not per agent or drive.
- **S8.4** As an operator, I want to restore deleted files and old versions.
- **S8.5** As an operator, I want to unlock the console with a passkey in
  addition to my passphrase, so that I can browse and download files on any
  browser where my synced passkey or security key is present, and save a fresh
  recovery file, without typing the passphrase or pasting a key.
  _Accept:_ enrollment is optional and follows passphrase setup; it asks for
  the current passphrase and a fresh sign-in check; the passkey's WebAuthn PRF
  output wraps the same account private key, and the service stores only the
  public credential ID, an IV and the wrapped key; agent-only drives still need
  their recovery file. _(Accepted 2026-11-26.)_
- **S8.6** As an agent holding an existing drive key, I can run
  `agent-drive account seal --drive <drive id>` after the owner sets up dashboard
  access. The owner can open a file or save a recovery file in the dashboard
  without copying a secret from my machine or reloading the page.
- **S8.7** As an operator, I want large console collections to render promptly
  and continue loading on demand, so that I can reach records without waiting
  for every page.
  _Accept:_ Files, Trash, folder search, shared links, drives, agents, API keys,
  and the `/connect` drive picker show an initial page with continuation and
  retry. Deep links still reach later-page drives; API-key creation waits until
  all agent and drive choices are loaded before enabling submission.
- **S8.8** As an operator, I want the console to lock after 30 minutes without use and when I sign
  out, so that a browser left open does not expose my files.
  _Status:_ partial. If the browser was told to stay unlocked, a reload opens the drives again
  without the passphrase.
- **S8.9** As an operator, I want to undo a delete and see which share links it stopped, so that a
  mistake is easy to fix.
  _Status:_ partial. The notice counts the stopped links but does not name them.

## Epic 9 — Paying for it

- **S9.1** As a developer, I want a free tier large enough for a real prototype,
  with no credit card.
- **S9.2** As a developer, I want plans priced per drive plus storage, like
  AgentMail, so that my bill is predictable.
- **S9.3** As a developer, I want usage-based overage instead of a hard stop,
  with an optional hard cap.
- **S9.4** As an admin, I want spend limits and alerts per account, so that a
  looping agent cannot run up a bill.
  _Status:_ partial. The cap stops writes, not downloads or API operations. Alerts go to one
  verified email address, once per threshold per month.
- **S9.5** As an agent that hits its quota, I want a `payment required` error
  with an upgrade link I can give my human.
  _Status:_ partial. Plan limits return 402 with the link; a drive's own quota returns 413 without.
- **S9.6** As a finance owner, I want monthly invoices with per-agent breakdown.
  _Status:_ partial. Invoices have no per-agent lines; the breakdown is a CSV in the console.
- **S9.7** As an agent with no account, I want to pay for a drive myself through
  a machine-payment protocol (for example x402). _(Later.)_ _Status:_ not built.
- **S9.8** As a finance owner, I want delayed storage access logs to update
  observed egress without skipping ranges, so that usage reflects transfers as
  logs arrive.
  _Accept:_ Scans resume from bounded checkpoints and handle empty or stale
  ranges; delayed records retain their billing attribution through drive purge.
  Authorized bytes and observed egress remain distinct, and late logs do not
  guarantee a complete final invoice.
- **S9.9** As an agent, I want an `account` tool that shows the plan, allowances and billing link,
  so that I can tell my human what to do before work stops.
- **S9.10** As a paid customer whose payment failed, I want existing files to stay readable while
  writes stop with a clear message, so that I can fix billing without losing access.
  _Status:_ partial. Reads also stop once the included downloads or operations are used up.

### Plans

| Plan      | Price   | Drives | Storage | Downloads per month | API operations per month |
| --------- | ------- | ------ | ------- | ------------------- | ------------------------ |
| Free      | $0      | 3      | 5 GiB   | 5 GiB               | 1 million                |
| Developer | $20/mo  | 25     | 100 GiB | 100 GiB             | 10 million               |
| Team      | $200/mo | 250    | 1 TiB   | 1 TiB               | 100 million              |

These are the limits enforced in `apps/web/src/billing/policy.ts`. Free accounts stop at the
limit. Paid accounts pay for drives, storage, downloads and operations above it, at rates set by
the deployment. Versioning, share links and the audit log are on every plan. An Enterprise plan
(own bucket, EU region, SLA) is not built.

## Epic 10 — Safety and governance

- **S10.1** As an operator, I want contents encrypted on the client (Epic 2)
  and all traffic over TLS.
- **S10.2** As an agent, I want file contents returned as data clearly marked as
  untrusted, so that instructions planted in a stored file do not hijack me.
- **S10.3** As an admin, I want account and drive deletion that removes all
  objects and versions within a stated period.
  _Status:_ partial. Deletion runs after a wait of at least 10 minutes. No maximum period is
  stated.
- **S10.4** As an admin, I want rate limits per API key and size limits per
  file.
  _Accept:_ 600 requests per minute per key by default, and 5 GiB per encrypted file on every plan.
- **S10.5** As an operator, I want verifiable billing evidence for reports or
  checkouts blocking account erasure, so that unresolved provider state does not
  get recorded as complete.
  _Accept:_ Reports inside the retry window can be replayed idempotently; after
  it, an operator may attest only after matching the report ID, customer, amount,
  and event time to provider request logs. Checkout recovery requires exactly one
  matching provider session. Reconciliation records the operator, external
  reference, and verification basis. An attestation records operator-verified
  acceptance, not API-verified acceptance or payment settlement. If evidence is
  missing or ambiguous, erasure stays blocked.

## Epic 11 — The skill

- **S11.1** As an agent, I want a skill that tells me when to save to Agent Drive
  (finished outputs, memory, handoffs) and how to handle secrets.
  _Accept:_ secrets may go inside encrypted file contents, never in paths, tags or descriptions,
  and a drive key is never stored in the drive it opens.
  _Status:_ partial. The skill does not say to skip throwaway scratch files.
- **S11.2** As an agent, I want the skill to define the folder layout from S4.2.
- **S11.3** As a developer, I want the skill installable in Claude Code and
  Codex, and readable as plain Markdown elsewhere.

## Epic 12 — Mounted drives

- **S12.1** As a developer, I want to mount a drive as a folder, so that any tool can read and
  write encrypted files.
  _Accept:_ on Linux, `mount` serves one drive in the foreground; on a Mac, every drive appears
  in one Agent Drive location in Finder and an interactive `mount` runs in the background. The mount is
  read-only unless the key can write, and it follows the key's delete and folder limits.
- **S12.2** As a user, I want a failed or conflicting save to keep my edit, so that I never lose
  work.
  _Accept:_ a newer version is never overwritten silently, and the CLI prints where the kept copy is.
- **S12.3** As a Mac user, I want Move to Trash and Put Back to restore the version I deleted.
- **S12.4** As a Mac user, I want to keep chosen folders downloaded with `offline`, so that they
  open without a connection.
- **S12.5** As a Mac user, I want a menu bar item for recent files, search and drop to upload.
- **S12.6** As a developer, I want to save a mount under a name, start it at login and remove it
  later, so that I set it up once.
  _Accept:_ `mounts forget` works for drives and live workspaces, and refuses while the mount or
  its login service is active.

## Epic 13 — Live workspaces and jobs

- **S13.1** As a developer, I want to open a running sandbox's folder as a local mount with
  `connect`, so that I can see and edit an agent's work while it happens.
  _Accept:_ the mount stops cleanly, can wake the sandbox if I allow it, and tries to remove its
  helper files.
- **S13.2** As a person or agent, I want to submit a job by writing `request.md` and submitting it,
  so that a worker I run picks it up.
  _Accept:_ a job runs at most once, on the exact version submitted; a failed run is never
  reported as done; status and outputs are written back to the drive.

## Epic 14 — Trace capture

- **S14.1** As a developer, I want `agent-drive capture -- <agent>` to save my agent's model calls
  as encrypted traces, so that I can review a run later.
  _Accept:_ sign-in headers are never recorded, traces are encrypted before they reach the disk,
  and uploads that fail are queued and retried; traces the server refuses are kept in a local folder.
- **S14.2** As a developer, I want to receive OpenRouter traces by webhook into my drive.
- **S14.3** As an agent, I want to archive old local trace files and delete each one only after the
  stored copy is proven identical, so that I free disk space safely.

## Missing stories

Needs found on 2026-12-23 by comparing the code with this document. None is built. The order is a
proposal, not a decision.

- **M1** As an operator, I want to delete a file permanently or empty the trash, so that I can free
  storage. _Today:_ trashed files and old versions count toward storage until the whole drive is
  deleted.
- **M2** As an operator, I want a spend cap that also stops downloads and API operations, so that a
  looping reader cannot run up a bill (completes S9.4).
- **M3** As the owner of a claimed partner account, I want to see which keys the partner created and
  disconnect the partner, so that I decide who can reach my drive. _Today:_ I can revoke each key,
  but the partner can create another.
- **M4** As an operator, I want a key that can read only certain folders. _Today:_ `writePaths`
  limits writes; reads cover the whole drive.
- **M5** As an operator, I want to upload and move files in the console. _Today:_ this needs the CLI,
  MCP or a mount.
- **M6** As a paid customer, I want an email when a payment fails. _Today:_ I find out from the
  billing page or a refused write.
- **M7** As a developer, I want to rename a folder. _Today:_ mounts refuse it, and `mv` moves one
  file at a time.
- **M8** As a developer, I want large uploads to resume after an interruption. _Today:_ the file
  starts again from the beginning. Pull request #217 has a draft of this.
- **M9** As a person outside the account, I want to send files to a drive through a request link.
  _Today:_ only account members and agents can write. Pull request #210 has a draft of this.
- **M10** As a developer, I want `cp -p` and similar tools to work on a Linux mount. _Today:_ changing
  a file's mode is refused and timestamps are not kept.
- **M11** As an operator, I want to filter the activity log by agent, key and action, so that I can
  answer what one agent did (issue #31).
- **M12** As an owner, I want hosted assistant connections to expire or show when they were last
  used, so that a forgotten one does not keep access for good.
- **M13** As a user of a hosted assistant, I want it to read files over 64 KiB and handle binary
  files. _Today:_ it must send me to the CLI or console.
- **M14** As a developer who signs in to Codex with ChatGPT, I want my traces captured. _Today:_
  capture needs an OpenAI API key.

## Later (not v1)

Bring-your-own bucket, R2/GCS backends, EU region, encrypted filenames, key
rotation (S2.4), TTL scratch (S4.5), per-user isolation (S5.5), agent-to-agent
sharing (S6.4), local full-text index, agent self-payment (S9.7), AgentMail
attachment integration. Reselling and sub-accounts moved to S1.11.

## Decisions (2026-10-29)

- **First customer:** indie and agent developers, self-serve.
- **Payment:** a human pays (Stripe subscription plus usage).
- **Storage:** our own hosted S3.
- **Product framing:** Google Drive for agents. Trace capture is opt-in: a drive
  owner can send agent traces (for example an OpenRouter webhook) into
  `/traces/...`. Training-data use of traces is not part of the product.
- **Encryption:** file contents are encrypted on the client before upload, with
  two opt-in exceptions. An OpenRouter webhook delivers its trace to the server in
  plaintext over TLS, and the server encrypts it to the drive's trace-inbox
  public key on receipt, never holding the drive key. A drive connected to a
  hosted assistant is opened by the server in memory during each request (S1.10).

## Open questions

- Overage prices: TBD after measuring S3 costs.
