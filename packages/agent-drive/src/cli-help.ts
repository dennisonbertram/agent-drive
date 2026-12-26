export const TOP_LEVEL_HELP = `Agent Drive CLI — encrypted file storage, mounts, jobs, and traces for AI agents

Usage:
  agent-drive <command> [options] [args...]
  agent-drive <command> --help | -h          Show detailed help, options, output format, and examples
  agent-drive help <command> [subcommand]    Same as <command> [subcommand] --help
  agent-drive --version | -v | -V | version  Print the CLI version

Commands:

Setup & Auth:
  login [--name AGENT] [--api URL] [--no-browser]
                                        Approve in a browser (device flow); name defaults to "<machine> agent"
  login --token-stdin [--api URL]       Save an API key read from stdin (or set AGENT_DRIVE_API_KEY)
  whoami                                Show account, scopes, localDriveKeys, and keyBackup status (JSON)
  check [--drive ID]                    Write, read back, compare a test file (read-only keys: decrypt an existing file); needs backed-up keys; prints "check ok"
  grant CODE --verify CODE2 [--drive ID] [--read-only | --scope S...] [--write-path P]...
                                        Verify the new agent's printed code and seal drive keys; the owner then approves on /connect

Drives, Agents & Keys:
  agent create [--name] NAME            Create an agent record (JSON)
  agent list [--limit N] [--cursor C] [--all]
                                        List agents in your account (JSON; alias: agent ls)
  drive create [--name] NAME [--quota BYTES] [--agent-only]
                                        Create a drive and save its local encryption key (JSON)
  drive list [--limit N] [--cursor C] [--all]
                                        List accessible drives with names, quotas, and backup status (JSON; alias: drive ls)
  key create --agent ID --drive ID... --label LABEL [--scope S]... [--write-path P]...
                                        Mint a scoped API key (scopes: read, write, delete, share, delegate, manage; default: read, write)
  key list [--limit N] [--cursor C] [--all]
                                        List API keys, scopes, and revocation status (JSON; alias: key ls)
  key revoke KEY_ID                     Revoke an API key (JSON)
  usage [--drive ID] [--prefix PATH]    Inspect account/drive storage, operations, and folder usage (JSON)

Files:
  put LOCAL|- REMOTE [--drive ID] [--size N] [--if-version ID | --overwrite] [--tag T]... [--description TEXT] [--user ID] [--limit-rate RATE]
                                        Upload a file or stdin (-). --size starts the 10-minute upload intent before stdin; without it, stdin is spooled first.
  get REMOTE [LOCAL] [--drive ID] [--output FILE|-] [--version ID]
                                        Download a file. Bare LOCAL refuses to overwrite; --output replaces; --output - streams raw binary stdout; omitting both prints UTF-8 text <= 1 MiB.
  get -r REMOTE_PREFIX LOCAL_DIR [--drive ID] [--overwrite] [--dry-run]
                                        Recursively download all files under REMOTE_PREFIX into LOCAL_DIR (alias: pull)
  pull REMOTE_PREFIX LOCAL_DIR [--drive ID] [--overwrite] [--dry-run]
                                        Recursively download all files under REMOTE_PREFIX into LOCAL_DIR (JSON)
  stat PATH [--drive ID] [--version ID] Show file metadata (versionId, size, tags, author) without downloading (JSON)
  ls [--drive ID] [--prefix PATH | --folder PATH] [--sort path|modified] [--tag TAG] [--agent ID] [--machine NAME] [--user ID] [--limit N] [--cursor C] [--all]
                                        List files or browse a folder (JSON)
  mkdir PATH [--drive ID]               Create an explicit directory at PATH (JSON)
  rmdir PATH [--drive ID]               Remove an empty explicit directory at PATH (JSON)
  mv SOURCE DESTINATION [--drive ID] [--overwrite | --if-dest-version ID] [--if-source-version ID] [--user ID]
                                        Move/rename a remote file; --overwrite or version flags use atomic CAS rename (JSON)
  cp SOURCE DESTINATION [--drive ID] [--version ID] [--user ID]
                                        Copy a remote file or specific version (JSON)
  rm PATH [--drive ID] [--if-version ID | -r [--dry-run] [--yes]] [--user ID]
                                        Soft-delete a file (or prefix with -r/--recursive); --if-version guards single-file delete (JSON)
  trash [--drive ID] [--limit N] [--cursor C] [--all] [--json]
                                        List soft-deleted files in a drive (JSON)
  versions PATH [--drive ID] [--limit N] [--cursor C] [--all]
                                        List version history for a remote path (JSON)
  restore PATH [--drive ID] [--version ID] [--user ID]
                                        Restore a deleted file or previous version (JSON)
  search [--drive ID] [--query TEXT] [--tag TAG] [--agent ID] [--machine NAME] [--user ID] [--limit N] [--cursor C] [--all]
                                        Search file metadata and paths (JSON)
  recent [--drive ID] [--since ISO_TIMESTAMP] [--limit N] [--cursor C] [--wait SECONDS]
                                        List recent changes or long-poll (--wait 1..300) for new activity (JSON)
  share PATH [--drive ID] [--version ID] [--expires-in 30m|24h|7d]
                                        Create an encrypted share link for a file (JSON)
  share list [--drive ID] [--path PATH] [--limit N] [--cursor C] [--all]
                                        List active share links in a drive (JSON)
  share revoke SHARE_ID [--drive ID]    Revoke a share link (JSON)
  share get URL [LOCAL] [--output FILE|-] [--api URL]
                                        Download and decrypt a public share link (https://.../s/<id>#k=<key>) without API credentials

Sync & Backup:
  sync LOCAL_DIRECTORY [--drive ID] [--prefix PATH] [--overwrite-existing] [--limit-rate RATE]
                                        Upload-only folder sync (skips symlinks, never deletes remote files; JSON). Takes no filter or preview flags; backup-only flags are rejected.
  backup LOCAL_DIRECTORY [--drive ID] [--prefix PATH] [--exclude GLOB]... [--gitignore] [--dry-run] [--yes] [--limit-rate RATE]
                                        One-way upload of new/changed local files to /backups/<machine> (or --prefix). Supports --gitignore, --exclude, and --dry-run.

Mounts & Live Workspaces:
  mount [MOUNTPOINT] [--drive ID] [--read-only] [--foreground] [--limit-rate RATE]
                                        Mount your drives locally (macOS: one Finder location, ~/AgentDrive, a folder per drive)
  mount status [--json]                 macOS: show whether the background mount is running
  unmount [MOUNTPOINT]                  macOS: stop the background mount and remove its login item
  doctor [--check] [--json]             Find and fix why mounting or using Agent Drive does not work
  offline add|remove PATH [--drive ID] [--json]
                                        macOS: save a drive folder or file to be kept downloaded in Finder
  offline list [--drive ID] [--json]    List the offline folders and files, one path per line
  mount --name NAME [--read-only]       Mount a saved drive or live workspace from mounts.json
  connect NAME MOUNTPOINT --sandbox ID --root PATH [--read-only] [--wake-on-access | --no-wake-on-access] [--persist]
                                        Save and start a live Instabox workspace mount (no Agent Drive credentials needed)
  mounts add NAME MOUNTPOINT [--drive ID] [--api URL] [--read-only] [--sandbox ID]
                                        Register a named drive mount in mounts.json (offline)
  mounts list                           List registered mounts without starting any (JSON)
  mounts status [NAME]                  Show mountpoint filesystem state for all mounts or NAME (JSON)
  mounts forget NAME                    Forget an offline saved mount (JSON)
  mounts wake NAME on|off               Change saved wake-on-first-access policy locally (JSON)
  mounts service install|status|remove NAME
                                        Manage login-time background mount service for NAME (JSON)

Cloud Sandboxes:
  sandbox create NAME [--drive ID | --new-drive] [--write-path PATH | --read-only] [--ttl 30m|2h|SECONDS] [--idle-timeout SECONDS] [--unattended] [--json]
                                        Start a cloud Linux machine with your encrypted drive at /drive (--json requires --ttl)
  sandbox ls [--json]                   List sandboxes and this month's hours
  sandbox status NAME [--redact] [--json]
                                        Show state, drive mount, pending uploads and expiry; --redact is safe for support tickets
  sandbox exec NAME [--timeout SECONDS] [--json] -- COMMAND [ARGS...]
                                        Run a command and stream its output; exits with its exit code
  sandbox shell NAME                    Open an interactive terminal; reconnecting returns to the same session
  sandbox wake NAME [--json]            Start a stopped sandbox and unlock its drive
  sandbox unattended NAME on|off [--json]
                                        Let the sandbox wake with no client online, or delete its stored drive key
  sandbox stop NAME [--json]            Finish uploads and stop; /workspace is not saved to the drive
  sandbox revoke NAME [--json]          End the sandbox's drive access at once and stop it
  sandbox rm NAME [--force] [--json]    Delete a sandbox; its drive is kept

Jobs, Traces & Agent Tools:
  jobs init [--drive ID]                Create the /jobs/README.md guide in a drive (JSON)
  jobs submit ID [--drive ID]           Explicitly submit one drafted job under /jobs/drafts/ID (JSON)
  jobs work [--drive ID] [--once] -- COMMAND [ARGS...]
                                        Run one local worker for submitted jobs
  capture [--drive ID] [--agent NAME] [--api URL] -- COMMAND [ARGS...]
                                        Run a command with its LLM API calls archived as encrypted traces under /traces
  mcp                                   Start the stdio JSON-RPC MCP server exposing 27 drive and sandbox tools
  skill install [--target claude|codex|DIR]
                                        Install the agent-drive SKILL.md for your agent

Credentials & Account Sealing:
  credentials export (--to 1password [--vault NAME] | --to clipboard [--keep-clipboard] | --to PATH [--force] | --stdout)
                                        Back up the API key and drive keys (bundle "adcred1.…"). Offer 1Password first, then clipboard, then a file outside the repo.
  credentials export --drive ID --recovery-file PATH [--force] [--api URL]
                                        Write one drive's key as a console recovery file (agent-drive-<id>.key.json). Not an account backup.
  credentials export --drive ID --to clipboard [--keep-clipboard] [--api URL]
                                        Copy one drive's recovery file content to paste into the console's unlock dialog. Not an account backup.
  credentials issue --name NAME [--drive ID] [--scope S]... [--write-path P]... [--label L] (--to PATH [--force] | --stdout)
                                        Mint a new agent's key (needs delegate scope) and emit its AGENT_DRIVE_CREDENTIALS line
  credentials confirm [--method stdout|file]
                                        Record a --stdout or file export as stored (export --stdout | STORE && credentials confirm)
  credentials import [--from PATH] [--api URL]
                                        Merge a credentials bundle or console recovery file (agent-drive-<id>.key.json) from --from or stdin
  credentials status                    Show which drive keys are backed up, when, and how (JSON)
  account seal [--drive ID]... [--fingerprint CODE] [--repin] [--api URL] [--key-file PATH]
                                        Seal local drive keys to the console's account key after verifying its fingerprint

Global Options & Drive Resolution:
  --api URL                             Override the API base URL (default: https://agentdrive.xyz/api)
  --key-file PATH                       Read a base64 drive key from PATH instead of config/env
  --drive ID                            Optional when exactly one drive key is configured for the API origin
  --help, -h                            Show help for the CLI or a specific command

Output & Exit Codes:
  Most API commands print one line of JSON to stdout and warnings/notes/errors to stderr.
  Plain-text commands: login (device flow), check, get (to stdout), backup, grant, sandbox (without --json), account seal, skill install, credentials import, version.
  Exit codes: 0 success, 1 error/failure, 130 SIGINT, 143 SIGTERM. \`sandbox exec\` exits with the command's code, or 124 on timeout.

Without installing: npx -y @dennisonbertram/agent-drive@latest <command>

Environment Variables:
  AGENT_DRIVE_CONFIG                    Path to config.json (mounts.json lives in the same directory)
  AGENT_DRIVE_API_URL                   API base URL (default: https://agentdrive.xyz/api)
  AGENT_DRIVE_API_KEY                   API key (used directly, or saved by \`login\`)
  AGENT_DRIVE_MACHINE                   Machine name attached to uploads and backups
  AGENT_DRIVE_CREDENTIALS               In-memory credentials bundle ("adcred1.…"); never written to disk; counts as backed up
  AGENT_DRIVE_KEY                       Base64 drive key for the selected drive (counts as backed up)
  AGENT_DRIVE_KEY_<DRIVE_ID>            Per-drive base64 key (replace "-" with "_" in DRIVE_ID, uppercase)
  AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT   Console account-key fingerprint ("a1b2 c3d4 e5f6 7890") for non-interactive sealing
  AGENT_DRIVE_INSTABOX_CLI              Override path to the Instabox CLI for live workspaces
  AGENT_DRIVE_MOUNT_HELPER              Override path to the Linux FUSE mount helper
  AGENT_DRIVE_FINDER_HELPER             Override path to the macOS Finder File Provider helper
  AGENT_DRIVE_LIMIT_RATE                Default upload speed cap for put, sync, backup and mount (e.g. 2m); --limit-rate wins
  CI                                    When set, suppresses opening a browser during \`login\`
`;

