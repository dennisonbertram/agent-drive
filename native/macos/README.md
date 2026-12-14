# Agent Drive Finder for macOS

The CLI registers a drive in Finder through Apple's File Provider framework. Finder reads file contents in authenticated ranges. Writes and renames check the last observed version before saving. If a save conflicts with a newer version, the bridge keeps the user's edits on disk and returns their recovery path.

The CLI holds the drive key. The extension connects to it over an authenticated loopback connection and discovers which operations the configured key permits.

## Install the released app

Requires macOS 13 or later. After [login](../../docs/connect-an-agent.md), run:

```sh
agent-drive mount
```

The CLI uses an installed app only if its signature matches the official team; otherwise, or when the installed app is older than the release the CLI pins, it installs the released app into `~/Applications` and turns on the extension. It then mounts at `~/AgentDrive`. The mount runs from the per-user LaunchAgent `xyz.agentdrive.mount`, so it survives closing the terminal and returns at login; `agent-drive mount status` checks it and `agent-drive unmount` removes it. Use `agent-drive mount --foreground` to keep the mount in the terminal while testing a build. Locally signed builds are refused unless `AGENT_DRIVE_FINDER_HELPER` points at their `Contents/MacOS/AgentDriveFinder`.

## Menu bar

`Agent Drive.app` includes a menu bar item, `Contents/Library/LoginItems/Agent Drive Menu.app`. It appears by itself on each mount, including the one at login, and when you open Agent Drive from Finder or Spotlight. It opens at login by default; turn that off with **Open at Login**, and it then stays out of the menu bar after a mount until you open Agent Drive yourself. The Finder helper opens it only if its signature matches the helper's own team and the bundle ID `xyz.agentdrive.finder.menu`.

- The icon shows the state: mounted, mounting or uploading, not mounted, or needs attention. The first line of the menu says it in words, for example "Research is mounted" or "Needs attention: Click Agent Drive in the Finder sidebar and choose Enable."
- **Open Drive in Finder**, **Mount** and **Unmount** run `agent-drive mount` and `agent-drive unmount`. A failure shows the CLI's one-sentence reason.
- **Recent Files** lists the ten newest files (`agent-drive ls --sort modified`). Choosing one shows it in Finder.
- Drop files or folders on the icon, or choose **Upload Files…**, to upload them to `/uploads/<today>/` on the drive that was mounted when you dropped them. Files use `agent-drive put` and get a numbered name if one already exists; each folder gets its own free name (`Project`, `Project 2`, ...) and uses `agent-drive backup --prefix`. Links, pipes and devices are refused, and an item that changes between the drop and the upload is not uploaded. **Transfers** lists the results, with **Cancel Upload** for the running one and **Retry Failed Uploads** after a failure. Up to 500 uploads can wait at once.
- **Quick search**: press Control-Option-O in any app, or choose **Search Drive…**, and type. Results appear as you pause typing; the arrow keys move, Return shows the file in Finder (a folder opens), and Escape or a click elsewhere closes the panel. It runs `agent-drive search --query=TEXT` on each mounted drive, so it matches file names and folder paths, not file contents. It opens only items inside the mounted folder and never launches an app. The shortcut uses `RegisterEventHotKey`, which needs no Accessibility permission; if another app holds Control-Option-O, the menu says so and **Search Drive…** still works.

