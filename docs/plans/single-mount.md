# One Finder location for every drive

Problem: on macOS every mounted drive becomes its own File Provider domain named
`Agent Drive <first 8 of the id>`. Six drives give six sidebar entries with ID
fragments. Goal: one location, `Agent Drive`, with one folder per drive named by
the drive's human name. `agent-drive mount` with no arguments mounts every drive
this Mac can use, and drives added later appear without a remount.

## Decisions

1. **One domain, one helper, one loopback bridge.** The CLI starts the Finder
   helper with a new subcommand, `connect-drives`. The helper registers a single
   domain (identifier `agent-drive`, display name `Agent Drive`) and stores its
   connection under the reserved key `00000000-0000-0000-0000-000000000000`, so
   `ConnectionStore`, `MountDescriptor` and the per-drive lock code are reused as is.
2. **Drive routing lives in the CLI.** The extension keeps speaking the existing
   RPC protocol with paths. In the new domain the first path component is the
   drive id: `/<driveId>/notes/a.md`. A router in the CLI (`mount-drives.ts`)
   strips the prefix and sends the request to that drive's existing
   `createMountBridge` dispatcher, which already enforces scopes, write paths and
   read-only per drive and owns that drive's writeback journal. Handle ids are
   returned as `<driveId>.<handleId>` so write, flush and close calls need no path.
   Paths in replies (`rename`, `finalizeWrite`) are re-prefixed. `list /` returns
   one directory entry per drive with `name` = folder name and a new `driveId`
   field; `stat /<driveId>` returns the same entry. A rename across drives fails
   with `EXDEV`. This keeps the Swift change small and lets Finder Trash and
   offline folders (in flight) compose: their paths are routed the same way.
3. **Item identifiers carry the drive.** Folder ids are path based, so
   `d:<base64("/<driveId>/a")>` already carries it. File ids become
   `f:<driveId>:<fileId>` in the new domain; resolving one scans only that drive.
   Legacy `f:<fileId>` ids keep working in legacy domains.
4. **Capabilities per drive.** `capabilities` returns the usual top-level object
   plus `drives: {<driveId>: <capabilities>}`. Swift dispatches every
   `allows*` check through the drive's entry. The root allows listing only: no
   file or folder can be created, renamed into or deleted at the root, and the
   drive folders themselves cannot be renamed or deleted. Creating at the root
   fails with one error: "Put files inside one of your drive folders. New drives
   are created in the Agent Drive console."
5. **Folder names.** The CLI owns naming (not the Swift identity store as first
   proposed), because the CLI also prints the names and keeps them for `mount
status`. Rules: replace `/`, `:` and `\` with `-`, drop control characters,
   trim, strip leading dots, cap at 100 characters and 255 UTF-8 bytes. Collisions
   are found the way APFS compares names (normalized, case-folded: `Straße` equals
   `STRASSE`). Empty names become `Drive (<id4>)`;
   collisions get ` (<first 4 of id>)`. Chosen names are saved in
   `mount-drive-names.json` next to the config, so an existing folder keeps its
   name while the drive's own name is unchanged; a console rename is picked up on
   the next refresh.
6. **Drive list refresh.** The router refetches the drive list (saved keys,
   reread from the config each time, on this API origin ∩ the key's `driveIds`,
   names from `GET /drives`) when the root is listed and every 60 s. The
   sandboxed app cannot reach the CLI over loopback, so when the list changes
   the CLI writes `refresh` to the helper's stdin and the helper signals the
   root and working set. Capabilities in the extension expire after 60 s and are
   sent as one shared object plus the drive ids, so many drives stay under the
   64 KB reply limit. A drive that disappears (key removed, scope narrowed) is
   hidden; its bridge, key and caches are released once its open write handles
   close. A 401/403 from the API stops the mount with one sentence (status shows
   it); a network error keeps the last list. No drive bridge, and so no journal
   recovery, starts before the helper accepts `connect-drives`.
   `--key-file`/`AGENT_DRIVE_KEY` pin the mount to the one drive they belong to.
7. **CLI.** `agent-drive mount [MOUNTPOINT]` mounts all drives; `--drive ID`
   (repeatable on macOS) restricts the set; `--read-only` applies to all. The
   job prints `Mounted 3 drives at ~/AgentDrive: free-pi Claude Code, Notes,
