# Changelog

## 0.8.1 (2026-12-29)

This release fixes bugs found by fuzzing the CLI, mounts, backup and trace capture.

**Files that could be lost or wrong**

- **Backup**: a file could be reported as unchanged while the drive held different content, after an upload whose reply was lost or a manifest that could not be saved. `backup` now forgets the old hash before it uploads, and a file fails if that cannot be saved.
- **`pull --overwrite`**: two remote names that are the same name on your disk, such as `README.md` and `readme.md` on a Mac, no longer replace each other. The first is kept and the second is reported as failed.
- **Linux mounts, appending**: a program that adds to the end of a file no longer overwrites bytes that another machine had just added.
- **Mounts, lost replies**: when the reply to a save is lost, later saves of the open file work instead of failing as conflicts. If the outcome of a new file's save cannot be found out, its edits are kept in a recovery file.
- **Mounts, recovery**: damaged recovery records no longer cause unsaved edits to be deleted.
- **Linux mounts, replaced files**: reopening a file that was replaced no longer reads or overwrites the new one.

**Interrupting and downloads**

- Ctrl-C during `get` or `pull` removes the partly decrypted file and exits with 130 (143 for SIGTERM). `pull` also stops while it is still listing files.
- `get` and `pull` save to drives without hard links, such as FAT and exFAT.
- `login` keeps waiting for approval through temporary server errors, up to five in a row.
- An answer from the server that is not JSON is now an error instead of being read as success.

**Mounts and live workspaces**

- Linux: other programs can read a file that is still being written, new and edited files show the right time, folder listings refresh after a rewind and no longer repeat files, and one name over 255 bytes no longer hides a whole folder.
- Linux: a folder can be removed when only deleted files in it are still open, and is kept while a new file in it is not saved yet.
- A dropped SSH connection no longer crashes a live workspace, and a mount helper that dies no longer crashes `mount`.
- A lock left from before a restart no longer blocks `mount` and `unmount`.
- macOS: Finder folder names stay the same when drives are added or removed. A folder name over 100 characters is renamed once.

**Backup, traces and jobs**

- `backup` works on `/`, and no longer hangs on a file that was replaced by a named pipe.
- A leftover lock no longer blocks trace uploads, and queued traces are checked before upload.
- `jobs work` no longer stops when a job leaves read-only folders behind.

## 0.8.0 (2026-12-27)

- **Linux mounts no longer overwrite a restored file with deleted data**: when a file was deleted while a program still had it open, later writes or crash recovery could upload the old program's bytes to the deleted path, bringing the file back or replacing a copy restored from Trash. A deleted file now stays deleted. If a delete fails without a clear answer, the mount checks the server before the next save, and unsaved edits it cannot publish are kept in a recovery file.
- **Fewer interrupted saves on Linux mounts**: a write that is refused before anything is stored, such as one over the size limit, now fails alone and the file stays open and can still be saved.
- **Live workspaces**: closing an edited file that was not saved returns its recovery file instead of an I/O error, closing a file after a save no longer fails, and the helper removes its temporary folder from the remote machine.
- **Uploads refuse the wrong drive key**: before the first encrypted write to a drive, the CLI, SDK and MCP server check that the key opens what is already stored there. With a key from another drive the write stops with "The drive key does not match drive ID. Nothing was uploaded." An empty drive, or an API key without the `read` scope, cannot be checked and works as before. Captured traces that cannot be uploaded because of a wrong key are kept on this machine.
- **`credentials import` never replaces a different saved drive key**: importing a bundle now stops without changing anything, as importing a recovery file already did, and says how to replace the key.
- **Secrets stay out of helper programs**: the browser opener, `git`, `launchctl`, `systemctl` and backup tools no longer receive any `AGENT_DRIVE_*` variable.
- `mounts forget NAME` also removes saved drive mounts, not only live workspaces.
- `mount` accepts a relative mountpoint again on macOS when it runs in the foreground.
- `sync` names a local file whose name cannot be stored in a drive, before uploading anything, and shows control characters in file names as text.
- Linux `mount` adds `--allow-other`, `--uid`, `--gid` and `--status-socket` for mounts that root makes for another user.

