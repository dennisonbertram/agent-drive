import Darwin
import FileProvider
import Foundation

public final class ProviderCore: Sendable {
    public let connectionState: ProviderConnectionState
    public let identityStore: ItemIdentityStore
    public let domainDisplayName: String
    private let temporaryDirectoryProvider: @Sendable () throws -> URL
    private let fdOps: FileDescriptorOps
    private let maxPages: Int
    /// Shared by every enumerator, so any enumerator accepts the anchors another one issued.
    private let enumerationState = EnumerationStateCache()
    /// Page tokens outlive the enumerators macOS recreates between pages.
    private let pageTokens = PageTokenTable()
    private let onLegacyIdentifierEncountered: @Sendable () -> Void
    private let onConflictRefresh: @Sendable (NSFileProviderItemIdentifier) -> Void
    private let offlineSnapshots: OfflineSnapshotStore

    public init(
        connectionState: ProviderConnectionState,
        identityStore: ItemIdentityStore,
        domainDisplayName: String,
        temporaryDirectoryProvider: @escaping @Sendable () throws -> URL,
        fdOps: FileDescriptorOps = .system,
        maxPages: Int = ProviderEnumerationState.defaultMaxPages,
        onLegacyIdentifierEncountered: @escaping @Sendable () -> Void = {},
        onConflictRefresh: @escaping @Sendable (NSFileProviderItemIdentifier) -> Void = { _ in },
        offlineSnapshots: OfflineSnapshotStore = OfflineSnapshotStore()
    ) {
        self.offlineSnapshots = offlineSnapshots
        self.connectionState = connectionState
        self.identityStore = identityStore
        self.domainDisplayName = domainDisplayName
        self.temporaryDirectoryProvider = temporaryDirectoryProvider
        self.fdOps = fdOps
        self.maxPages = max(1, maxPages)
        self.onLegacyIdentifierEncountered = onLegacyIdentifierEncountered
        self.onConflictRefresh = onConflictRefresh
    }

    public func invalidate() async {
        await connectionState.invalidate()
    }

    public func enumerator(for identifier: NSFileProviderItemIdentifier) throws -> ProviderDirectoryEnumerator {
        if identifier == .trashContainer {
            return ProviderDirectoryEnumerator(
                path: nil,
                connectionState: connectionState,
                identityStore: identityStore,
                maxPages: maxPages,
                listsTrash: true,
                stateCache: enumerationState,
                pageTokens: pageTokens
            )
        }
        let path: String?
        if identifier == .workingSet {
            path = nil
        } else if identifier == .rootContainer {
            path = "/"
        } else if identityStore.pathIdentity {
            // A 0.3.1 domain: folders are `p:<path>`; anything else is one clean "no such item".
            guard ItemPath.isLegacyPathIdentifier(identifier.rawValue),
                  let legacyPath = try? ItemPath(identifier: identifier.rawValue).path
            else { throw BridgeClientError.remote("ENOENT") }
            path = legacyPath
        } else if let dirPath = ItemPath.directoryPath(from: identifier.rawValue) {
            path = dirPath
        } else if ItemPath.isLegacyPathIdentifier(identifier.rawValue) {
            onLegacyIdentifierEncountered()
            throw BridgeClientError.remote("ENOENT")
        } else {
            throw BridgeClientError.invalidPath
        }
        let onConflictRefresh = self.onConflictRefresh
        return ProviderDirectoryEnumerator(
            path: path,
            connectionState: connectionState,
            identityStore: identityStore,
            maxPages: maxPages,
            // A file that vanished from a folder was usually deleted elsewhere (CLI, console,
            // another agent); refresh Finder's Trash so it shows up there.
            onFilesRemoved: { onConflictRefresh(.trashContainer) },
            stateCache: enumerationState,
            pageTokens: pageTokens,
            rootDisplayName: domainDisplayName,
            offlineSnapshots: offlineSnapshots
        )
    }

    public func item(for identifier: NSFileProviderItemIdentifier) async throws -> FileProviderItem {
        try Task.checkCancellation()
        if identifier == .rootContainer {
            let session = try await connectionState.activeSession()
            return FileProviderItem.root(displayName: domainDisplayName, capabilities: session.capabilities)
        }
        return try await connectionState.withSession { session in
            let resolved = try await self.identityStore.resolve(
                identifier: identifier,
                bridge: session.bridge,
                maxPages: self.maxPages,
                includeTrash: session.capabilities.supportsTrash
            )
            if resolved.isTrashed, let entry = resolved.entry {
                // Cached trash metadata may predate this session: the bridge only lists trashed
                // files the current key could put back, so anything else does not exist here.
                guard session.capabilities.allowsRestoring(resolved.path) else {
                    throw BridgeClientError.remote("ENOENT")
                }
                return FileProviderItem(
                    path: resolved.path, entry: entry, capabilities: session.capabilities, trashed: true
                )
            }
            let entry: BridgeEntry
            if let resolvedEntry = resolved.entry {
                entry = resolvedEntry
            } else {
                entry = try await session.bridge.stat(path: resolved.path)
            }
            await self.identityStore.record(path: resolved.path, entry: entry)
            return FileProviderItem(path: resolved.path, entry: entry, capabilities: session.capabilities)
        }
    }