export const SKILL_HELP = `Usage: agent-drive skill install [--target claude|codex|DIR]

Copies the agent-drive SKILL.md into your agent's skills folder.
  (no --target)    each of ~/.claude and ~/.codex that exists; exits 1 if neither does
  --target claude  ~/.claude/skills/agent-drive/SKILL.md
  --target codex   ~/.codex/skills/agent-drive/SKILL.md
  --target DIR     DIR/SKILL.md (DIR itself is the skill folder; it is created if missing)
An existing SKILL.md is replaced, and the output says "replaced".

Output: Plain text ("wrote PATH" or "replaced PATH" per installed file).
`;

const COMMAND_HELP = new Map<string, string>([
  [
    'login',
    `Usage:
  agent-drive login [--name AGENT] [--api URL] [--no-browser]
  agent-drive login --token-stdin [--api URL]

Authenticate this machine with Agent Drive.
  - Interactive (default): starts browser device-approval flow and prints a link + verification code.
  - Headless / CI: pipe an API key with --token-stdin, or set AGENT_DRIVE_API_KEY and run \`agent-drive login\`.

Options:
  --name AGENT    Agent name for device flow (default: "<machine> agent")
  --api URL       API base URL (default: https://agentdrive.xyz/api)
  --no-browser    Print the approval URL instead of opening a browser (also automatic when CI is set)
  --token-stdin   Read the API key from stdin (fails if stdin is empty; never falls back to device flow)

Output:
  Device flow: plain text status lines on stdout.
  --token-stdin / AGENT_DRIVE_API_KEY: JSON whoami object on stdout.

Examples:
  agent-drive login --name "ci-bot" --no-browser
  printf '%s' "$API_KEY" | agent-drive login --token-stdin
`,
  ],
  [
    'whoami',
    `Usage: agent-drive whoami [--api URL] [--key-file PATH]

Show the authenticated account, agent, scopes, drive IDs, write paths, localDriveKeys, and keyBackup status.

Options:
  --api URL         Override the API base URL
  --key-file PATH   Check a drive key file when populating localDriveKeys

Output: One line of JSON on stdout.
`,
  ],
  [
    'check',
    `Usage: agent-drive check [--drive ID] [--api URL] [--key-file PATH]

Verify end-to-end encryption, credentials, and key backup state.
Writes, reads back, and compares a test file (or decrypts an existing file for read-only keys).
Requires all local drive keys in scope to be backed up first (\`credentials export\` or env key).

Options:
  --drive ID        Target drive ID (optional when one drive key is configured)
  --api URL         Override the API base URL
  --key-file PATH   Use a base64 drive key from PATH

Output: Plain text "check ok" on stdout; exit code 0 on success, 1 on failure.
`,
  ],
  [
    'grant',
    `Usage: agent-drive grant CODE --verify CODE2 [--drive ID] [--read-only | --scope S...] [--write-path P]... [--api URL]

From an already-authorized machine, seal drive keys for a new agent that ran \`agent-drive login\`.
Verify CODE2 against the "Verification code:" printed by the new agent before running; the owner then approves on /connect.

Options:
  --verify CODE2    Required verification code shown by the new agent
  --drive ID        Limit the grant to one drive (omit to grant all eligible local drives)
  --read-only       Grant read-only access (mutually exclusive with --scope)
  --scope S         Repeatable scope: read, write, delete, share, delegate, manage
  --write-path P    Repeatable absolute path prefix restricting writes (e.g. /reports)
  --api URL         Override the API base URL

Output: Plain text confirmation on stdout.
`,
  ],
  [
    'agent',
    `Usage:
  agent-drive agent create [--name] NAME [--api URL]
  agent-drive agent list [--limit N] [--cursor C] [--all] [--api URL]

Manage agents in your account.

Subcommands:
  create   Create a new agent record
  list     List agents in your account (alias: ls)

Run \`agent-drive agent <subcommand> --help\` for options.
`,
  ],
  [
    'agent list',
    `Usage: agent-drive agent list [--limit N] [--cursor C] [--all] [--api URL]

List agents in your account (requires manage scope). Alias: \`agent ls\`.

Options:
  --limit N    Maximum agents per page (positive integer)
  --cursor C   Pagination cursor from nextCursor
  --all        Fetch all pages automatically (mutually exclusive with --cursor)
  --api URL    Override the API base URL

Output: One line of JSON ({ items, nextCursor }) on stdout.
`,
  ],
  [
    'agent ls',
    `Usage: agent-drive agent ls [--limit N] [--cursor C] [--all] [--api URL]

Alias for \`agent-drive agent list\`. List agents in your account (requires manage scope).

Output: One line of JSON ({ items, nextCursor }) on stdout.
`,
  ],
  [
    'agent create',
    `Usage: agent-drive agent create [--name] NAME [--api URL]

Create a new agent record in your account.

Options:
  --name NAME   Agent name (may also be passed positionally)
  --api URL     Override the API base URL

Output: One line of JSON on stdout.

Example:
  agent-drive agent create --name "nightly-backup"
`,
  ],
  [
    'drive',
    `Usage:
  agent-drive drive create [--name] NAME [--quota BYTES] [--agent-only] [--api URL] [--key-file PATH]
  agent-drive drive list [--limit N] [--cursor C] [--all] [--api URL]

Manage drives in your account.

Subcommands:
  create   Create a new encrypted drive and save its local encryption key
  list     List accessible drives with names, quotas, and backup status (alias: ls)

Run \`agent-drive drive <subcommand> --help\` for options.
`,
  ],
  [
    'drive list',
    `Usage: agent-drive drive list [--limit N] [--cursor C] [--all] [--api URL]

List drives accessible to this API key with IDs, names, quotas, agentOnly, and keyBackupAt. Alias: \`drive ls\`.

Options:
  --limit N    Maximum drives per page (positive integer)
  --cursor C   Pagination cursor from nextCursor
  --all        Fetch all pages automatically (mutually exclusive with --cursor)
  --api URL    Override the API base URL

Output: One line of JSON ({ items, nextCursor }) on stdout.
`,
  ],
  [
    'drive ls',
    `Usage: agent-drive drive ls [--limit N] [--cursor C] [--all] [--api URL]

Alias for \`agent-drive drive list\`. List drives accessible to this API key.

Output: One line of JSON ({ items, nextCursor }) on stdout.
`,
  ],
  [
    'drive create',
    `Usage: agent-drive drive create [--name] NAME [--quota BYTES] [--agent-only] [--api URL] [--key-file PATH]

Create a new encrypted drive (or return an existing drive with the same name) and store its generated drive key locally.

Options:
  --name NAME       Drive name (may also be passed positionally)
  --quota BYTES     Optional drive storage quota in positive integer bytes
  --agent-only      Mark the drive agent-only so its key is never sealed to the console account key
  --api URL         Override the API base URL
  --key-file PATH   Existing drive key file when re-attaching an already-created drive

Output: One line of JSON on stdout; backup reminder on stderr when newly created.
`,
  ],
  [
    'key',
    `Usage:
  agent-drive key create --agent ID --drive ID... --label LABEL [--scope S]... [--write-path P]... [--api URL]
  agent-drive key list [--limit N] [--cursor C] [--all] [--api URL]
  agent-drive key revoke KEY_ID [--api URL]

Manage API keys.

Subcommands:
  create   Mint a scoped API key for an agent
  list     List API keys, scopes, write paths, and revocation status (alias: ls)
  revoke   Revoke an existing API key
`,
  ],
  [
    'key list',
    `Usage: agent-drive key list [--limit N] [--cursor C] [--all] [--api URL]

List API keys in your account with agentId, label, scopes, driveIds, writePaths, and revokedAt (requires manage scope). Alias: \`key ls\`.

Options:
  --limit N    Maximum keys per page (positive integer)
  --cursor C   Pagination cursor from nextCursor
  --all        Fetch all pages automatically (mutually exclusive with --cursor)
  --api URL    Override the API base URL

Output: One line of JSON ({ items, nextCursor }) on stdout.
`,
  ],
  [
    'key ls',
    `Usage: agent-drive key ls [--limit N] [--cursor C] [--all] [--api URL]

Alias for \`agent-drive key list\`. List API keys in your account (requires manage scope).

Output: One line of JSON ({ items, nextCursor }) on stdout.
`,
  ],
  [
    'key create',
    `Usage: agent-drive key create --agent ID --drive ID... --label LABEL [--scope S]... [--write-path P]... [--api URL]

Mint a new scoped API key for an existing agent.

Options:
  --agent ID        Target agent ID (required)
  --drive ID        Target drive ID (required; repeatable for multi-drive keys)
  --label LABEL     Human-readable label for the key (required)
  --scope S         Repeatable scope: read, write, delete, share, delegate, manage (default: read, write)
  --write-path P    Repeatable absolute path prefix restricting writes (e.g. /drafts)
  --api URL         Override the API base URL

Output: One line of JSON containing the new key secret (shown once) on stdout.
`,
  ],
  [
    'key revoke',
    `Usage: agent-drive key revoke KEY_ID [--api URL]

Revoke an API key immediately.

Options:
  --api URL   Override the API base URL

Output: One line of JSON on stdout.
`,
  ],
  [
    'put',
    `Usage: agent-drive put LOCAL|- REMOTE [--drive ID] [--size N] [--if-version ID | --overwrite] [--tag T]... [--description TEXT] [--user ID] [--limit-rate RATE] [--api URL] [--key-file PATH]

Encrypt and upload a local file (or stdin when LOCAL is "-") to an absolute REMOTE path (starting with /).
By default, put fails with a conflict if REMOTE already exists; pass --overwrite or --if-version ID to replace it.

Options:
  --drive ID          Drive ID (optional when one drive key is configured)
  --size N            Plaintext byte length when reading from stdin (-); starts the 10-minute upload intent immediately instead of spooling first
  --if-version ID     Optimistic lock: replace REMOTE only if its current version matches ID (mutually exclusive with --overwrite)
  --overwrite         Replace REMOTE unconditionally (mutually exclusive with --if-version)
  --tag T             Attach a metadata tag (repeatable)
  --description TEXT  Attach a short description
  --user ID           Attribute the upload to a user ID
  --limit-rate RATE   Cap upload speed in bytes/second: 500k, 2m, 1g (min 16k; or AGENT_DRIVE_LIMIT_RATE)
  --api URL           Override the API base URL
  --key-file PATH     Read the drive key from PATH

Output: One line of JSON (the created Version plus folderUrl when available) on stdout.

Examples:
  agent-drive put ./report.md /reports/q4.md --tag finance --description "Q4 summary"
  printf 'hello\\n' | agent-drive put - /notes/hello.txt --size 6 --overwrite
`,
  ],
  [
    'get',
    `Usage:
  agent-drive get REMOTE [LOCAL] [--drive ID] [--output FILE|-] [--version ID] [--api URL] [--key-file PATH]
  agent-drive get -r REMOTE_PREFIX LOCAL_DIR [--drive ID] [--overwrite] [--dry-run] [--api URL] [--key-file PATH]

Download and decrypt an absolute REMOTE path (starting with /), or recursively download a directory with -r / --recursive (alias: \`pull\`).
  - Bare LOCAL: writes to LOCAL and refuses to overwrite an existing file.
  - --output FILE: writes to FILE, replacing it if it exists.
  - --output - (or LOCAL "-"): streams raw decrypted bytes to stdout (use for binary or > 1 MiB files).
  - Neither LOCAL nor --output: prints UTF-8 text (<= 1 MiB) to stdout; rejects binary or > 1 MiB files.

Options:
  --drive ID          Drive ID (optional when one drive key is configured)
  --output FILE|-     Destination path (overwrites) or "-" for raw binary stdout (single-file mode)
  --version ID        Download a specific historical version ID (single-file mode)
  -r, --recursive     Recursively download all files under REMOTE_PREFIX into LOCAL_DIR
  --overwrite         Overwrite existing local files (only with -r/--recursive)
  --dry-run           Preview files that would be downloaded (only with -r/--recursive)
  --api URL           Override the API base URL
  --key-file PATH     Read the drive key from PATH

Output:
  File destination / recursive mode: one line of JSON summary on stdout.
  Stdout mode: raw bytes (--output -) or UTF-8 text on stdout.

Examples:
  agent-drive get /notes/todo.md
  agent-drive get /artifacts/build.tar.gz --output ./build.tar.gz
  agent-drive get -r /reports ./local-reports --dry-run
`,
  ],
  [
    'pull',
    `Usage: agent-drive pull REMOTE_PREFIX LOCAL_DIR [--drive ID] [--overwrite] [--dry-run] [--api URL] [--key-file PATH]

Recursively download and decrypt all files under REMOTE_PREFIX into LOCAL_DIR (equivalent to \`get -r\`).
Existing local files are skipped unless --overwrite is passed. Symlink ancestors/targets are refused.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --overwrite       Overwrite existing local files instead of skipping them
  --dry-run         Preview remote files that would be downloaded without writing
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON ({ prefix, localDir, downloaded, skipped, failed, ... }) on stdout; exits 1 if failed > 0.

Example:
  agent-drive pull /reports ./reports --overwrite
`,
  ],
  [
    'stat',
    `Usage: agent-drive stat PATH [--drive ID] [--version ID] [--api URL] [--key-file PATH]

Fetch metadata for an absolute remote PATH (versionId, size, tags, description, author, timestamps) without downloading or decrypting its contents.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --version ID      Inspect a specific historical version ID
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON (Version metadata) on stdout.
`,
  ],
  [
    'mkdir',
    `Usage: agent-drive mkdir PATH [--drive ID] [--api URL] [--key-file PATH]

Create an explicit directory at an absolute remote PATH (must start with /).

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON ({ path, directory_id, created_at }) on stdout.
`,
  ],
  [
    'rmdir',
    `Usage: agent-drive rmdir PATH [--drive ID] [--api URL] [--key-file PATH]

Remove an empty explicit directory at an absolute remote PATH (must start with /).

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON ({ path }) on stdout.
`,
  ],
  [
    'trash',
    `Usage: agent-drive trash [--drive ID] [--limit N] [--cursor C] [--all] [--json] [--api URL] [--key-file PATH]

List soft-deleted files in a drive that can be restored with \`agent-drive restore PATH\`.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --limit N         Maximum items per page (positive integer)
  --cursor C        Pagination cursor from nextCursor
  --all             Fetch all pages automatically (mutually exclusive with --cursor)
  --json            Accepted for scripts; the output is always JSON
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON ({ items: [{ id, path, deletedAt, versionId, ciphertextSize, size }], nextCursor }) on stdout.
id is the file id. versionId is the version \`restore PATH\` brings back and size its plaintext bytes
(both null from older servers).
`,
  ],
  [
    'usage',
    `Usage: agent-drive usage [--drive ID] [--prefix PATH] [--api URL] [--key-file PATH]

Inspect account or drive storage usage, quotas, operations, and per-folder storage breakdown.
Without --prefix: returns plan limits, per-drive storage/quotas/files/versions, and operation counts.
With --prefix PATH: returns per-folder byte and file counts under PATH in the selected drive.

Options:
  --drive ID        Filter to a specific drive (required for --prefix if multiple drives are configured)
  --prefix PATH     Return folder storage breakdown under absolute PATH (e.g. / or /reports)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON on stdout.

Examples:
  agent-drive usage
  agent-drive usage --drive DRIVE_ID --prefix /
`,
  ],
  [
    'ls',
    `Usage: agent-drive ls [--drive ID] [--prefix PATH | --folder PATH] [--sort path|modified] [--tag TAG] [--agent ID] [--machine NAME] [--user ID] [--limit N] [--cursor C] [--api URL] [--key-file PATH]

List files in a drive or browse a single folder level.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --prefix PATH     Filter by absolute path prefix (mutually exclusive with --folder)
  --folder PATH     Browse one folder level (e.g. / or /reports; mutually exclusive with --prefix)
  --sort MODE       Sort order: "path" (default) or "modified"
  --tag TAG         Filter by a single tag
  --agent ID        Filter by uploading agent ID
  --machine NAME    Filter by uploading machine name
  --user ID         Filter by user ID
  --limit N         Maximum items per page (positive integer)
  --cursor C        Pagination cursor from a previous response's nextCursor
  --all             Fetch all pages automatically (mutually exclusive with --cursor)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON ({ items, nextCursor, ... }) on stdout.

Examples:
  agent-drive ls --prefix /reports --limit 50
  agent-drive ls --folder / --sort modified
`,
  ],
  [
    'mv',
    `Usage: agent-drive mv SOURCE DESTINATION [--drive ID] [--overwrite | --if-dest-version ID] [--if-source-version ID] [--user ID] [--api URL] [--key-file PATH]

Move or rename a remote file. Both SOURCE and DESTINATION must start with /.
By default, fails if DESTINATION already exists. Pass --overwrite, --if-source-version, or --if-dest-version to use atomic CAS rename.

Options:
  --drive ID              Drive ID (optional when one drive key is configured)
  --overwrite             Atomically replace DESTINATION if it exists (mutually exclusive with --if-dest-version)
  --if-source-version ID  Require SOURCE to be at version ID before renaming
  --if-dest-version ID    Require DESTINATION to be at version ID before replacing
  --user ID               Attribute the move to a user ID (non-atomic move only)
  --api URL               Override the API base URL
  --key-file PATH         Read the drive key from PATH

Output: One line of JSON on stdout.
`,
  ],
  [
    'cp',
    `Usage: agent-drive cp SOURCE DESTINATION [--drive ID] [--version ID] [--user ID] [--api URL] [--key-file PATH]

Copy a remote file (or a specific version of it) to DESTINATION. Both paths must start with /.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --version ID      Copy a specific version ID of SOURCE
  --user ID         Attribute the copy to a user ID
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON on stdout.
`,
  ],
  [
    'rm',
    `Usage:
  agent-drive rm PATH [--drive ID] [--if-version ID] [--user ID] [--api URL] [--key-file PATH]
  agent-drive rm -r PATH [--drive ID] [--dry-run] [--yes] [--user ID] [--api URL] [--key-file PATH]

Soft-delete a remote file (or all files under PATH with -r/--recursive). Deleted files can be listed with \`trash\` and recovered with \`restore\`.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --if-version ID   Optimistic lock: delete PATH only if its current version matches ID (single-file mode)
  -r, --recursive   Soft-delete all files under prefix PATH (> 100 files requires --yes)
  --dry-run         Preview files that would be deleted (only with -r/--recursive)
  --yes             Confirm deleting > 100 files (only with -r/--recursive)
  --user ID         Attribute the deletion to a user ID (cannot be combined with --if-version)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON on stdout.
`,
  ],
  [
    'versions',
    `Usage: agent-drive versions PATH [--drive ID] [--limit N] [--cursor C] [--api URL] [--key-file PATH]

List version history for an absolute remote PATH (starting with /).

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --limit N         Maximum versions per page (positive integer)
  --cursor C        Pagination cursor from nextCursor
  --all             Fetch all pages automatically (mutually exclusive with --cursor)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON ({ items, nextCursor }) on stdout.
`,
  ],
  [
    'restore',
    `Usage: agent-drive restore PATH [--drive ID] [--version ID] [--user ID] [--api URL] [--key-file PATH]

Restore a soft-deleted file or revert PATH (starting with /) to a previous version.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --version ID      Specific version ID to restore (omit to restore latest deleted version)
  --user ID         Attribute the restore to a user ID
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON on stdout.
`,
  ],
  [
    'search',
    `Usage: agent-drive search [--drive ID] [--query TEXT] [--tag TAG] [--agent ID] [--machine NAME] [--user ID] [--limit N] [--cursor C] [--api URL] [--key-file PATH]

Search files by path, description, tags, and provenance metadata.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --query TEXT      Search text
  --tag TAG         Filter by a single tag
  --agent ID        Filter by uploading agent ID
  --machine NAME    Filter by uploading machine name
  --user ID         Filter by user ID
  --limit N         Maximum results per page (positive integer)
  --cursor C        Pagination cursor from nextCursor
  --all             Fetch all pages automatically (mutually exclusive with --cursor)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON ({ items, nextCursor }) on stdout.
`,
  ],
  [
    'recent',
    `Usage: agent-drive recent [--drive ID] [--since ISO_TIMESTAMP] [--limit N] [--cursor C] [--wait SECONDS] [--api URL] [--key-file PATH]

List recent drive activity, or long-poll until new activity arrives.

Options:
  --drive ID              Drive ID (optional when one drive key is configured)
  --since ISO_TIMESTAMP   Return events after this ISO-8601 timestamp
  --limit N               Maximum events per page (positive integer)
  --cursor C              Pagination cursor from nextCursor
  --wait SECONDS          Long-poll for new events (whole number from 1 to 300)
  --api URL               Override the API base URL
  --key-file PATH         Read the drive key from PATH

Output: One line of JSON ({ items, nextCursor }) on stdout.
`,
  ],
  [
    'share',
    `Usage:
  agent-drive share PATH [--drive ID] [--version ID] [--expires-in 30m|24h|7d] [--api URL] [--key-file PATH]
  agent-drive share list [--drive ID] [--path PATH] [--limit N] [--cursor C] [--all] [--api URL] [--key-file PATH]
  agent-drive share revoke SHARE_ID [--drive ID] [--api URL] [--key-file PATH]
  agent-drive share get URL [LOCAL] [--output FILE|-] [--api URL]

Create, list, revoke, or download encrypted share links.

Options (share PATH):
  --drive ID         Drive ID (optional when one drive key is configured)
  --version ID       Pin the share to a specific version ID
  --expires-in DUR   Expiry duration between 2m and 30d (e.g. 30m, 24h, 7d)
  --api URL          Override the API base URL
  --key-file PATH    Read the drive key from PATH

Output: One line of JSON on stdout (or decrypted file/text for \`share get\`).
`,
  ],
  [
    'share list',
    `Usage: agent-drive share list [--drive ID] [--path PATH] [--limit N] [--cursor C] [--all] [--api URL] [--key-file PATH]

List share links in a drive, optionally filtered to one remote file path.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --path PATH       Filter shares to an exact remote file path
  --limit N         Maximum shares per page (positive integer)
  --cursor C        Pagination cursor from nextCursor
  --all             Fetch all pages automatically (mutually exclusive with --cursor)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON on stdout.
`,
  ],
  [
    'share revoke',
    `Usage: agent-drive share revoke SHARE_ID [--drive ID] [--api URL] [--key-file PATH]

Revoke an existing share link immediately.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON on stdout.
`,
  ],
  [
    'share get',
    `Usage: agent-drive share get URL [LOCAL] [--output FILE|-] [--api URL]

Download and decrypt a public Agent Drive share link (https://<host>/s/<shareId>#k=<key>) without requiring API credentials.
  - Bare LOCAL: writes to LOCAL and refuses to overwrite an existing file.
  - --output FILE: writes to FILE, replacing it if it exists.
  - --output - (or LOCAL "-"): streams raw decrypted bytes to stdout.
  - Neither LOCAL nor --output: prints UTF-8 text (<= 1 MiB) to stdout.

Options:
  --output FILE|-   Destination path (overwrites) or "-" for raw binary stdout
  --api URL         Fallback API origin when passing bare "<shareId>#k=<key>"

Output:
  File destination: one line of JSON ({ name, path, bytes, expiresAt }) on stdout.
  Stdout mode: raw bytes (--output -) or UTF-8 text on stdout.
`,
  ],
  [
    'sync',
    `Usage: agent-drive sync LOCAL_DIRECTORY [--drive ID] [--prefix PATH] [--overwrite-existing] [--limit-rate RATE] [--api URL] [--key-file PATH]

Upload-only folder sync from LOCAL_DIRECTORY to a drive prefix (skips symlinks, never deletes remote files, tracks history in <config>.state).
For filtered uploads with --gitignore, --exclude, or --dry-run, use \`backup\` instead.

Options:
  --drive ID             Drive ID (optional when one drive key is configured)
  --prefix PATH          Remote prefix to sync under (default: /)
  --overwrite-existing   Overwrite pre-existing files on initial adoption instead of skipping conflicts
  --limit-rate RATE      Cap total upload speed in bytes/second: 500k, 2m, 1g (min 16k)
  --api URL              Override the API base URL
  --key-file PATH        Read the drive key from PATH

Output: One line of JSON summary on stdout.
`,
  ],
  [
    'backup',
    `Usage: agent-drive backup LOCAL_DIRECTORY [--drive ID] [--prefix PATH] [--exclude GLOB]... [--gitignore] [--dry-run] [--yes] [--limit-rate RATE] [--api URL] [--key-file PATH]

One-way upload of new and changed files from LOCAL_DIRECTORY to /backups/<machine> (or --prefix).
Scans the folder first, then uploads. Over 5000 files or 1 GiB requires --yes (or preview with --dry-run).

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --prefix PATH     Remote destination prefix (default: /backups/<machine>)
  --exclude GLOB    Repeatable root-relative glob to skip (e.g. 'build/**', '**/node_modules')
  --gitignore       Skip paths excluded by .gitignore and .git control metadata
  --dry-run         Preview files that would be uploaded without uploading or sealing
  --yes             Confirm large backups (> 5000 files or > 1 GiB)
  --limit-rate RATE Cap total upload speed in bytes/second: 500k, 2m, 1g (min 16k)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: Plain text ("would upload ..." lines on --dry-run, then "backup uploaded=N unchanged=N failed=N"); exit code 1 if failed > 0.
`,
  ],
  [
    'mount',
    `Usage:
  agent-drive mount [MOUNTPOINT] [--drive ID] [--read-only] [--no-open] [--foreground] [--limit-rate RATE] [--api URL] [--key-file PATH]
  agent-drive mount --name NAME [--read-only] [--drive ID] [--api URL] [--key-file PATH]
  agent-drive mount status [--json]

Mount an encrypted Agent Drive (or a saved mount/live workspace from mounts.json) into the local filesystem.
Write scope enables edits unless --read-only is passed.
On macOS, one Finder location named Agent Drive holds a folder per drive, named after the drive: every drive with a key
saved on this Mac, or only the --drive ones. Drives you add later appear without mounting again. MOUNTPOINT defaults to
~/AgentDrive and the first run installs the Agent Drive app for Finder into ~/Applications.
In a macOS terminal, mount hands the drives to a login item (LaunchAgent xyz.agentdrive.mount) and returns: it stays
mounted after you close the terminal and comes back at login. Stop it with \`agent-drive unmount\`. One background mount
at a time; mounting again restarts or replaces it. For several, use \`mounts add\` and \`mounts service install\`.
Elsewhere (Linux, --foreground, --name, scripts without a terminal, CI) it runs in the foreground until Ctrl+C / SIGTERM.

Options:
  --name NAME       Mount a saved entry from mounts.json (drive or live workspace)
  --drive ID        Drive ID; on macOS repeat it to show only those drives (Linux: one drive, optional
                    when one drive key is configured)
  --read-only       Force read-only mode
  --no-open         macOS: do not open the mounted folder in Finder
  --foreground      macOS: keep the mount in this terminal instead of the background
  --limit-rate RATE Cap upload speed of saved files in bytes/second: 500k, 2m, 1g (min 16k)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH (keeps the mount in the foreground)

Linux only, for a mount made by root for another user (for example in a sandbox image):
  --allow-other     Let the --uid user open the mount, not only root
  --uid UID         Owner of every file in the mount (default: the mounting user)
  --gid GID         Group of every file in the mount (default: the mounting user's group)
  --status-socket PATH
                    Private UNIX socket that answers {"cmd":"status"} and {"cmd":"flush"}, one JSON object
                    per line, with mountHealth, pendingUploads and conflicts

mount status (macOS) prints whether the background mount is running, its drives and mountpoint, and the last
error from ~/Library/Logs/agent-drive/mount.log when not mounted. Exit code 0 when mounted, 1 when not; --json for
agents (includes drives: [{id, name, path}]).
If a mount does not work, run \`agent-drive doctor\` to find and fix the cause.

Output: On macOS, prints "Mounted 2 drives at ~/AgentDrive: Notes, Research." once mounted, and "Tidied up N old
Agent Drive locations." when it removes the per-drive Finder locations of earlier versions; otherwise no stdout.
Errors go to stderr.
`,
  ],
  [
    'unmount',
    `Usage: agent-drive unmount [MOUNTPOINT]

macOS: stop the background mount, remove its login item, and disconnect it from Finder.
Safe to run when nothing is mounted. With MOUNTPOINT, only stops the background mount at that path.

Output: One line on stdout.
`,
  ],
  [
    'doctor',
    `Usage: agent-drive doctor [--check] [--json] [--api URL]

Check why mounting or using Agent Drive does not work, and fix what is safe to fix.
Checks the config, the API key (offline, revoked or wrong API URL), the saved drive keys, and the mount
setup: on macOS the Finder app, its extension, the background mount and ~/AgentDrive; on Linux the FUSE
helper, /dev/fuse and fusermount3. It registers the Finder extension, restarts a stopped background mount
that uses the credentials it just checked, and removes a login item whose agent-drive install is gone. It
never changes keys, deletes files, or touches a launchd job it did not write; for a key problem or a missing
Finder app it prints the command to run. Each network request gives up after 5 seconds.

Options:
  --check           Only report; change nothing
  --json            Print {"ok":true|false,"checks":[{"id","status","detail","fix"?}]} for agents
  --api URL         Override the API base URL

Output: One line per check (ok, fixed or problem), then "Everything works." Exit code 0 when nothing is
left to fix, 1 otherwise.
`,
  ],
  [
    'offline',
    `Usage:
  agent-drive offline add PATH [--drive ID] [--api URL] [--json]
  agent-drive offline remove PATH [--drive ID] [--api URL] [--json]
  agent-drive offline list [--drive ID] [--api URL] [--json]

macOS: save a drive folder or file (PATH, such as /Projects) to be kept downloaded in Finder. Once Finder
picks up the change it downloads the folder and everything inside it in the background; the files open
without internet after Finder shows them downloaded. The list is saved in the config for this drive and API,
without contacting the API. A running background mount of the same drive, API and config picks it up within
seconds; otherwise it applies at the next \`agent-drive mount\`. Needs Agent Drive for Finder 0.4.0 or later.
Adding a path twice or removing one that is not listed changes nothing. Removing a path lets Finder free
that space again.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --api URL         Override the API base URL
  --json            Print {"driveId","paths"}; add/remove also print "changed" and "finder"
                    (signalled, next-mount, update-app, not-mac or unchanged)

Output: add/remove print one line on stdout; list prints one path per line.
`,
  ],
  [
    'connect',
    `Usage: agent-drive connect NAME MOUNTPOINT --sandbox ID --root PATH [--read-only] [--wake-on-access | --no-wake-on-access] [--persist]

Register and mount a live Instabox sandbox workspace locally without Agent Drive cloud credentials.
Saved in mounts.json next to config.json.

Options:
  --sandbox ID          Instabox sandbox / machine ID (required)
  --root PATH           Absolute workspace path inside the sandbox (required)
  --read-only           Mount the live workspace read-only
  --wake-on-access      Wake a stopped sandbox on first filesystem access (default)
  --no-wake-on-access   Do not auto-wake a stopped sandbox on access
  --persist             Install and activate a login background service instead of running in foreground

Output: One line of JSON (the registry entry; plus a second JSON line with service status when --persist is used).
`,
  ],
  [
    'mounts',
    `Usage:
  agent-drive mounts add NAME MOUNTPOINT [--drive ID] [--api URL] [--read-only] [--sandbox ID]
  agent-drive mounts list
  agent-drive mounts status [NAME]
  agent-drive mounts forget NAME
  agent-drive mounts wake NAME on|off
  agent-drive mounts service install|status|remove NAME

Manage saved drive mounts and live workspace entries in mounts.json (stored next to config.json).

Subcommands:
  add      Register a named drive mount offline
  list     List all registered mounts (JSON)
  status   Inspect mountpoint filesystem state for all mounts or NAME (JSON)
  forget   Remove an offline saved mount (JSON)
  wake     Toggle wake-on-first-access policy (on|off) for a live workspace (JSON)
  service  Install, inspect, or remove a login background service for NAME (JSON)
`,
  ],
  [
    'mounts add',
    `Usage: agent-drive mounts add NAME MOUNTPOINT [--drive ID] [--api URL] [--read-only] [--sandbox ID]

Register a named drive mount in mounts.json (offline; does not start the mount).

Options:
  --drive ID     Drive ID (optional when one drive key is configured)
  --api URL      API base URL recorded for this mount
  --read-only    Record the mount as read-only
  --sandbox ID   Optional sandbox metadata tag

Output: One line of JSON (the saved mount entry) on stdout.
`,
  ],
  [
    'mounts list',
    `Usage: agent-drive mounts list

List all registered mounts from mounts.json without starting any.

Output: One line of JSON array on stdout.
`,
  ],
  [
    'mounts status',
    `Usage: agent-drive mounts status [NAME]

Inspect the local mountpoint filesystem state for all registered mounts or one named mount.

Output: One line of JSON on stdout.
`,
  ],
  [
    'mounts forget',
    `Usage: agent-drive mounts forget NAME

Forget an offline saved drive mount or live workspace registration from mounts.json.
It never touches drive data, remote files, or saved keys.
Requires its login service to be removed and its mountpoint to be unmounted first.

Output: One line of JSON ({ "forgotten": NAME }) on stdout.
`,
  ],
  [
    'mounts wake',
    `Usage: agent-drive mounts wake NAME on|off

Change the saved wake-on-first-access policy for live workspace NAME. If a managed service is active, restarts it.

Output: One line of JSON (updated entry) on stdout.
`,
  ],
  [
    'mounts service',
    `Usage: agent-drive mounts service install|status|remove NAME

Install, check status of, or remove the OS login background service for registered mount NAME.

Output: One line of JSON (service runtime status) on stdout.
`,
  ],
  [
    'jobs',
    `Usage:
  agent-drive jobs init [--drive ID] [--api URL] [--key-file PATH]
  agent-drive jobs submit ID [--drive ID] [--api URL] [--key-file PATH]
  agent-drive jobs work [--drive ID] [--once] [--api URL] [--key-file PATH] -- COMMAND [ARGS...]

Coordinate asynchronous jobs stored as encrypted files under /jobs in a drive.

Subcommands:
  init     Create /jobs/README.md describing the job folder layout (JSON)
  submit   Move a drafted job (/jobs/drafts/ID) into the submitted queue (JSON)
  work     Poll submitted jobs and execute COMMAND for each claimed job
`,
  ],
  [
    'jobs init',
    `Usage: agent-drive jobs init [--drive ID] [--api URL] [--key-file PATH]

Create the /jobs/README.md guide inside a drive.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON on stdout.
`,
  ],
  [
    'jobs submit',
    `Usage: agent-drive jobs submit ID [--drive ID] [--api URL] [--key-file PATH]

Explicitly submit a drafted job ID (alphanumeric, "_" or "-", 1–64 chars).

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH

Output: One line of JSON on stdout.
`,
  ],
  [
    'jobs work',
    `Usage: agent-drive jobs work [--drive ID] [--once] -- COMMAND [ARGS...]

Run a local worker that claims submitted jobs from /jobs and invokes COMMAND [ARGS...] for each job.
Worker contract:
  - Runs COMMAND in a fresh temporary working directory containing request.md (also passed on stdin), inputs/ (staged job input files), and outputs/ (any files written here are uploaded as job outputs), with a minimal env (PATH, HOME, TMPDIR, LANG).
  - Exit 0 uploads stdout (<= 8 MiB) and outputs/ and marks the job done; non-zero exit marks it failed.

Options:
  --drive ID        Drive ID (optional when one drive key is configured)
  --once            Process at most one available job and exit
  --api URL         Override the API base URL
  --key-file PATH   Read the drive key from PATH
  --                Required separator before COMMAND [ARGS...]

Output: Runs until interrupted (or after one job with --once).
`,
  ],
  [
    'credentials',
    `Usage:
  agent-drive credentials export (--to 1password [--vault NAME] | --to clipboard [--keep-clipboard] | --to PATH [--force] | --stdout)
  agent-drive credentials export --drive ID --recovery-file PATH [--force] [--api URL]
  agent-drive credentials export --drive ID --to clipboard [--keep-clipboard] [--api URL]
  agent-drive credentials issue --name NAME [--drive ID] [--scope S]... [--write-path P]... [--label L] (--to PATH [--force] | --stdout) [--api URL]
  agent-drive credentials confirm [--method stdout|file]
  agent-drive credentials import [--from PATH] [--api URL]
  agent-drive credentials status

Back up, issue, confirm, import, and inspect Agent Drive credentials and drive keys.
`,
  ],
  [
    'credentials export',
    `Usage:
  agent-drive credentials export (--to 1password [--vault NAME] | --to clipboard [--keep-clipboard] | --to PATH [--force] | --stdout)
  agent-drive credentials export --drive ID --recovery-file PATH [--force] [--api URL]
  agent-drive credentials export --drive ID --to clipboard [--keep-clipboard] [--api URL]

Back up all credentials as an "adcred1.…" bundle, or export a single drive's key as a console recovery file (agent-drive-<id>.key.json) or to the clipboard.

Options:
  --to TARGET            Destination: "1password", "clipboard", or a local file PATH
  --vault NAME           1Password vault name (only with --to 1password)
  --keep-clipboard       Do not auto-clear the clipboard (only with --to clipboard)
  --stdout               Write the "adcred1.…" bundle to stdout (then run \`credentials confirm\`)
  --force                Overwrite an existing output file (only with --to PATH or --recovery-file PATH)
  --drive ID             Single drive ID (only with --recovery-file or --to clipboard)
  --recovery-file PATH   Write a console recovery file (agent-drive-<id>.key.json) for --drive ID
  --api URL              Override the API base URL (only with --drive)

Output:
  --stdout: "adcred1.…" bundle on stdout, notes on stderr.
  --recovery-file: plain text confirmation on stdout.
  --to 1password|clipboard|PATH: notes on stderr, nothing on stdout.
  --to clipboard waits 60 seconds, then clears the clipboard; Ctrl-C stops the wait and leaves it copied.
`,
  ],
  [
    'credentials issue',
    `Usage: agent-drive credentials issue --name NAME [--drive ID] [--scope S]... [--write-path P]... [--label L] (--to PATH [--force] | --stdout) [--api URL]

Mint a new agent and scoped API key (requires delegate scope) and emit its AGENT_DRIVE_CREDENTIALS bundle line.

Options:
  --name NAME       New agent name (required)
  --drive ID        Drive ID to include (optional when one drive key is configured)
  --scope S         Repeatable scope: read, write, delete, share, delegate, manage
  --write-path P    Repeatable absolute path prefix restricting writes
  --label L         Optional key label
  --to PATH         Write AGENT_DRIVE_CREDENTIALS=... to PATH
  --force           Overwrite PATH if it already exists
  --stdout          Write AGENT_DRIVE_CREDENTIALS=... to stdout
  --api URL         Override the API base URL

Output: Bundle line on stdout (with --stdout) or file (with --to PATH); summary on stderr.
`,
  ],
  [
    'credentials confirm',
    `Usage: agent-drive credentials confirm [--method stdout|file]

Record that a previous \`credentials export --stdout\` (or clipboard/file export) has been safely stored.

Options:
  --method METHOD   Backup method to record: "stdout" (default) or "file"

Output: Confirmation message on stderr; nothing on stdout.
`,
  ],
  [
    'credentials import',
    `Usage: agent-drive credentials import [--from PATH] [--api URL]

Import an "adcred1.…" credentials bundle or a console recovery file (agent-drive-<id>.key.json) into local config.
Reads from PATH when --from is given, or from stdin when --from is omitted.

Options:
  --from PATH   Path to bundle or recovery file (omit to read from stdin)
  --api URL     API base URL for imported recovery files

Output: Plain text summary on stdout.
`,
  ],
  [
    'credentials status',
    `Usage: agent-drive credentials status

Show which local drive keys are backed up, when, and how.

Output: One line of JSON ({ drives: { ... } }) on stdout.
`,
  ],
  [
    'account',
    `Usage: agent-drive account seal [--drive ID]... [--fingerprint CODE] [--repin] [--api URL] [--key-file PATH]

Manage account-level encryption key sealing.

Subcommands:
  seal   Seal local drive keys to the console's account key after verifying its fingerprint
`,
  ],
  [
    'account seal',
    `Usage: agent-drive account seal [--drive ID]... [--fingerprint CODE] [--repin] [--api URL] [--key-file PATH]

Encrypt ("seal") local drive keys to your console account key so the web console can unlock drives without manual recovery files.
First seal or key rotation requires verifying the console's fingerprint via --fingerprint or AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT.

Options:
  --drive ID           Specific drive ID(s) to seal (repeatable; omit to seal all eligible local keys)
  --fingerprint CODE   Console account-key fingerprint ("a1b2 c3d4 e5f6 7890")
  --repin              Replace a previously pinned account key (requires --fingerprint)
  --api URL            Override the API base URL
  --key-file PATH      Read a drive key from PATH (when sealing a single --drive)

Output: Plain text "<driveId>: <status>" lines on stdout; exits 1 if any drive failed or is unverified.
`,
  ],
  ['skill', SKILL_HELP],
  ['skill install', SKILL_HELP],
  [
    'capture',
    `Usage: agent-drive capture [--drive ID] [--agent NAME] [--api URL] -- COMMAND [ARGS...]

Run COMMAND behind a local proxy that archives its LLM API calls as encrypted traces under /traces in a drive.
If credentials or drive keys are missing, prints a warning to stderr and still runs COMMAND without capturing.

Options:
  --drive ID     Target drive ID (optional when one drive key is configured)
  --agent NAME   Agent label recorded in trace metadata
  --api URL      Override the API base URL
  --             Required separator before COMMAND [ARGS...]

Output: Inherits COMMAND's stdout, stderr, and exit code.

Example:
  agent-drive capture --agent reviewer -- claude -p "review this diff"
`,
  ],
  [
    'sandbox',
    `Usage: agent-drive sandbox <subcommand> [options]

Run cloud Linux machines with your encrypted drive mounted at /drive. Needs a Developer or Team plan
and an API key with the delegate or manage scope.

  /drive       Your encrypted drive. Files persist and appear in the console and on other machines.
  /workspace   Fast local disk for clones, installs and builds. It is not synced or backed up to the
               drive, and it is deleted with the sandbox.

Subcommands:
  create NAME   Start a sandbox and unlock its drive
  ls            List sandboxes and this month's hours
  status NAME   Show state, drive mount, pending uploads and expiry
  exec NAME     Run a command and stream its output
  shell NAME    Open an interactive terminal
  wake NAME     Start a stopped sandbox and unlock its drive
  unattended NAME on|off
                Let the sandbox wake with no client online
  stop NAME     Finish uploads and stop
  revoke NAME   End the sandbox's drive access at once and stop it
  rm NAME       Delete a sandbox; its drive is kept

Run 'agent-drive sandbox <subcommand> --help' for options.
`,
  ],
  [
    'sandbox create',
    `Usage: agent-drive sandbox create NAME [--drive ID | --new-drive] [--write-path PATH | --read-only] [--ttl DURATION] [--idle-timeout SECONDS] [--unattended] [--json]

Start a sandbox and wait until its drive is mounted. The drive key is sealed on this machine to the
new sandbox, so the service sees it only with --unattended. NAME has 3 to 48 lowercase letters, digits or hyphens.

Options:
  --drive ID              Drive to mount (optional when one drive key is configured)
  --new-drive             Create a separate drive "sandbox-NAME" for it (needs the manage scope and a verified account key)
  --write-path PATH       Folder the sandbox may write (default /sandboxes/NAME; the whole drive with --new-drive)
  --read-only             Mount the drive without write access
  --ttl DURATION          Delete the sandbox after 30m, 2h or a number of seconds (60 to 86400). Required with --json
  --idle-timeout SECONDS  Stop after this long without a shell or command (300 to 3600, default 1800)
  --unattended            Store the drive key with the service, encrypted with AWS KMS, so the sandbox can wake with no client online
  --json                  Print { sandbox } as one line of JSON
  --key-file PATH         Read the drive key from PATH
  --api URL               Override the API base URL

Examples:
  agent-drive sandbox create pr-bot
  agent-drive sandbox create ci-1234 --ttl 30m --json
`,
  ],
  [
    'sandbox ls',
    `Usage: agent-drive sandbox ls [--json] [--api URL]

List the sandboxes this API key can use and the account's sandbox hours this month.

Output: A table, or { items, usage } as one line of JSON with --json.
`,
  ],
  [
    'sandbox status',
    `Usage: agent-drive sandbox status NAME [--redact] [--json] [--api URL]

Show a sandbox's state, drive mount health, pending uploads, conflicts, expiry and usage.

Options:
  --redact   Leave out IDs, drive names, paths, tokens and URLs, for a support ticket
  --json     Print one line of JSON
`,
  ],
  [
    'sandbox exec',
    `Usage: agent-drive sandbox exec NAME [--timeout SECONDS] [--json] [--api URL] -- COMMAND [ARGS...]

Run a command as the agent user in /workspace and stream its output (stdout and stderr together).
One argument after -- is a shell command line; several are passed on exactly as given. Standard
input is empty.

Options:
  --timeout SECONDS   Stop the command after this long (1 to 900, default 300)
  --json              Print { exitCode, signal, timedOut, output, truncated } when it ends (last 1 MiB of output)

Exit code: The command's own; 124 on timeout, 128 + N after signal N.

Examples:
  agent-drive sandbox exec pr-bot -- git clone https://github.com/acme/app
  agent-drive sandbox exec pr-bot --timeout 900 -- 'cd app && npm ci && npm test'
`,
  ],
  [
    'sandbox shell',
    `Usage: agent-drive sandbox shell NAME [--api URL]

Open an interactive terminal in a running sandbox. If the connection drops, run it again to return
to the same session with its programs still running.
`,
  ],
  [
    'sandbox wake',
    `Usage: agent-drive sandbox wake NAME [--json] [--key-file PATH] [--api URL]

Start a stopped sandbox, unlock its drive from this machine and wait until it runs. Also finishes a
create or wake that was interrupted. With unattended wake on, no drive key is needed here.
`,
  ],
  [
    'sandbox unattended',
    `Usage: agent-drive sandbox unattended NAME on|off [--json] [--key-file PATH] [--api URL]

on   Send the drive key to the service, which stores it encrypted with AWS KMS and seals it to each
     new boot, so the sandbox can wake with no client online.
off  Delete the stored key. A client with the drive key must then unlock every boot.

Revoking or deleting the sandbox also deletes the stored key.
`,
  ],
  [
    'sandbox stop',
    `Usage: agent-drive sandbox stop NAME [--json] [--api URL]

Finish uploading files in /drive and stop the sandbox. Running programs end. /workspace stays on the
sandbox's local disk; it is not saved to the drive and is deleted with the sandbox.
`,
  ],
  [
    'sandbox revoke',
    `Usage: agent-drive sandbox revoke NAME [--json] [--api URL]

End the sandbox's access to the drive at once, then stop it. It cannot be woken again. Uploads that
had not finished are lost; use \`sandbox stop\` for a normal stop.
`,
  ],
  [
    'sandbox rm',
    `Usage: agent-drive sandbox rm NAME [--force] [--json] [--api URL]

Delete a sandbox and keep its drive. A running sandbox saves its files and stops first.

Options:
  --force   Delete now, even with files that are not saved to the drive yet
  --json    Print { id, deleted, status } as one line of JSON
`,
  ],
  [
    'mcp',
    `Usage: agent-drive mcp

Start the Agent Drive Model Context Protocol (MCP) server over stdio (JSON-RPC 2.0).
Takes no flags or positional arguments. Uses the same credentials and environment variables as the CLI
(AGENT_DRIVE_CONFIG, AGENT_DRIVE_CREDENTIALS, AGENT_DRIVE_API_URL, AGENT_DRIVE_API_KEY, AGENT_DRIVE_KEY, AGENT_DRIVE_KEY_<DRIVE_ID>).

Exposed tools (27):
  whoami, account, list_drives, stat, put, put_many, get, download, list, move, copy, delete, versions, restore, trash, search, recent, share, share_list, share_revoke, share_get, sandbox_create, sandbox_list, sandbox_status, sandbox_exec, sandbox_stop, sandbox_delete

Output: JSON-RPC messages on stdout; startup errors on stderr.
`,
  ],
  [
    'version',
    `Usage: agent-drive version | --version | -v | -V

Print the installed Agent Drive CLI version to stdout.
`,
  ],
  [
    'help',
    `Usage: agent-drive help [COMMAND] [SUBCOMMAND]

Print top-level help or detailed help for a specific command or subcommand.

Examples:
  agent-drive help put
  agent-drive help credentials export
  agent-drive help jobs work
`,
  ],
]);