### Downgrading to 0.7.1

- If a Linux mount on 0.8.0 kept a recovery file for a deleted file, or crashed while a deleted file was still open, 0.7.1 cannot read that record and refuses to open any file on that drive's mount for editing. Recover the file with 0.8.0 before you downgrade.

## 0.7.1 (2026-12-15)

- **`login` no longer gets stuck on a revoked saved key**: when the API key saved on this machine was revoked or belongs to a different agent or account, `agent-drive login` failed every time with "The previous key was revoked; run agent-drive login again." It now prints "Your saved key no longer matches this account, so signing in fresh." and starts one new login with a new code and link. If that login is denied again, the error is shown and the saved config is left as it was. Drive keys already saved for the server are kept.

## 0.7.0 (2026-12-14)

- **Agent Drive for Finder 0.4.1 comes with `mount`**: besides the single Finder location, offline folders and Trash, the app now includes a menu bar app (mount and unmount, status, drop files on the icon to upload, recent files and transfers) and Control-Option-O quick search across your mounted drives.
- **No needless Enable prompt on macOS**: `mount` no longer registers the Finder extension again when macOS already runs the right copy, which made macOS briefly report it as unavailable and could print "Click Agent Drive in the Finder sidebar and choose Enable" although nothing was needed. The prompt now appears at once only when the extension is turned off, and otherwise only if it stays unavailable for more than 5 seconds.
- **Finder runs the app the CLI installed**: when an older Agent Drive.app is still in `/Applications` after `mount` installs a newer one into `~/Applications`, macOS kept running the old Finder extension and the mount failed with "A different version of the Agent Drive extension is running". `mount` now registers the installed app with macOS, unregisters the older copy's extension (the app stays on disk) and checks that macOS switched, printing `Switched Finder to Agent Drive for Finder 0.4.1 (the older copy in /Applications stays on disk but is no longer registered).` It repeats the check on every mount, so a Mac left in the broken state is repaired by the next one. `agent-drive doctor` shows which copy macOS runs and switches it, and the helper's version-mismatch error now points to `agent-drive doctor`.
- **One Finder location for all your drives**: on macOS, `agent-drive mount` opens a single **Agent Drive** location at `~/AgentDrive` with a folder per drive, named after the drive, instead of one sidebar entry per drive. It shows every drive with a key saved on this Mac (or only the ones you pass with repeated `--drive`), and drives added or removed later appear or disappear by themselves. It prints `Mounted 3 drives at ~/AgentDrive: free-pi Claude Code, Notes, Backups.`, removes the per-drive locations of earlier versions (`Tidied up N old Agent Drive locations.`) while keeping any unsynced change, and `mount status --json` lists `drives`. Needs Agent Drive.app 0.4.1, which `mount` now installs or updates to; with an older app the mount says so and mounts one drive as before. The first mount after the update shows Finder's one-time Enable prompt for the new single **Agent Drive** location.
- **Cap upload speed with `--limit-rate`**: `put`, `sync`, `backup` and `mount` accept `--limit-rate 2m` (bytes per second; `k`, `m`, `g` suffixes, from `16k` to `10g`) so large uploads leave room on a shared connection. `AGENT_DRIVE_LIMIT_RATE` sets a default; the flag wins. The cap covers everything the command uploads at once, including Finder saves through the mount; the macOS background mount keeps it. Downloads are unchanged.
- **Offline folders on macOS**: `agent-drive offline add /Projects` saves a drive folder or file to be kept downloaded in Finder; Finder downloads it in the background once it picks up the change, and the files then open without internet. `offline remove` lets Finder free the space again and `offline list` shows the list (`--json` for agents). The list is saved locally per drive; a running mount picks it up within seconds. Needs Agent Drive for Finder 0.4.0 or later, and the command says when the installed app is older.
- **`agent-drive mount` sets itself up on macOS**: with no arguments it mounts your only drive at `~/AgentDrive`. The first run downloads the Agent Drive app for Finder, verifies its pinned checksum, Developer ID signature and notarization, installs it into `~/Applications`, and enables its Finder extension. An existing `Agent Drive.app` is used only if it carries the official signature; development builds need `AGENT_DRIVE_FINDER_HELPER`. The extension is turned on only right after a fresh install, so a later "off" choice is respected. If macOS needs you to click Enable, the mount waits and continues by itself; Ctrl-C stops it cleanly. When it is ready it prints `Mounted <drive> at ~/AgentDrive` and opens Finder (skip with `--no-open`).
- With several saved drive keys, `mount` lists the drive IDs and names to choose from.
- **Deleted files in Finder's Trash, with Put Back**: on a mount whose key can delete, Move to Trash soft-deletes the file and it shows up in Finder's Trash next to files deleted from the CLI or console. Put Back restores it, and dragging it to another folder restores and moves it. Empty Trash never hard-deletes Agent Drive files; they stay restorable. Needs Agent Drive.app 0.4.1 and a server that supports restoring from Trash; against an older server the mount keeps Trash off and everything else works as before.
- `agent-drive trash` now includes each file's `versionId` and plaintext `size` (and `ciphertextSize`), and accepts `--json`.
- **The macOS mount keeps running**: in a terminal, `agent-drive mount` returns once the drive is mounted, and it stays mounted after you close the terminal and comes back at login. `agent-drive mount status` shows whether it is running (exit code 0 when mounted, `--json` for agents), and `agent-drive unmount` stops it and removes the login item. Use `--foreground` to keep the old blocking behavior; scripts without a terminal, CI and Linux are unchanged.
- **`agent-drive doctor`** finds why mounting or using Agent Drive does not work and fixes what it safely can, in one short checklist. It checks the config, the API key (telling apart no network, a revoked key and a wrong API URL), that a saved drive key opens its drive, and the mount setup: the Finder app, its extension, the background mount and `~/AgentDrive` on macOS, and the FUSE helper, `/dev/fuse` and `fusermount3` on Linux. It registers the Finder extension, restarts a stopped background mount (only when that job uses the credentials doctor just checked) and removes a stale login item by itself; for keys and a missing Finder app it prints the command to run. It never acts on a launchd job or plist it did not write, and never prints secrets from the mount log. `--check` only reports, `--json` is for agents, and a failed `agent-drive mount` setup step now ends with "Run `agent-drive doctor` to fix this."
- Installing the Finder app no longer turns its extension back on when you had turned it off, and `mount status` redacts tokens and URLs from the log line it quotes.
- **The Finder app updates itself**: when the installed `Agent Drive.app` is older than the release this CLI pins, `agent-drive mount` installs the new release into `~/Applications` with the same checksum, Developer ID signature and notarization checks, which now also apply to installed copies. An older copy there is replaced only after the new one is in place, verified and registered, and is restored if anything fails, including after a crash; `/Applications` is never changed, and an update keeps the Finder extension off if you turned it off. If the update cannot be installed, the mount continues with the older app and says why in one line (offline or failed verification), unless that app is below the minimum supported version.