    public func fetchContents(
        for identifier: NSFileProviderItemIdentifier,
        version requestedVersion: NSFileProviderItemVersion?,
        progress: Progress
    ) async throws -> (url: URL, item: FileProviderItem) {
        try Task.checkCancellation()
        let session = try await connectionState.activeSession()
        let resolved = try await identityStore.resolve(
            identifier: identifier,
            bridge: session.bridge,
            maxPages: maxPages
        )
        let path = resolved.path
        guard session.capabilities.allowsReading(path) else {
            throw BridgeClientError.notPermitted
        }
        let latest: BridgeEntry
        if let resolvedEntry = resolved.entry {
            latest = resolvedEntry
        } else {
            latest = try await session.bridge.stat(path: path)
        }
        guard latest.kind == "file", let latestVersion = latest.versionId else {
            throw BridgeClientError.invalidPath
        }
        let pinnedVersion: String
        if let requestedVersion {
            guard let value = String(data: requestedVersion.contentVersion, encoding: .utf8),
                  UUID(uuidString: value) != nil
            else { throw BridgeClientError.invalidRead }
            pinnedVersion = value
        } else {
            pinnedVersion = latestVersion
        }

        let expectedSize = pinnedVersion == latestVersion ? latest.size : nil
        progress.totalUnitCount = expectedSize ?? 0
        let directory = try temporaryDirectoryProvider()
        let target = directory.appendingPathComponent("agent-drive-\(UUID().uuidString).tmp")
        let fd = open(target.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw BridgeClientError.unavailable }
        let managedFD = ManagedFileDescriptor(descriptor: fd, ops: fdOps)
        var completedTransfer = false
        defer {
            managedFD.closeIfOpen()
            if !completedTransfer {
                _ = unlink(target.path)
            }
        }

        var offset: Int64 = 0
        let chunkSize = min(session.capabilities.maxReadBytes, 1_048_576)
        while expectedSize.map({ offset < $0 }) ?? true {
            try Task.checkCancellation()
            let requested = expectedSize.map { Int(min(Int64(chunkSize), $0 - offset)) } ?? chunkSize
            let bytes = try await session.bridge.read(
                path: path,
                versionId: pinnedVersion,
                offset: offset,
                size: requested
            )
            if expectedSize != nil && bytes.count != requested {
                throw BridgeClientError.malformedResponse
            }
            if bytes.isEmpty { break }
            try FileDescriptorIO.writeAll(bytes, to: fd)
            offset += Int64(bytes.count)
            progress.completedUnitCount = offset
            if bytes.count < requested { break }
        }
        if let expectedSize, offset != expectedSize {
            throw BridgeClientError.malformedResponse
        }
        try managedFD.syncAndClose()

        let resolvedEntry = BridgeEntry(
            name: latest.name,
            kind: latest.kind,
            size: offset,
            mtimeMs: latest.mtimeMs,
            versionId: pinnedVersion,
            readOnly: latest.readOnly,
            fileId: latest.stableFileId ?? resolved.stableFileId
        )
        await identityStore.record(path: path, entry: resolvedEntry)
        let item = FileProviderItem(path: path, entry: resolvedEntry, capabilities: session.capabilities)
        completedTransfer = true
        return (target, item)
    }