The menu app does everything through the installed `agent-drive` CLI and makes no network calls of its own. It looks for the CLI in `/opt/homebrew/bin`, `/usr/local/bin`, Volta, nvm (newest version first), `~/.npm-global/bin`, pnpm, `~/.local/bin` and Bun. It uses a CLI only if the CLI, the `node` it runs and every folder above them belong to you or root and cannot be changed by other users (Homebrew's `admin`-group folders are allowed); otherwise the menu names the path it refused. It runs the CLI directly, in its own process group so a timeout or Cancel stops its children too, never through a shell, with only `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `PATH`, `LANG` and `NO_COLOR` set, so no `AGENT_DRIVE_*` variable reaches it. It treats CLI output as untrusted: output is capped, JSON is schema-checked, and messages are cut to one line with anything that looks like a key removed. If the CLI is missing or too old, the menu says so and offers **Copy Install Command**. Unlike the Finder app, the menu app is not sandboxed, because the CLI needs your home folder and `launchctl`; it has no app group and never sees a key.

The menu logic lives in `Sources/AgentDriveMenuCore` and is covered by `swift test --package-path native/macos`; `Menu/AgentDriveMenuApp.swift` and `Menu/QuickSearchPanel.swift` are the AppKit layer.

### Offline folders

`agent-drive offline add PATH` saves a drive path in the CLI config (at most 64 paths and 32 KiB per drive, 256 paths and 48 KiB for all drives of one API, 987 bytes per path; an invalid hand-edited list is ignored with a warning). The mount's loopback bridge puts only `offlineRevision`, a 16-hex-digit digest of the list, in each `capabilities` response; when it is present the extension fetches the list with the separate `offline` call (both re-read the config). In the one `Agent Drive` domain the router (`createDriveRouter` in `mount-drives.ts`) merges every mounted drive's list and prefixes each path with `/<driveId>`, which keeps it within the 1024-byte canonical path limit; only paths inside a drive folder can be pinned there. A per-drive domain (one drive mounted with an older app, including 0.3.1 `p:` domains) gets that drive's unprefixed paths. A failed `offline` call fails the session instead of reading as "nothing pinned". The extension gives exactly the listed items `contentPolicy = .downloadEagerlyAndKeepDownloaded` (macOS 13+) and every other item the system default (`.inherited`; `.downloadLazily` on the root), so a pinned folder's subtree inherits the policy; unpinning re-reports only that one item. Item versions are fixed-size digests (the policy is part of the metadata digest), within the 128-byte component limit.

The working set carries the change. Its sync anchor is `offline:<revision>` (anchors are limited to 500 bytes); the snapshot it names (identifier and version digest per pinned path) is persisted in the app group as `offline-snapshot-<drive>.json`. `enumerateChanges` refetches capabilities (never joining a request that started before the signal), stats each pinned or previously pinned path and reports updates for new, changed, unpinned or replaced items and deletions for confirmed-missing ones (`ENOENT`/`ENOTDIR`) under their old identifiers. Any other error fails the pass without changing the snapshot, so the system retries from the same anchor. An unknown or stale anchor expires and forces a full working-set enumeration. `AgentDriveFinder signal DRIVE_ID` signals the working set and `connect` signals once at startup. The CLI runs `signal` only with the verified app (`findVerifiedFinderApp`, no install, registration or `AGENT_DRIVE_FINDER_HELPER`), only when its version is at least `MIN_OFFLINE_APP_VERSION` (`mount-mac-install.ts`, 0.4.0, matching `MARKETING_VERSION` in `project.yml`), and only when the background mount serves the same drive, API origin and config file.

### Publishing a new release

The CLI pins the release in `FINDER_APP_RELEASE` (`packages/agent-drive/src/mount-mac-install.ts`): the version, the zip URL, its SHA-256, and the signing team ID. After publishing a new notarized zip, update all four in one CLI release:

```sh
shasum -a 256 Agent-Drive-Finder-X.Y.Z.zip
codesign -dv "Agent Drive.app" 2>&1 | grep TeamIdentifier
plutil -extract CFBundleShortVersionString raw "Agent Drive.app/Contents/Info.plist"
```

`version` must equal the app's `CFBundleShortVersionString` (x.y.z); the CLI refuses a download whose version differs. Bumping `FINDER_APP_RELEASE` ships the new app to existing users the next time they run `agent-drive mount` in a terminal (the background job never downloads). `ensureLatestFinderApp` checks each copy in `/Applications` and `~/Applications` at its real path with the same Developer ID requirement and `spctl` notarization check as a download, and picks the highest version. Only when every verified copy has a readable version older than the pin does it download and verify the pinned release. It then re-checks that the `~/Applications` copy it selected is still the same bundle (path, inode, version), moves it into a hidden `.agent-drive-finder-old-*` folder, moves the new app in, verifies it again in place, runs `pluginkit -a`, and only then deletes the old copy. Any failure puts the old copy back; if the CLI dies between the two renames, the next run restores the verified backup first. A copy whose real path is in `/Applications` is never moved or deleted. An upgrade does not run `pluginkit -e use`, so a user's "off" choice stays. If the download or a check fails, the mount re-verifies and uses the older app with one line, unless it is below `MIN_SAFE_FINDER_VERSION`; raise that constant to stop a release with a known problem from being used as a fallback.

**Two copies.** macOS runs one copy of the extension per bundle ID, and `pluginkit -a` is silently ignored for an app LaunchServices does not know about or while another copy with the same ID is registered (pkd logs `plug-ins outside containing apps must be protected by SIP`, and the new helper then fails with FileProvider -2003 because it talks to the old extension). So on every mount `switchFinderExtension` runs `lsregister -f` on the selected app, lists the registered copies with `pluginkit -m -D -v -i xyz.agentdrive.finder.fileprovider`, runs `pluginkit -r` only for copies that re-verify as signed, notarized Agent Drive apps older than the selected one, runs `pluginkit -a`, and confirms with `pluginkit -m -v` that macOS elects the selected copy (or a verified copy of the same version). Unverified, unreadable and newer copies are left registered with one line. If the elected copy is still wrong it throws a `permanent` error, so the LaunchAgent does not restart-loop. It never moves or deletes an app and never changes the user's on/off election; `agent-drive doctor` reports the elected copy and runs the same routine.

For development or building a new version from source, use the instructions below. The [macOS builder workflow](https://github.com/dennisonbertram/agent-drive/actions/workflows/mount-macos.yml) compiles the app but does not sign, notarize, or publish it.

## Supported operations

- Files can be read, created, edited, renamed, and deleted when the authenticated capability response grants each operation and the path is within the reported write scope.
- Directories can be listed, created, and deleted. Recursive delete processes paged children and checks each file version before unlinking; the parent directory is removed last. This is not an atomic subtree transaction. If another process adds an entry during deletion, the final `rmdir` fails and leaves the directory in place, although earlier children from the user's recursive delete may already have been removed.
- **Finder Trash with Put Back.** With a key that can delete, Move to Trash soft-deletes a file (the same version-guarded delete as `agent-drive rm`) and the file appears in Finder's Trash. Files deleted elsewhere (the CLI, the console, another agent) appear there too. Put Back, or dragging the file out of the Trash, restores it at the path it was deleted from; if it lands in a different folder or under a new name, it is then renamed. Put Back restores exactly the version Finder showed: if the file was already restored, edited or deleted again elsewhere, Finder reports a conflict and refreshes the Trash instead of changing the file. Restoring fails while another file or folder occupies the original path or one of its parent folders; free that path, or restore under a new name with `agent-drive restore` and `agent-drive mv`. If the rename after a restore fails (for example the destination name is taken), Finder reports the failure and shows the file at its original path. An edit saved in Finder after the file was trashed elsewhere is not lost: it fails as a conflict and the staged copy stays at the reported recovery path. Agent Drive never hard-deletes from Finder: Empty Trash and Delete Immediately leave Agent Drive files in the Trash, where they stay restorable, and never delete a file that was put back in the meantime. Folders are deleted as before (their files go to the trash one by one). Keys without delete access, and paths outside the key's write paths, do not offer Move to Trash or Put Back. The CLI reports the `trash` capability and the `trash` and `restore` bridge operations only on macOS, only for such keys, and only when the server supports a version-pinned restore (checked once at mount); otherwise the Trash stays empty. Deleting a file from a mounted folder elsewhere refreshes Finder's Trash the next time Finder refreshes that folder.
- Directory rename and move are not advertised. The current guarded rename API requires a stable source file version, and directory metadata has no such version. The extension does not emulate a directory move by copying and deleting its contents.
- One domain, `Agent Drive` (identifier `agent-drive`), holds a folder per drive. The CLI starts it with `AgentDriveFinder connect-drives`, names the folders after the drives and routes each request by its first path component, the drive id. The root is read-only; each drive folder has that drive's capabilities. File identifiers are `f:<driveId>:<fileId>`, folders `d:<base64url(path)>`. The sandboxed app has no network access (only the extension does), so the CLI checks the drive list every 60 s and, when it changed, writes `refresh` to the helper's stdin; the helper then signals the root and working set. The extension refetches capabilities every 60 s. Finder's Trash lists every drive's soft-deleted files (paths prefixed with the drive id) and is off for a drive whose server cannot restore a pinned version, and in 0.3.1 per-drive domains. The stdin channel is covered by a CLI test; Finder's reaction to the signal needs a real Mac.
- `AgentDriveFinder tidy` removes the per-drive domains of earlier versions (`agent-drive-<uuid>`) with `preserveDirtyUserData`, one at a time while holding that drive's lock, and writes one JSON line per outcome as it happens. It keeps a drive with pending CLI uploads, one an older mount uses, and every domain when the CLI reports a journal it cannot tie to a drive (`keepAll`). `connect DRIVE_ID` still registers one per-drive domain; those domains keep the 0.3.1 `p:<base64url(path)>` identifiers so a 0.3.1 domain keeps working, renames included (by path, as 0.3.1 did). See `docs/plans/single-mount.md`.
- The File Provider working set is empty. Full directory enumeration remains paged. An unknown sync anchor expires and causes a full rescan.

## Build and test

Requirements: macOS, Xcode with the macOS SDK, Swift 6, and XcodeGen. Install
XcodeGen with `brew install xcodegen` if it is not already installed.

Run the core tests with:

```sh
swift test --package-path native/macos
```

These Swift package tests do not need a provisioning profile or app-group
entitlement. They test the bridge and connection store without registering a
File Provider domain.

Build an unsigned app and embedded extension outside the repository with:

```sh
native/macos/build-app.sh build "$TMPDIR/Agent Drive.app"
```

This mode compiles both Xcode targets but is not a runnable mount: the app and
extension are unsigned and cannot access their shared app-group container.
GitHub Actions runs this build on `macos-15` after the Swift package tests. It
does not sign, notarize, or publish the app.

For a local signed build, use an installed development signing identity and its
team ID:

```sh
AGENT_DRIVE_MACOS_TEAM_ID=ABCDE12345 \
AGENT_DRIVE_MACOS_SIGNING_IDENTITY='Apple Development: Developer Name (ABCDE12345)' \
  native/macos/build-app.sh local "$TMPDIR/Agent Drive.app"
```

The team ID must match the identity. Run a native mount smoke test from a logged
in macOS user session with:

```sh
node native/macos/native-finder-probe.mjs \
  "$TMPDIR/Agent Drive.app/Contents/MacOS/AgentDriveFinder"
```

The probe uses a random synthetic drive ID and a loopback-only fixture. It
registers a temporary synthetic File Provider domain, which the helper removes
with an ownership check while it still owns the drive connection. Run it from a
dedicated, signed-in test macOS account. Do not point it at a real drive or real
files.

## Signing and public distribution

The app and its embedded `AgentDriveFileProvider.appex` both declare the same
team-prefixed app group from `project.yml`:
`$(DEVELOPMENT_TEAM).group.xyz.agentdrive.finder`. Both bundles must be signed
with the same authorized team so macOS grants them access to that shared
container. Apple documents that this team-prefixed format on macOS does not
need a provisioning profile; the test executable also needs no profile. Keep
the app sandbox, extension network-client entitlement, bundle identifiers, and
group name from `project.yml` intact.

For direct distribution, use an existing, user-authorized **Developer ID
Application** identity for that same team. The distribution helper archives
and exports with Xcode, checks the signatures and matching app-group
entitlements for both bundles, requires the hardened runtime, submits the
exported app to Apple's notary service using an existing `notarytool` keychain
profile, staples the ticket, checks the stapled app with Gatekeeper, and writes
a zip file outside the repository. It never uploads a GitHub release or other
public artifact.

Configure these environment variables in the shell before running the helper:

```sh
export AGENT_DRIVE_MACOS_TEAM_ID='ABCDE12345'
export AGENT_DRIVE_MACOS_SIGNING_IDENTITY='Developer ID Application: Developer Name (ABCDE12345)'
export AGENT_DRIVE_MACOS_NOTARY_PROFILE='agent-drive-notary'
native/macos/build-app.sh distribute "$HOME/Downloads/Agent Drive.zip"
```

`AGENT_DRIVE_MACOS_NOTARY_PROFILE` is the keychain profile **name**, not a
password. Keep Apple private keys and notary credentials in Keychain; never put
them in command arguments, source files, or GitHub Actions for this workflow.
The distribution mode contacts Apple's notary service, so run it only when a
public distribution candidate is ready and authorized. The resulting zip still
needs a separate, reviewed publishing step.

References:

- [XcodeGen usage](https://github.com/yonaskolb/XcodeGen#usage)
- [Apple: accessing app-group containers](https://developer.apple.com/documentation/xcode/accessing-app-group-containers)
- [Apple: distribution-signed macOS code](https://developer.apple.com/documentation/xcode/creating-distribution-signed-code-for-the-mac)
- [Apple: notarizing macOS software](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
- [Apple: packaging macOS software](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution)

## Synthetic Finder probe

`native-finder-probe.mjs` starts a loopback-only, read-only RPC fixture and
requests a temporary File Provider domain in the private helper startup line.
The helper removes the domain it created with Apple's
`preserveDirtyUserData` mode, and only while that helper still owns the drive's
connection descriptor. If the generated domain identifier already exists, the
probe stops without disconnecting or removing it. Normal CLI mounts omit the
temporary flag and keep the existing persistent-domain lifecycle. Run the probe
only in a dedicated logged-in test macOS account; it verifies a synthetic list
and a bounded read of `sample.txt` and must not be pointed at a real drive.