## 0.6.5 (2026-12-13)

- **`share_get` MCP tool**: agents can open an Agent Drive share link through the local MCP server, with no API key. It returns small text inline or saves any file to a new `outputPath`. Assistants connected to the hosted `/mcp` server get it too, for text up to 64 KiB from links on the same service.

## 0.6.4 (2026-12-11)

- **Safer share downloads**: `share get` follows only trusted HTTPS destinations, refuses private and link-local addresses, times out stalled responses, never replaces an existing file unless asked, and cleans up after an interrupted download. It now saves into shared folders (with a warning) and onto filesystems without hard links.
- **Drive keys are never silently replaced**: device login and `credentials import` refuse to overwrite a saved key with a different one or to move a key to another API origin.
- **Linux mounts**: fixes for interrupted reads, failed staged writes, handle cleanup, large directory listings and recovery files.

## 0.6.3 (2026-12-07)

- `credentials export --to clipboard` now prints its message as soon as the copy is done. It used to stay silent for 60 seconds and clear the clipboard at the moment it printed.
- New `credentials export --drive ID --to clipboard` copies one drive's recovery key (never the API key or other drives) for pasting into the console's unlock dialog. It records no backup.
- Clipboard and 1Password helper programs no longer inherit Agent Drive secrets from the environment.