    public func fetchPartialContents(
        for identifier: NSFileProviderItemIdentifier,
        version requestedVersion: NSFileProviderItemVersion,
        minimalRange requestedRange: NSRange,
        aligningTo alignment: Int,
        progress: Progress
    ) async throws -> (url: URL, item: FileProviderItem, fetchedRange: NSRange) {
        try Task.checkCancellation()
        guard requestedRange.location >= 0, requestedRange.length > 0,
              requestedRange.location <= Int.max - requestedRange.length,
              alignment > 0
        else { throw BridgeClientError.invalidRead }

        let session = try await connectionState.activeSession()
        let resolved = try await identityStore.resolve(
            identifier: identifier,
            bridge: session.bridge,
            maxPages: maxPages
        )
        let path = resolved.path
        guard session.capabilities.allowsReading(path) else {
            throw BridgeClientError.notPermitted
        }
        guard let requestedVersionId = String(data: requestedVersion.contentVersion, encoding: .utf8),
              let requestedUUID = UUID(uuidString: requestedVersionId)
        else {
            throw BridgeClientError.invalidRead
        }
        let versionId = requestedUUID.uuidString.lowercased()
        let rawEntry = try await session.bridge.stat(path: path, versionId: versionId)
        guard rawEntry.kind == "file", let entryVersionId = rawEntry.versionId,
              UUID(uuidString: entryVersionId) == requestedUUID
        else {
            throw BridgeClientError.malformedResponse
        }
        let entry = BridgeEntry(
            name: rawEntry.name,
            kind: rawEntry.kind,
            size: rawEntry.size,
            mtimeMs: rawEntry.mtimeMs,
            versionId: rawEntry.versionId,
            readOnly: rawEntry.readOnly,
            fileId: rawEntry.stableFileId ?? resolved.stableFileId
        )
        let range = try AlignedByteRange.covering(
            offset: Int64(requestedRange.location),
            length: Int64(requestedRange.length),
            alignment: alignment,
            fileSize: entry.size
        )
        progress.totalUnitCount = range.length
        let directory = try temporaryDirectoryProvider()
        let target = directory.appendingPathComponent("agent-drive-\(UUID().uuidString).range.tmp")
        let fd = open(target.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw BridgeClientError.unavailable }
        let managedFD = ManagedFileDescriptor(descriptor: fd, ops: fdOps)
        var completedTransfer = false
        defer {
            managedFD.closeIfOpen()
            if !completedTransfer {
                _ = unlink(target.path)
            }
        }

        let end = range.offset + range.length
        guard ftruncate(fd, off_t(end)) == 0 else { throw BridgeClientError.unavailable }

        var position = range.offset
        while position < end {
            try Task.checkCancellation()
            let count = Int(min(Int64(min(session.capabilities.maxReadBytes, 1_048_576)), end - position))
            let bytes = try await session.bridge.read(
                path: path,
                versionId: versionId,
                offset: position,
                size: count
            )
            guard bytes.count == count else { throw BridgeClientError.malformedResponse }
            try FileDescriptorIO.writeAll(bytes, to: fd, at: position)
            position += Int64(bytes.count)
            progress.completedUnitCount = position - range.offset
        }
        try managedFD.syncAndClose()

        let item = FileProviderItem(path: path, entry: entry, capabilities: session.capabilities)
        let fetched = NSRange(location: Int(range.offset), length: Int(range.length))
        completedTransfer = true
        return (target, item, fetched)
    }

    public func createItem(
        parentIdentifier: NSFileProviderItemIdentifier,
        filename: String,
        isDirectory: Bool,
        contents url: URL?,
        fields: NSFileProviderItemFields,
        progress: Progress
    ) async throws -> (item: FileProviderItem, stillPendingFields: NSFileProviderItemFields) {
        try Task.checkCancellation()
        let parentPath = try await identityStore.resolveDirectoryPath(for: parentIdentifier)
        let path = try Self.childPath(parentPath: parentPath, name: filename)
        let session = try await connectionState.activeSession()
        if session.capabilities.isMultiDrive && parentPath == "/" { throw BridgeClientError.remote("EROFS") }
        let entry: BridgeEntry
        if isDirectory {
            guard url == nil,
                  session.capabilities.allowsCreating(path, under: parentPath)
            else { throw BridgeClientError.notPermitted }
            try await session.bridge.mkdir(path: path)
            entry = BridgeEntry(
                name: filename,
                kind: "directory",
                size: 0,
                mtimeMs: Int64(Date().timeIntervalSince1970 * 1_000),
                versionId: nil
            )
        } else {
            guard session.capabilities.allowsWrite(path) else { throw BridgeClientError.notPermitted }
            do {
                let result = try await stageAndCommit(
                    client: session.bridge,
                    path: path,
                    baseVersionId: nil,
                    contents: url,
                    capabilities: session.capabilities,
                    progress: progress
                )
                // Stat the newly committed file to acquire its stable server fileId immediately,
                // but only adopt the statted entry if its versionId matches the version we just
                // committed. If a newer remote edit landed in between, keep the committed version
                // pinned and signal a refresh so Finder never overwrites the remote edit silently.
                let committedEntry: BridgeEntry
                if let statted = try? await session.bridge.stat(path: path),
                   !statted.isDirectory {
                    if statted.versionId == result.flush.version {
                        committedEntry = statted
                    } else {
                        onConflictRefresh(parentIdentifier)
                        committedEntry = BridgeEntry(
                            name: filename,
                            kind: "file",
                            size: result.size,
                            mtimeMs: Int64(Date().timeIntervalSince1970 * 1_000),
                            versionId: result.flush.version
                        )
                    }
                } else {
                    committedEntry = BridgeEntry(
                        name: filename,
                        kind: "file",
                        size: result.size,
                        mtimeMs: Int64(Date().timeIntervalSince1970 * 1_000),
                        versionId: result.flush.version
                    )
                }
                entry = committedEntry
            } catch {
                notifyConflictIfNeeded(error, parentIdentifiers: [parentIdentifier])
                throw error
            }
        }
        await identityStore.record(path: path, entry: entry)
        let item = FileProviderItem(path: path, entry: entry, capabilities: session.capabilities)
        let supported: NSFileProviderItemFields = [.contents, .filename, .parentItemIdentifier]
        return (item, fields.subtracting(supported))
    }