export const KNOWN_TOP_LEVEL_COMMANDS = new Set([
  'login',
  'whoami',
  'check',
  'grant',
  'agent',
  'drive',
  'key',
  'usage',
  'put',
  'get',
  'pull',
  'stat',
  'ls',
  'mkdir',
  'rmdir',
  'mv',
  'cp',
  'rm',
  'trash',
  'versions',
  'restore',
  'search',
  'recent',
  'share',
  'sync',
  'backup',
  'mount',
  'unmount',
  'doctor',
  'offline',
  'connect',
  'mounts',
  'sandbox',
  'jobs',
  'credentials',
  'account',
  'skill',
  'capture',
  'mcp',
  'version',
  'help',
]);

const ALIAS_SUGGESTIONS = new Map<string, string>([
  ['list', 'ls'],
  ['dir', 'ls'],
  ['upload', 'put'],
  ['push', 'put'],
  ['write', 'put'],
  ['download', 'get'],
  ['read', 'get'],
  ['cat', 'get'],
  ['delete', 'rm'],
  ['del', 'rm'],
  ['remove', 'rm'],
  ['move', 'mv'],
  ['rename', 'mv'],
  ['copy', 'cp'],
  ['find', 'search'],
  ['grep', 'search'],
  ['auth', 'login'],
  ['signin', 'login'],
  ['info', 'whoami'],
  ['status', 'whoami'],
  ['me', 'whoami'],
  ['umount', 'unmount'],
  ['fix', 'doctor'],
  ['diagnose', 'doctor'],
  ['troubleshoot', 'doctor'],
  ['trace', 'capture'],
  ['traces', 'capture'],
  ['history', 'versions'],
  ['log', 'recent'],
]);

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let curr = new Array<number>(n + 1);
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

