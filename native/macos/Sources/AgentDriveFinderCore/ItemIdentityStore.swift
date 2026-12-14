import Darwin
import FileProvider
import Foundation

public struct ResolvedProviderItem: Sendable, Equatable {
    public let path: String
    public let entry: BridgeEntry?
    public let stableFileId: String?
    /// The file is soft-deleted and shown in Finder's Trash; `path` is where it was deleted from.
    public let isTrashed: Bool

    public init(path: String, entry: BridgeEntry?, stableFileId: String?, isTrashed: Bool = false) {
        self.path = path
        self.entry = entry
        self.stableFileId = stableFileId
        self.isTrashed = isTrashed
    }
}

/// Maintains the mapping between stable server file UUIDs (`f:<uuid>`) and their current
/// canonical paths, with optional atomic persistence so lookups survive extension restarts.
public actor ItemIdentityStore {
    private let storageURL: URL?
    /// A 0.3.1 per-drive domain: every item is identified by `p:<path>`.
    public nonisolated let pathIdentity: Bool
    private let onLegacyIdentifierEncountered: @Sendable () -> Void
    private var pathByFileId: [String: String] = [:]
    private var fileIdByPath: [String: String] = [:]
    /// Soft-deleted files shown in Finder's Trash, by stable file id. Kept in memory only: the
    /// Trash enumeration refills it, and a cold lookup reads the bridge's trash listing.
    private var trashedByFileId: [String: (path: String, entry: BridgeEntry)] = [:]

    public init(
        storageURL: URL? = nil,
        pathIdentity: Bool = false,
        onLegacyIdentifierEncountered: @escaping @Sendable () -> Void = {}
    ) {
        self.storageURL = storageURL
        self.pathIdentity = pathIdentity
        self.onLegacyIdentifierEncountered = onLegacyIdentifierEncountered
        if let storageURL, let loaded = Self.loadPersisted(from: storageURL) {
            self.pathByFileId = loaded
            var reverse: [String: String] = [:]
            for (fileId, path) in loaded {
                reverse[path] = fileId
            }
            self.fileIdByPath = reverse
        }
    }

    public func cachedPath(forFileId fileId: String) -> String? {
        pathByFileId[fileId.lowercased()]
    }

    public func cachedFileId(forPath path: String) -> String? {
        fileIdByPath[path]
    }

    public func trashedPath(forFileId fileId: String) -> String? {
        trashedByFileId[fileId.lowercased()]?.path
    }

    public func recordTrashed(path: String, entry: BridgeEntry) {
        guard !entry.isDirectory, let fileId = entry.stableFileId, ItemPath.isCanonical(path), path != "/" else {
            return
        }
        trashedByFileId[fileId] = (path, entry)
    }

    public func recordTrashedBatch(_ items: [(path: String, entry: BridgeEntry)]) {
        for (path, entry) in items { recordTrashed(path: path, entry: entry) }
    }

    /// Replaces the whole Trash snapshot after a complete Trash enumeration.
    public func replaceTrashed(_ items: [(path: String, entry: BridgeEntry)]) {
        trashedByFileId.removeAll()
        recordTrashedBatch(items)
    }

    public func forgetTrashed(fileId: String) {
        trashedByFileId.removeValue(forKey: fileId.lowercased())
    }

    public func record(path: String, entry: BridgeEntry) {
        guard !entry.isDirectory, let fileId = entry.stableFileId, ItemPath.isCanonical(path), path != "/" else {
            return
        }
        // Seen live: it is no longer in the Trash.
        trashedByFileId.removeValue(forKey: fileId)
        if pathByFileId[fileId] == path && fileIdByPath[path] == fileId {
            return
        }
        if let previousPath = pathByFileId[fileId], previousPath != path {
            if fileIdByPath[previousPath] == fileId {
                fileIdByPath.removeValue(forKey: previousPath)
            }
        }
        if let previousFileId = fileIdByPath[path], previousFileId != fileId {
            pathByFileId.removeValue(forKey: previousFileId)
        }
        pathByFileId[fileId] = path
        fileIdByPath[path] = fileId
        persistIfConfigured()
    }

    public func recordBatch(_ items: [(path: String, entry: BridgeEntry)]) {
        var changed = false
        for (path, entry) in items {
            guard !entry.isDirectory, let fileId = entry.stableFileId, ItemPath.isCanonical(path), path != "/" else {
                continue
            }
            trashedByFileId.removeValue(forKey: fileId)
            if pathByFileId[fileId] == path && fileIdByPath[path] == fileId {
                continue
            }
            if let previousPath = pathByFileId[fileId], previousPath != path {
                if fileIdByPath[previousPath] == fileId {
                    fileIdByPath.removeValue(forKey: previousPath)
                }
            }
            if let previousFileId = fileIdByPath[path], previousFileId != fileId {
                pathByFileId.removeValue(forKey: previousFileId)
            }
            pathByFileId[fileId] = path
            fileIdByPath[path] = fileId
            changed = true
        }
        if changed {
            persistIfConfigured()
        }
    }

    public func recordRename(fileId: String, from oldPath: String, to newPath: String) {
        guard let normalized = UUID(uuidString: fileId)?.uuidString.lowercased(),
              ItemPath.isCanonical(newPath), newPath != "/"
        else { return }
        trashedByFileId.removeValue(forKey: normalized)
        if fileIdByPath[oldPath] == normalized {
            fileIdByPath.removeValue(forKey: oldPath)
        }
        if let previousPath = pathByFileId[normalized], previousPath != newPath {
            if fileIdByPath[previousPath] == normalized {
                fileIdByPath.removeValue(forKey: previousPath)
            }
        }
        if let displacedId = fileIdByPath[newPath], displacedId != normalized {
            pathByFileId.removeValue(forKey: displacedId)
        }
        pathByFileId[normalized] = newPath
        fileIdByPath[newPath] = normalized
        persistIfConfigured()
    }

    public func recordDelete(path: String) {
        guard ItemPath.isCanonical(path) else { return }
        let prefix = path == "/" ? "/" : path + "/"
        var changed = false
        for existingPath in Array(fileIdByPath.keys) {
            if existingPath == path || existingPath.hasPrefix(prefix) {
                if let fileId = fileIdByPath.removeValue(forKey: existingPath) {
                    if pathByFileId[fileId] == existingPath {
                        pathByFileId.removeValue(forKey: fileId)
                    }
                }
                changed = true
            }
        }
        if changed {
            persistIfConfigured()
        }
    }

    /// Resolves a File Provider item identifier to its current canonical path without decoding
    /// stable file UUIDs as paths. For cached legacy `p:` identifiers that now have stable
    /// identities, triggers domain re-enumeration and throws `ENOENT` so macOS reconciles cleanly.
    /// With `includeTrash` (the bridge allows Finder's Trash), a file that is not live resolves to
    /// its trashed entry.
    public func resolve(
        identifier: NSFileProviderItemIdentifier,
        bridge: DriveBridge,
        maxPages: Int = 4_096,
        includeTrash: Bool = false
    ) async throws -> ResolvedProviderItem {
        try Task.checkCancellation()
        if identifier == .rootContainer {
            return ResolvedProviderItem(path: "/", entry: nil, stableFileId: nil)
        }
        let raw = identifier.rawValue
        if pathIdentity {
            // 0.3.1 identifiers resolve by path. Anything else (an id from a newer build that
            // once served this domain) is one clean "no such item"; macOS drops it and the
            // enumeration supplies the item under its path identifier.
            guard ItemPath.isLegacyPathIdentifier(raw), let path = try? ItemPath(identifier: raw).path else {
                throw BridgeClientError.remote("ENOENT")
            }
            let entry = try await bridge.stat(path: path)
            return ResolvedProviderItem(path: path, entry: entry, stableFileId: nil)
        }
        if let dirPath = ItemPath.directoryPath(from: raw) {
            return ResolvedProviderItem(path: dirPath, entry: nil, stableFileId: nil)
        }
        if let fileId = ItemPath.stableFileId(from: raw) {
            // A drive-scoped identifier accepts a cached path only inside its own drive folder.
            let scope = ItemPath.fileDriveScope(from: raw)
            if let cachedPath = pathByFileId[fileId],
               scope == nil || MultiDrive.split(cachedPath)?.driveId == scope {
                do {
                    let entry = try await bridge.stat(path: cachedPath)
                    if !entry.isDirectory, entry.stableFileId == fileId {
                        return ResolvedProviderItem(path: cachedPath, entry: entry, stableFileId: fileId)
                    }
                } catch {
                    if error is CancellationError { throw error }
                    if let bridgeError = error as? BridgeClientError,
                       bridgeError == .unavailable || bridgeError == .rejected {
                        throw bridgeError
                    }
                    // Miss or stale path: fall through to bounded drive scan.
                }
            }
            // A drive-scoped identifier looks only at its own drive (live and trashed).
            let inScope: (String) -> Bool = { path in scope == nil || MultiDrive.split(path)?.driveId == scope }
            if includeTrash, let trashed = trashedByFileId[fileId], inScope(trashed.path) {
                return ResolvedProviderItem(
                    path: trashed.path, entry: trashed.entry, stableFileId: fileId, isTrashed: true
                )
            }
            // The Trash listing is short next to a whole-drive scan, so check it first. Its
            // errors propagate (a failed read is retryable, never "does not exist").
            if includeTrash,
               let trashed = try await scanTrashForFileId(fileId, bridge: bridge, maxPages: maxPages),
               inScope(trashed.path) {
                return ResolvedProviderItem(
                    path: trashed.path, entry: trashed.entry, stableFileId: fileId, isTrashed: true
                )
            }
            let scanRoot = scope.map { "/\($0)" } ?? "/"
            if let discovered = try await scanForFileId(fileId, from: scanRoot, bridge: bridge, maxPages: maxPages) {
                record(path: discovered.path, entry: discovered.entry)
                return ResolvedProviderItem(
                    path: discovered.path,
                    entry: discovered.entry,
                    stableFileId: fileId
                )
            }
            if let stalePath = pathByFileId.removeValue(forKey: fileId) {
                if fileIdByPath[stalePath] == fileId {
                    fileIdByPath.removeValue(forKey: stalePath)
                }
                persistIfConfigured()
            }
            throw BridgeClientError.remote("ENOENT")
        }
        if ItemPath.isLegacyPathIdentifier(raw) {
            let legacyPath = try ItemPath(identifier: raw).path
            if legacyPath == "/" {
                onLegacyIdentifierEncountered()
                throw BridgeClientError.remote("ENOENT")
            }
            let entry = try await bridge.stat(path: legacyPath)
            if entry.isDirectory || entry.stableFileId != nil {
                if let fileId = entry.stableFileId {
                    record(path: legacyPath, entry: entry)
                    _ = fileId
                }
                onLegacyIdentifierEncountered()
                throw BridgeClientError.remote("ENOENT")
            }
            // Compatibility window: older bridge without stable fileId.
            return ResolvedProviderItem(path: legacyPath, entry: entry, stableFileId: nil)
        }
        throw BridgeClientError.invalidPath
    }

    /// Resolves a parent container identifier (`.rootContainer`, `d:...`, or legacy `p:...`)
    /// to its canonical directory path.
    public func resolveDirectoryPath(
        for identifier: NSFileProviderItemIdentifier
    ) throws -> String {
        if identifier == .rootContainer { return "/" }
        if pathIdentity {
            guard ItemPath.isLegacyPathIdentifier(identifier.rawValue),
                  let path = try? ItemPath(identifier: identifier.rawValue).path
            else { throw BridgeClientError.remote("ENOENT") }
            return path
        }
        if let dirPath = ItemPath.directoryPath(from: identifier.rawValue) {
            return dirPath
        }
        if ItemPath.isLegacyPathIdentifier(identifier.rawValue) {
            onLegacyIdentifierEncountered()
            throw BridgeClientError.remote("ENOENT")
        }
        throw BridgeClientError.invalidPath
    }

    private func scanForFileId(
        _ targetFileId: String,
        from root: String,
        bridge: DriveBridge,
        maxPages: Int
    ) async throws -> (path: String, entry: BridgeEntry)? {
        var queue: [String] = [root]
        var visitedDirectories: Set<String> = [root]
        var pagesVisited = 0
        var discoveredBatch: [(path: String, entry: BridgeEntry)] = []

        while !queue.isEmpty {
            try Task.checkCancellation()
            let directory = queue.removeFirst()
            var cursor: String?
            var seenCursors: Set<String> = []

            repeat {
                try Task.checkCancellation()
                pagesVisited += 1
                guard pagesVisited <= maxPages else {
                    throw BridgeClientError.malformedResponse
                }
                let page = try await bridge.list(path: directory, cursor: cursor)
                for entry in page.entries {
                    let childPath = ItemPath.childPath(parent: directory, entry: entry)
                    if entry.isDirectory {
                        if visitedDirectories.insert(childPath).inserted {
                            queue.append(childPath)
                        }
                    } else if let entryFileId = entry.stableFileId {
                        discoveredBatch.append((childPath, entry))
                        if entryFileId == targetFileId {
                            recordBatch(discoveredBatch)
                            return (childPath, entry)
                        }
                    }
                }
                if let nextCursor = page.nextCursor {
                    guard seenCursors.insert(nextCursor).inserted else {
                        throw BridgeClientError.malformedResponse
                    }
                    cursor = nextCursor
                } else {
                    cursor = nil
                }
            } while cursor != nil
        }

        if !discoveredBatch.isEmpty {
            recordBatch(discoveredBatch)
        }
        return nil
    }

    /// Cold lookup of a trashed file (e.g. after an extension restart). Only called when the
    /// session allows the Trash; every error propagates.
    private func scanTrashForFileId(
        _ targetFileId: String,
        bridge: DriveBridge,
        maxPages: Int
    ) async throws -> (path: String, entry: BridgeEntry)? {
        var cursor: String?
        var seenCursors: Set<String> = []
        var pages = 0
        repeat {
            try Task.checkCancellation()
            pages += 1
            guard pages <= maxPages else { throw BridgeClientError.malformedResponse }
            let page = try await bridge.listTrash(cursor: cursor)
            for item in page.items {
                recordTrashed(path: item.path, entry: item.entry)
                if item.entry.stableFileId == targetFileId { return (item.path, item.entry) }
            }
            if let next = page.nextCursor {
                guard seenCursors.insert(next).inserted else { throw BridgeClientError.malformedResponse }
                cursor = next
            } else {
                cursor = nil
            }
        } while cursor != nil
        return nil
    }

    private func persistIfConfigured() {
        guard let storageURL else { return }
        let directory = storageURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        guard let bytes = try? JSONEncoder().encode(pathByFileId) else { return }
        let temporary = directory.appendingPathComponent(".\(storageURL.lastPathComponent).\(UUID().uuidString).tmp")
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return }
        let managed = ManagedFileDescriptor(descriptor: fd)
        do {
            try FileDescriptorIO.writeAll(bytes, to: fd)
            try managed.syncAndClose()
            if rename(temporary.path, storageURL.path) != 0 {
                _ = unlink(temporary.path)
            }
        } catch {
            managed.closeIfOpen()
            _ = unlink(temporary.path)
        }
    }

    private static func loadPersisted(from url: URL) -> [String: String]? {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { return nil }
        defer { _ = Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              info.st_size >= 0, info.st_size <= 4 * 1_048_576
        else { return nil }
        var data = Data(count: Int(info.st_size))
        let readCount = data.withUnsafeMutableBytes { raw -> Int in
            guard let base = raw.baseAddress else { return 0 }
            return Darwin.read(fd, base, raw.count)
        }
        guard readCount == data.count,
              let decoded = try? JSONDecoder().decode([String: String].self, from: data)
        else { return nil }
        var validated: [String: String] = [:]
        for (rawId, path) in decoded {
            guard let uuid = UUID(uuidString: rawId), ItemPath.isCanonical(path), path != "/" else {
                continue
            }
            validated[uuid.uuidString.lowercased()] = path
        }
        return validated
    }
}