    public func modifyItem(
        identifier: NSFileProviderItemIdentifier,
        parentIdentifier: NSFileProviderItemIdentifier,
        filename: String,
        baseVersion version: NSFileProviderItemVersion,
        changedFields: NSFileProviderItemFields,
        contents newContents: URL?,
        progress: Progress
    ) async throws -> (item: FileProviderItem, stillPendingFields: NSFileProviderItemFields) {
        try Task.checkCancellation()
        let session = try await connectionState.activeSession()
        let resolved = try await identityStore.resolve(
            identifier: identifier,
            bridge: session.bridge,
            maxPages: maxPages,
            includeTrash: session.capabilities.supportsTrash
        )
        switch ProviderMove.classify(
            isTrashed: resolved.isTrashed,
            newParent: parentIdentifier,
            changedFields: changedFields
        ) {
        case .intoTrash:
            return try await trashItem(
                resolved: resolved, baseVersion: version, changedFields: changedFields, session: session
            )
        case .outOfTrash:
            return try await putBack(
                resolved: resolved, parentIdentifier: parentIdentifier, filename: filename,
                baseVersion: version, changedFields: changedFields, session: session
            )
        case .withinTrash:
            if changedFields.contains(.contents) {
                // An edit made while the file was live, but it was trashed elsewhere first. Never
                // acknowledge it unsaved: submit it against the version it was based on, so the
                // writeback keeps it and the server's conflict (with its recovery path) reaches
                // Finder.
                guard let newContents, session.capabilities.allowsWrite(resolved.path) else {
                    throw BridgeClientError.remote("ESTALE")
                }
                do {
                    let committed = try await stageAndCommit(
                        client: session.bridge,
                        path: resolved.path,
                        baseVersionId: version.contentVersionString,
                        contents: newContents,
                        capabilities: session.capabilities,
                        progress: progress
                    )
                    let saved = BridgeEntry(
                        name: (resolved.path as NSString).lastPathComponent,
                        kind: "file",
                        size: committed.size,
                        mtimeMs: Int64(Date().timeIntervalSince1970 * 1_000),
                        versionId: committed.flush.version,
                        fileId: resolved.stableFileId
                    )
                    await identityStore.record(path: resolved.path, entry: saved)
                    let item = FileProviderItem(path: resolved.path, entry: saved, capabilities: session.capabilities)
                    return (item, changedFields.subtracting([.contents, .filename, .parentItemIdentifier]))
                } catch {
                    onConflictRefresh(.trashContainer)
                    notifyConflictIfNeeded(error, parentIdentifiers: [Self.parentIdentifier(for: resolved.path)])
                    throw error
                }
            }
            // Renames inside the Trash are not synced; the item stays as it is.
            guard let entry = resolved.entry else { throw BridgeClientError.remote("ENOENT") }
            let unchanged = FileProviderItem(
                path: resolved.path, entry: entry, capabilities: session.capabilities, trashed: true
            )
            return (unchanged, [])
        case .move, .none:
            break
        }
        let oldPath = resolved.path
        let sourceParentPath = ItemPath.parentPath(for: oldPath)
        let sourceParentIdentifier: NSFileProviderItemIdentifier = sourceParentPath == "/"
            ? .rootContainer
            : NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: sourceParentPath))
        let nameOrParentChanged = changedFields.contains(.filename) || changedFields.contains(.parentItemIdentifier)
        let proposedPath: String
        if nameOrParentChanged {
            let newParentPath = try await identityStore.resolveDirectoryPath(for: parentIdentifier)
            proposedPath = try Self.childPath(parentPath: newParentPath, name: filename)
            if session.capabilities.isMultiDrive {
                if newParentPath == "/" { throw BridgeClientError.remote("EROFS") }
                if MultiDrive.split(newParentPath)?.driveId != MultiDrive.split(oldPath)?.driveId {
                    throw BridgeClientError.remote("EXDEV")
                }
            }
        } else {
            proposedPath = oldPath
        }
        let locationChanged = proposedPath != oldPath

        let current: BridgeEntry
        if let resolvedEntry = resolved.entry {
            current = resolvedEntry
        } else {
            current = try await session.bridge.stat(path: oldPath)
        }

        let contentChanged = changedFields.contains(.contents)
        guard !contentChanged || (newContents != nil && !current.isDirectory) else {
            throw BridgeClientError.invalidRead
        }

        var entry = current
        if contentChanged {
            guard current.readOnly != true,
                  session.capabilities.allowsWrite(oldPath)
            else { throw BridgeClientError.notPermitted }
            do {
                let committed = try await stageAndCommit(
                    client: session.bridge,
                    path: oldPath,
                    baseVersionId: version.contentVersionString,
                    contents: newContents,
                    capabilities: session.capabilities,
                    progress: progress
                )
                entry = BridgeEntry(
                    name: current.name,
                    kind: current.kind,
                    size: committed.size,
                    mtimeMs: Int64(Date().timeIntervalSince1970 * 1_000),
                    versionId: committed.flush.version,
                    readOnly: current.readOnly,
                    fileId: current.stableFileId ?? resolved.stableFileId
                )
            } catch {
                notifyConflictIfNeeded(error, parentIdentifiers: [sourceParentIdentifier, parentIdentifier])
                throw error
            }
        }

        let pendingLocation: NSFileProviderItemFields = [.filename, .parentItemIdentifier]
        if contentChanged && locationChanged {
            await identityStore.record(path: oldPath, entry: entry)
            let updated = FileProviderItem(path: oldPath, entry: entry, capabilities: session.capabilities)
            return (updated, changedFields.intersection(pendingLocation))
        }

        let resultPath: String
        if locationChanged {
            let destination = proposedPath
            // Enforce stable file UUID identity before allowing rename/reparent.
            // A 0.3.1 (path-identity) domain renames by path, as 0.3.1 did.
            let stableId = resolved.stableFileId ?? current.stableFileId
            guard stableId != nil || identityStore.pathIdentity,
                  !current.isDirectory,
                  session.capabilities.allowsRename(from: oldPath, to: destination)
            else {
                throw BridgeClientError.notPermitted
            }
            guard let sourceVersion = version.contentVersionString else {
                throw BridgeClientError.invalidRead
            }
            do {
                let renamed = try await session.bridge.rename(
                    path: oldPath,
                    destinationPath: destination,
                    ifSourceVersionId: sourceVersion
                )
                let finalFileId = UUID(uuidString: renamed.id)?.uuidString.lowercased() ?? stableId ?? renamed.id
                resultPath = renamed.path
                entry = BridgeEntry(
                    name: filename,
                    kind: current.kind,
                    size: entry.size,
                    mtimeMs: entry.mtimeMs,
                    versionId: renamed.versionId,
                    readOnly: current.readOnly,
                    fileId: finalFileId
                )
                await identityStore.recordRename(fileId: finalFileId, from: oldPath, to: resultPath)
            } catch {
                notifyConflictIfNeeded(error, parentIdentifiers: [sourceParentIdentifier, parentIdentifier])
                throw error
            }
        } else {
            resultPath = oldPath
            await identityStore.record(path: resultPath, entry: entry)
        }

        let updated = FileProviderItem(path: resultPath, entry: entry, capabilities: session.capabilities)
        let supported: NSFileProviderItemFields = [.contents, .filename, .parentItemIdentifier]
        return (updated, changedFields.subtracting(supported))
    }

    public func deleteItem(
        identifier: NSFileProviderItemIdentifier,
        baseVersion version: NSFileProviderItemVersion,
        recursive: Bool
    ) async throws {
        try Task.checkCancellation()
        let session = try await connectionState.activeSession()
        let resolved = try await identityStore.resolve(
            identifier: identifier,
            bridge: session.bridge,
            maxPages: maxPages,
            includeTrash: session.capabilities.supportsTrash
        )
        let path = resolved.path
        if resolved.isTrashed || version.isTrashedItemVersion {
            // Emptying the Trash or "Delete Immediately" never hard-deletes an Agent Drive file:
            // macOS keeps the item. A deletion based on a Trash item is rejected even when the
            // file was put back elsewhere in the meantime, so it is never trashed again.
            let entry: BridgeEntry
            if let resolvedEntry = resolved.entry {
                entry = resolvedEntry
            } else {
                entry = try await session.bridge.stat(path: path)
            }
            throw TrashedItemDeletionRejected(item: FileProviderItem(
                path: path, entry: entry, capabilities: session.capabilities, trashed: resolved.isTrashed
            ))
        }
        guard session.capabilities.allowsDelete(path) else {
            throw BridgeClientError.notPermitted
        }
        let current: BridgeEntry
        if let resolvedEntry = resolved.entry {
            current = resolvedEntry
        } else {
            current = try await session.bridge.stat(path: path)
        }
        if current.isDirectory {
            if !recursive {
                try Task.checkCancellation()
                let children = try await session.bridge.list(path: path)
                if !children.entries.isEmpty || children.nextCursor != nil {
                    throw BridgeClientError.remote("ENOTEMPTY")
                }
                try Task.checkCancellation()
                try await session.bridge.rmdir(path: path)
            } else {
                try await removeRecursively(path: path, client: session.bridge, maxPages: maxPages)
            }
        } else {
            guard let baseVersion = version.contentVersionString else {
                throw BridgeClientError.invalidRead
            }
            try Task.checkCancellation()
            try await session.bridge.unlink(path: path, ifVersionId: baseVersion)
        }
        await identityStore.recordDelete(path: path)
    }

    /// Move to Trash: the same guarded soft delete as `unlink`; the file stays restorable.
    private func trashItem(
        resolved: ResolvedProviderItem,
        baseVersion version: NSFileProviderItemVersion,
        changedFields: NSFileProviderItemFields,
        session: ActiveProviderSession
    ) async throws -> (item: FileProviderItem, stillPendingFields: NSFileProviderItemFields) {
        let path = resolved.path
        let current: BridgeEntry
        if let resolvedEntry = resolved.entry {
            current = resolvedEntry
        } else {
            current = try await session.bridge.stat(path: path)
        }
        // Folders have no server-side trash, and an edit made in the same change would be lost.
        guard !current.isDirectory, !changedFields.contains(.contents),
              let fileId = resolved.stableFileId ?? current.stableFileId,
              session.capabilities.allowsTrashing(path)
        else { throw BridgeClientError.notPermitted }
        guard let baseVersion = version.contentVersionString, UUID(uuidString: baseVersion) != nil else {
            throw BridgeClientError.invalidRead
        }
        try Task.checkCancellation()
        try await session.bridge.unlink(path: path, ifVersionId: baseVersion)
        let trashed = BridgeEntry(
            name: current.name,
            kind: "file",
            size: current.size,
            mtimeMs: Int64(Date().timeIntervalSince1970 * 1_000),
            versionId: baseVersion,
            fileId: fileId
        )
        await identityStore.recordDelete(path: path)
        await identityStore.recordTrashed(path: path, entry: trashed)
        let item = FileProviderItem(path: path, entry: trashed, capabilities: session.capabilities, trashed: true)
        return (item, changedFields.subtracting([.filename, .parentItemIdentifier]))
    }

    /// Put Back: restore the trashed file at the path it was deleted from, pinned to its version,
    /// then rename it if Finder put it somewhere else.
    private func putBack(
        resolved: ResolvedProviderItem,
        parentIdentifier: NSFileProviderItemIdentifier,
        filename: String,
        baseVersion version: NSFileProviderItemVersion,
        changedFields: NSFileProviderItemFields,
        session: ActiveProviderSession
    ) async throws -> (item: FileProviderItem, stillPendingFields: NSFileProviderItemFields) {
        let trashedPath = resolved.path
        guard let trashed = resolved.entry, let fileId = resolved.stableFileId ?? trashed.stableFileId,
              let versionId = trashed.versionId,
              session.capabilities.allowsRestoring(trashedPath)
        else { throw BridgeClientError.notPermitted }
        // Only put back what Finder showed in the Trash: a move based on a live item (the file was
        // trashed elsewhere meanwhile) or on an earlier deletion at another version is a conflict.
        guard version.isTrashedItemVersion, version.contentVersionString == versionId else {
            onConflictRefresh(.trashContainer)
            throw BridgeClientError.remote("ESTALE")
        }
        let destination = try Self.childPath(
            parentPath: try await identityStore.resolveDirectoryPath(for: parentIdentifier),
            name: filename
        )
        // Check the follow-up rename before restoring, so a refused move changes nothing.
        guard destination == trashedPath ||
            session.capabilities.allowsRename(from: trashedPath, to: destination)
        else { throw BridgeClientError.notPermitted }
        try Task.checkCancellation()
        let restored: RestoreResult
        do {
            restored = try await session.bridge.restore(path: trashedPath, versionId: versionId)
        } catch {
            // ESTALE: no longer in the Trash at this version (put back or edited elsewhere).
            onConflictRefresh(.trashContainer)
            throw error
        }
        await identityStore.forgetTrashed(fileId: fileId)
        var path = restored.path
        var entry = BridgeEntry(
            name: (restored.path as NSString).lastPathComponent,
            kind: "file",
            size: trashed.size,
            mtimeMs: trashed.mtimeMs,
            versionId: restored.versionId,
            fileId: fileId
        )
        await identityStore.record(path: path, entry: entry)
        if destination != restored.path {
            do {
                let renamed = try await session.bridge.rename(
                    path: restored.path,
                    destinationPath: destination,
                    ifSourceVersionId: restored.versionId
                )
                path = renamed.path
                entry = BridgeEntry(
                    name: (renamed.path as NSString).lastPathComponent,
                    kind: "file",
                    size: trashed.size,
                    mtimeMs: trashed.mtimeMs,
                    versionId: renamed.versionId,
                    fileId: fileId
                )
                await identityStore.recordRename(fileId: fileId, from: restored.path, to: path)
            } catch {
                if error is CancellationError { throw error }
                // The reply may have been lost after the rename committed: check by stable id.
                if let moved = try? await session.bridge.stat(path: destination),
                   !moved.isDirectory, moved.stableFileId == fileId {
                    await identityStore.recordRename(fileId: fileId, from: restored.path, to: destination)
                    let item = FileProviderItem(path: destination, entry: moved, capabilities: session.capabilities)
                    return (item, changedFields.subtracting([.filename, .parentItemIdentifier]))
                }
                // The file is back at its original path but the move failed (for example the
                // destination is taken). Report the failure; refreshing both folders shows Finder
                // where the file is now.
                onConflictRefresh(parentIdentifier)
                onConflictRefresh(Self.parentIdentifier(for: restored.path))
                throw error
            }
        }
        let item = FileProviderItem(path: path, entry: entry, capabilities: session.capabilities)
        return (item, changedFields.subtracting([.filename, .parentItemIdentifier]))
    }

    private static func parentIdentifier(for path: String) -> NSFileProviderItemIdentifier {
        let parent = ItemPath.parentPath(for: path)
        return parent == "/" ? .rootContainer : NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: parent))
    }

    public func removeRecursively(
        path: String,
        client: DriveBridge,
        maxPages: Int = ProviderEnumerationState.defaultMaxPages,
        maxDepth: Int = 256
    ) async throws {
        try await removeRecursivelyImpl(
            path: path,
            client: client,
            maxPages: max(1, maxPages),
            depth: 0,
            maxDepth: maxDepth
        )
    }

    private func removeRecursivelyImpl(
        path: String,
        client: DriveBridge,
        maxPages: Int,
        depth: Int,
        maxDepth: Int
    ) async throws {
        guard depth <= maxDepth else { throw BridgeClientError.malformedResponse }
        var cursor: String?
        var seenCursors: Set<String> = []
        var pageCount = 0

        repeat {
            try Task.checkCancellation()
            pageCount += 1
            guard pageCount <= maxPages else {
                throw BridgeClientError.malformedResponse
            }
            let page = try await client.list(path: path, cursor: cursor)
            for entry in page.entries {
                try Task.checkCancellation()
                let childPath = ItemPath.childPath(parent: path, entry: entry)
                if entry.isDirectory {
                    try await removeRecursivelyImpl(
                        path: childPath,
                        client: client,
                        maxPages: maxPages,
                        depth: depth + 1,
                        maxDepth: maxDepth
                    )
                } else {
                    guard let versionId = entry.versionId else {
                        throw BridgeClientError.malformedResponse
                    }
                    try Task.checkCancellation()
                    try await client.unlink(path: childPath, ifVersionId: versionId)
                    await identityStore.recordDelete(path: childPath)
                }
            }
            if let nextCursor = page.nextCursor {
                guard nextCursor != cursor, seenCursors.insert(nextCursor).inserted else {
                    throw BridgeClientError.malformedResponse
                }
                cursor = nextCursor
            } else {
                cursor = nil
            }
        } while cursor != nil

        try Task.checkCancellation()
        try await client.rmdir(path: path)
        await identityStore.recordDelete(path: path)
    }

    public func stageAndCommit(
        client: DriveBridge,
        path: String,
        baseVersionId: String?,
        contents: URL?,
        capabilities: MountCapabilities,
        progress: Progress
    ) async throws -> (flush: FlushResult, size: Int64) {
        guard capabilities.supportsIncompleteWrite else {
            throw BridgeClientError.unavailable
        }
        try Task.checkCancellation()
        let handle = try await client.openWrite(
            path: path,
            baseVersionId: baseVersionId,
            truncateOnOpen: true,
            incomplete: true
        )
        var flushStarted = false
        do {
            var source: Int32 = -1
            var size: Int64 = 0
            if let contents {
                guard contents.isFileURL else { throw BridgeClientError.invalidPath }
                source = open(contents.path, O_RDONLY | O_NOFOLLOW)
                guard source >= 0 else { throw BridgeClientError.unavailable }
                var info = stat()
                guard fstat(source, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
                      info.st_size >= 0 else {
                    _ = Darwin.close(source)
                    source = -1
                    throw BridgeClientError.invalidPath
                }
                size = Int64(info.st_size)
            }
            defer { if source >= 0 { _ = Darwin.close(source) } }
            guard capabilities.maxWriteBytes > 0 else { throw BridgeClientError.notPermitted }
            let chunkLimit = min(capabilities.maxWriteBytes, 1_048_576)
            try Task.checkCancellation()
            try await client.truncate(handleId: handle.handleId, size: size)
            progress.totalUnitCount = size
            var offset: Int64 = 0
            while offset < size {
                try Task.checkCancellation()
                let count = Int(min(Int64(chunkLimit), size - offset))
                var bytes = Data(count: count)
                let bytesRead = bytes.withUnsafeMutableBytes { storage -> Int in
                    guard let base = storage.baseAddress else { return 0 }
                    return Int(Darwin.pread(source, base, count, off_t(offset)))
                }
                if bytesRead < 0 && errno == EINTR { continue }
                guard bytesRead == count else { throw BridgeClientError.unavailable }
                _ = try await client.write(handleId: handle.handleId, offset: offset, data: bytes)
                offset += Int64(bytesRead)
                progress.completedUnitCount = offset
            }
            try Task.checkCancellation()
            flushStarted = true
            let result = try await client.finalizeWrite(handleId: handle.handleId)
            return (result, size)
        } catch {
            let bridgeError = error as? BridgeClientError
            let closeUnsubmittedStage = !flushStarted || (bridgeError?.confirmsNotSubmitted ?? false)
            var closeRecoveryPath: String?
            if closeUnsubmittedStage {
                // Close in a detached task so a cancelled parent task still cleans up the
                // unsubmitted stage and preserves any recoveryPath returned by closeWrite.
                closeRecoveryPath = await Task.detached(priority: .utility) {
                    try? await client.closeWrite(handleId: handle.handleId).recoveryPath
                }.value
            }

            if case BridgeClientError.remoteFailure(let failure) = error {
                throw BridgeClientError.remoteFailure(RPCFailure(
                    errno: failure.errno,
                    recoveryPath: failure.recoveryPath ?? closeRecoveryPath ?? handle.recoveryPath,
                    currentVersionId: failure.currentVersionId,
                    mutationOutcome: failure.mutationOutcome,
                    operationId: failure.operationId
                ))
            }

            let errno: String
            let mutationOutcome: String?
            if error is CancellationError {
                errno = "ECANCELED"
                mutationOutcome = flushStarted ? "unknown" : "notSubmitted"
            } else if let bridgeError = error as? BridgeClientError {
                switch bridgeError {
                case .remoteFailure:
                    errno = "EIO"
                    mutationOutcome = nil
                case .remote(let value):
                    errno = value
                    mutationOutcome = nil
                default:
                    errno = "EIO"
                    mutationOutcome = nil
                }
            } else {
                errno = "EIO"
                mutationOutcome = nil
            }
            throw BridgeClientError.remoteFailure(RPCFailure(
                errno: errno,
                recoveryPath: closeRecoveryPath ?? handle.recoveryPath,
                currentVersionId: nil,
                mutationOutcome: mutationOutcome
            ))
        }
    }

    private func notifyConflictIfNeeded(
        _ error: Error,
        parentIdentifiers: [NSFileProviderItemIdentifier]
    ) {
        let isConflict: Bool
        if case BridgeClientError.remoteFailure(let failure) = error, failure.errno == "ESTALE" {
            isConflict = true
        } else if case BridgeClientError.remote("ESTALE") = error {
            isConflict = true
        } else {
            isConflict = false
        }
        guard isConflict else { return }
        var seen: Set<NSFileProviderItemIdentifier> = []
        for parent in parentIdentifiers where seen.insert(parent).inserted {
            onConflictRefresh(parent)
        }
    }

    public static func childPath(parentPath: String, name: String) throws -> String {
        guard !name.isEmpty, name != ".", name != "..", name.utf8.count <= 255,
              !name.contains("/"), !name.contains("\\"), !name.contains("\0")
        else { throw BridgeClientError.invalidPath }
        let path = parentPath == "/" ? "/\(name)" : "\(parentPath)/\(name)"
        guard ItemPath.isCanonical(path) else { throw BridgeClientError.invalidPath }
        return path
    }
}

public extension NSFileProviderItemVersion {
    var contentVersionString: String? {
        guard let value = String(data: contentVersion, encoding: .utf8), !value.isEmpty,
              value.utf8.count <= 512 else { return nil }
        return value
    }
}