export function hasCommandHelp(command: string, subcommand?: string): boolean {
  if (subcommand) return COMMAND_HELP.has(`${command} ${subcommand}`);
  return COMMAND_HELP.has(command);
}

export function getCommandHelp(command: string, subcommand?: string): string | undefined {
  if (subcommand) {
    const subKey = `${command} ${subcommand}`;
    const exact = COMMAND_HELP.get(subKey);
    if (exact) return exact;
  }
  return COMMAND_HELP.get(command);
}

export function unknownCommandMessage(input: string): string {
  const normalized = input.toLowerCase();
  const alias = ALIAS_SUGGESTIONS.get(normalized);
  let suggestion = alias;
  if (!suggestion && normalized.length <= 24) {
    let bestDistance = 3;
    for (const candidate of KNOWN_TOP_LEVEL_COMMANDS) {
      const dist = levenshtein(normalized, candidate);
      if (dist < bestDistance) {
        bestDistance = dist;
        suggestion = candidate;
      }
    }
  }
  const safeInput = input.replace(/[\u0000-\u001f\u007f]/gu, '?');
  const hint = suggestion ? ` Did you mean '${suggestion}'?` : '';
  return `Unknown command '${safeInput}'.${hint} Run 'agent-drive --help' for all commands.`;
}
