import Darwin
import FileProvider
import Foundation

/// What the working set last reported for each offline path: the item identifier and a digest
/// of its version (content, metadata and policy).
public struct OfflineSnapshotEntry: Codable, Equatable, Sendable {
    public let identifier: String
    public let version: String

    public init(identifier: String, version: String) {
        self.identifier = identifier
        self.version = version
    }

    public init(item: FileProviderItem) {
        identifier = item.itemIdentifier.rawValue
        version = OfflinePolicy.digest(
            item.itemVersion.contentVersion.base64EncodedString(),
            item.itemVersion.metadataVersion.base64EncodedString()
        ).base64EncodedString()
    }
}

public struct OfflineSnapshot: Codable, Equatable, Sendable {
    public var revision: UInt64
    public var entries: [String: OfflineSnapshotEntry]

    public init(revision: UInt64 = 0, entries: [String: OfflineSnapshotEntry] = [:]) {
        self.revision = revision
        self.entries = entries
    }
}

/// The last working-set snapshot, persisted atomically (like `ItemIdentityStore`) so changes can
/// be diffed after the extension restarts. The sync anchor only carries `revision`.
public actor OfflineSnapshotStore {
    private let storageURL: URL?
    private var snapshot: OfflineSnapshot

    public init(storageURL: URL? = nil) {
        self.storageURL = storageURL
        snapshot = storageURL.flatMap(Self.load) ?? OfflineSnapshot()
    }

    public var current: OfflineSnapshot { snapshot }

    /// Stores what a complete working-set listing sent Finder. The revision (the anchor) stays.
    public func setEntries(_ entries: [String: OfflineSnapshotEntry]) {
        guard entries != snapshot.entries else { return }
        snapshot.entries = entries
        persist()
    }

    /// Stores `entries` under the next revision if the current one is still `revision`: anchors
    /// up to `revision` then expire. Returns whether it moved.
    @discardableResult
    public func advance(from revision: UInt64, entries: [String: OfflineSnapshotEntry]) -> Bool {
        guard snapshot.revision == revision else { return false }
        snapshot = OfflineSnapshot(revision: revision &+ 1, entries: entries)
        persist()
        return true
    }

    private func persist() {
        guard let storageURL, let bytes = try? JSONEncoder().encode(snapshot) else { return }
        let directory = storageURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(
            at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]
        )
        let temporary = directory.appendingPathComponent(".\(storageURL.lastPathComponent).\(UUID().uuidString).tmp")
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return }
        let managed = ManagedFileDescriptor(descriptor: fd)
        do {
            try FileDescriptorIO.writeAll(bytes, to: fd)
            try managed.syncAndClose()
            if rename(temporary.path, storageURL.path) != 0 { _ = unlink(temporary.path) }
        } catch {
            managed.closeIfOpen()
            _ = unlink(temporary.path)
        }
    }

    private static func load(from url: URL) -> OfflineSnapshot? {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { return nil }
        defer { _ = Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              info.st_size >= 0, info.st_size <= 1_048_576
        else { return nil }
        var data = Data(count: Int(info.st_size))
        let readCount = data.withUnsafeMutableBytes { raw -> Int in
            guard let base = raw.baseAddress else { return 0 }
            return Darwin.read(fd, base, raw.count)
        }
        guard readCount == data.count,
              let decoded = try? JSONDecoder().decode(OfflineSnapshot.self, from: data),
              decoded.entries.count <= 256,
              decoded.entries.keys.allSatisfy(ItemPath.isCanonical)
        else { return nil }
        return decoded
    }
}