Backups.`; `mount status --json` adds `drives: [{id, name}]`. The LaunchAgent
   stays one job, and passes `--drive` only when the user restricted the set.
   Linux FUSE is unchanged: one drive, one `--drive`.

8. **Finder Trash.** The router serves the path-less `trash` listing by walking
   the drives one page at a time, prefixing entries with `/<driveId>`; its page
   tokens are its own random ids, never a drive's cursor. `restore` is routed by
   its path prefix to that drive's bridge, which keeps `requireTrashed`, the
   pinned version and the write-path checks. The pinned-restore probe runs per
   drive: capabilities carry `trash` plus `trashOffDriveIds`, so a drive whose
   server cannot restore a pinned version keeps Trash off alone. Trashed items
   are `f:<driveId>:<fileId>`, so Put Back resolves in the right drive. 0.3.1
   per-drive domains keep Trash off (a trashed `p:<path>` id could collide with a
   live file). All drives share the client's `--limit-rate` limiter.

## Migration

- The new helper has a `tidy` subcommand. It removes legacy domains (identifier
  `agent-drive-<uuid>`) with `NSFileProviderManager.remove(_:mode:)` and
  `.preserveDirtyUserData`, one at a time, each while holding that drive's lock
  (taken again right before the call, so a mount that started after planning
  is left alone). It writes one JSON line per outcome as it happens, so a
  preserved-data location is reported even if a later removal stalls.
- It removes nothing it cannot prove idle. Journal folders are hashes of
  (origin, drive, API credential); the CLI checks every folder under the
  writeback root. A folder of a known drive with a journal keeps that drive's
  domain; a folder holding a journal it cannot attribute (rotated key, removed
  key, other account), or one it cannot read, sends `keepAll` and every legacy
  domain stays. A lock that cannot be checked counts as held.
- `mount` runs it after the new location is ready and prints `Tidied up N old
Agent Drive locations.`, one sentence per preserved-data location, and one
  sentence when a drive's old location was kept for pending uploads. The TS
  export `tidyLegacyFinderLocations()` is what `agent-drive doctor` can call.
- **Old app fallback.** The released 0.3.1 helper only knows `connect` and
  cannot take a display name (it hard-codes `Agent Drive <id8>`). The CLI tries
  `connect-drives`; if the helper answers `unsupported-command`, mount prints one
  sentence ("Agent Drive.app is older than 0.4.0, so each drive mounts as its own
  location; update the app to see all drives in one place.") and mounts the one
  selected drive the old way. With several drives and no `--drive`, it asks for
  `--drive` as before. `FINDER_APP_SINGLE_MOUNT_VERSION = '0.4.0'` sits next to
  `FINDER_APP_RELEASE`; the pinned release is unchanged until the owner ships it.

## Migration from 0.3.1

Agent Drive.app 0.3.1 identified every item, file or folder, as
`p:<base64url(path)>` and kept sync anchors in memory only (`initial`, then
random UUIDs). `main` switched every domain to `d:`/`f:` identifiers and answered
`p:` identifiers with "no such item" plus a re-enumeration request. Run over a
real 0.3.1 domain this never converged: about four item-not-found errors per
second, an expired anchor on every change enumeration, items dropped from the
local view, and failed reads (`itemNotFound -1005`). Only the local cache was
affected.

Decision: an identifier scheme belongs to its domain and never changes inside it.

- **Per-drive domains (`agent-drive-<uuid>`) keep the 0.3.1 scheme.** The
  extension runs them with `pathIdentity`: items are reported as `p:<path>`,
  `p:` identifiers resolve by decoding and validating the path and stating it
  through the bridge, folders enumerate by path, and content fetches work. Files
  are renamed by path exactly as 0.3.1 did (the item then reports its new `p:`
  id), and an edit queued together with a rename is committed first, the rename
  following as a pending field. Nothing is replaced, so there is nothing to
  converge: macOS keeps every item it had.
- An identifier that is not `p:` in such a domain (left by a dev build of
  `main`) is answered once with `noSuchItem`, with no re-enumeration request and
  no drive scan; macOS drops it and the enumeration supplies the `p:` item.
- An anchor from a 0.3.1 process expires once (`syncAnchorExpired`); macOS then
  enumerates and later change enumerations succeed with no deletions. The
  extension keeps each folder's last snapshot and anchor across the enumerator
  objects macOS recreates, so a recreated enumerator accepts the anchor macOS
  holds instead of forcing another rescan.
- **The `Agent Drive` domain is new**, so it starts with `d:`/`f:<driveId>:`
  identifiers and never sees a `p:` identifier.
- Legacy domains are then removed by `tidy` (above), except while a drive has
  pending uploads or an older mount uses it; until then they keep working.

Tests: `LegacyDomainMigrationTests` replays the 0.3.1 forms through a stub
bridge (root enumeration, folder and file `p:` identifiers, a content fetch, a
0.3.1 anchor, and `d:`/`f:` identifiers in a 0.3.1 domain) and bounds the
number of bridge calls. Still to verify on a real Mac: the lead's run of this
build against the existing 0.3.1 domain.

## Risks

- Needs a new signed app build; until then users keep per-drive locations.
- Finder shows the sidebar label as `<app> - <domain>`, so the entry may read
  `Agent Drive - Agent Drive`; the domain display name is a one-line change if so.
- Removing a legacy domain evicts its downloaded copies; dirty data is preserved
  by macOS and reported, and pending CLI uploads block removal.
- Paths are 37 bytes longer inside the domain; still far under the 1024 limit.
- Unverified until a real-Mac run: sidebar label, root refresh timing, and the
  `tidy` removal on a machine with real legacy domains.