## 0.6.2 (2026-11-29)

- **Self-documenting CLI & strict validation**: Added dedicated per-command and per-subcommand `--help` / `-h` / `help <command> [subcommand]`, `-v` / `-V` version aliases, unknown-command suggestions (`list` -> `ls`, `upload` -> `put`, etc.), per-command option allowlists, and fail-fast local validation before loading credentials or touching the network. Fixed `login --token-stdin` with empty stdin so it fails cleanly instead of falling back to interactive device flow.
- **Control plane & metadata commands**: Added `drive list` (`drive ls`), `agent list` (`agent ls`), `key list` (`key ls`), `stat PATH [--version ID]`, `mkdir PATH`, `rmdir PATH`, `trash`, and `usage [--drive ID] [--prefix PATH]`.
- **Optimistic locking & atomic operations**: Added `rm PATH --if-version ID` (compare-and-delete via `/unlink`) and `mv SOURCE DESTINATION --overwrite | --if-dest-version ID | --if-source-version ID` (atomic CAS rename via `/rename`).
- **Sharing & client workflows**: Added `share list --path PATH`, `share get URL [LOCAL] [--output FILE|-]` (decrypt public share links without API credentials), `pull REMOTE_PREFIX LOCAL_DIR` / `get -r` (recursive directory download with `--overwrite` and `--dry-run`), `rm -r PATH` (recursive soft-delete with `--dry-run` and >100-file `--yes` guard), and `--all` auto-pagination on list commands.
- **MCP parity (13 -> 18 tools)**: Added `list_drives`, `stat`, `share_list`, `share_revoke`, and `trash` tools to `agent-drive mcp`.

## 0.6.1 (2026-11-28)

- Live-workspace mounts (`agent-drive connect`) now support atomic overwrites of existing regular files with optimistic version checks (`ESTALE` + recovery file on concurrent edits) and preserve original file permissions. Closing an unmodified read/write handle leaves the remote file untouched.
- Trace capture (`agent-drive capture`) now decompresses `br` (Brotli), `zstd`, and `deflate` (zlib and raw) responses in addition to `gzip`, with the same per-direction decompression size limit, so modern Anthropic and OpenAI SDK responses are saved as readable JSON/SSE traces.

## 0.6.0 (2026-11-28)

- `credentials export --drive ID --recovery-file PATH` writes one drive's key as a console recovery file. `credentials import` now accepts that file as well as a credentials bundle.
- `login` tells the approval page which drive keys this machine already holds (for example after importing a recovery file), so the page can connect that drive instead of creating a new, empty one.
- `credentials status` shows `keyFrom` for a drive key that came from a recovery file, a bundle, an approval or the environment.
- A login that changes the API key keeps backup records for drive keys that did not change. The CLI prints a one-line note that the saved bundle has the old API key.
- `check` fails only for drive keys made on this machine with no backup. For keys that came from elsewhere it prints a note that the other copy is the backup.
- `get REMOTE LOCAL` writes to LOCAL and refuses an existing file. `get REMOTE --output FILE` still replaces it.
- `skill install` replaces an existing SKILL.md, reports it as `replaced`, and has its own `--help`.
- `login` gives clearer errors for rate limits, a wrong API URL, a denied request and an unknown pairing code. `--token-stdin` is no longer overridden by `AGENT_DRIVE_API_KEY`.
- `AGENT_DRIVE_KEY` and `AGENT_DRIVE_KEY_<DRIVE_ID>` are listed in the help.
- `mount` on macOS without the Finder app prints where to download it.
- Setup error messages now say what to do next.

### Upgrading from 0.5.1

- `credentials status` can return `{"backedUp":true,"keyFrom":"..."}` with no `at` or `method`. Check those fields separately.
- `skill install` with no `--target` now exits 1 and writes to stderr when neither `~/.claude` nor `~/.codex` exists. Use `--target claude|codex|DIR` for unattended installs. On a reinstall it prints `replaced` instead of `wrote`.
- `put` and `get` reject relative remote paths. Remote paths must start with `/`.
- `credentials export --drive` requires `--recovery-file`. To back up all credentials, run the command without `--drive`.
