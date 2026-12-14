import CryptoKit
import FileProvider
import Foundation
import UniformTypeIdentifiers

/// Offline folders (`agent-drive offline`): the pinned item itself is downloaded eagerly and kept;
/// everything below it keeps `.inherited`, so the system applies the folder's policy to the whole
/// subtree and unpinning needs only that one item re-reported.
public enum OfflinePolicy {
    public static func contentPolicy(for path: String, offlinePaths: [String]) -> NSFileProviderContentPolicy {
        if offlinePaths.contains(path) { return .downloadEagerlyAndKeepDownloaded }
        // The system defaults: the root has nothing to inherit from and downloads lazily on macOS.
        return path == "/" ? .downloadLazily : .inherited
    }

    /// The policy for a domain path. In the multi-drive domain the CLI sends `/<driveId>/<path>`
    /// and only paths inside a drive folder can be pinned (never the shared root); a per-drive
    /// domain (a 0.3.1 `p:` domain included) keeps that drive's own, unprefixed paths.
    public static func contentPolicy(for path: String, capabilities: MountCapabilities) -> NSFileProviderContentPolicy {
        let pinned = capabilities.offlinePaths ?? []
        if capabilities.isMultiDrive {
            guard path != "/", let split = MultiDrive.split(path), MultiDrive.isDriveId(split.driveId) else {
                return contentPolicy(for: path, offlinePaths: [])
            }
        }
        return contentPolicy(for: path, offlinePaths: pinned)
    }

    /// The working-set sync anchor is a short revision token (sync anchors are limited to 500
    /// bytes); the snapshot it names is persisted by `OfflineSnapshotStore`.
    public static func anchor(revision: UInt64) -> Data {
        Data("offline:\(revision)".utf8)
    }

    public static func revision(fromAnchor anchor: Data) -> UInt64? {
        guard let text = String(data: anchor, encoding: .utf8), text.hasPrefix("offline:") else { return nil }
        return UInt64(text.dropFirst("offline:".count))
    }

    /// Fixed-size (32-byte) digest: version components are limited to 128 bytes.
    static func digest(_ parts: String...) -> Data {
        Data(SHA256.hash(data: Data(parts.joined(separator: "\u{0}").utf8)))
    }
}

public final class FileProviderItem: NSObject, NSFileProviderItem, @unchecked Sendable {
    public let itemIdentifier: NSFileProviderItemIdentifier
    public let parentItemIdentifier: NSFileProviderItemIdentifier
    public let filename: String
    public let contentType: UTType
    public let capabilities: NSFileProviderItemCapabilities
    public let documentSize: NSNumber?
    public let contentModificationDate: Date?
    public let itemVersion: NSFileProviderItemVersion
    public let canonicalPath: String
    public let stableFileId: String?
    /// A soft-deleted file shown in Finder's Trash; `canonicalPath` is where it was deleted from.
    public let isInTrash: Bool
    /// `agent-drive offline`: eager for a pinned item, the system default otherwise.
    public let contentPolicy: NSFileProviderContentPolicy

    public init(
        path: String,
        entry: BridgeEntry,
        capabilities mountCapabilities: MountCapabilities,
        trashed: Bool = false
    ) {
        self.canonicalPath = path
        self.stableFileId = entry.stableFileId
        self.isInTrash = trashed

        if path == "/" {
            itemIdentifier = .rootContainer
        } else if mountCapabilities.pathIdentity {
            itemIdentifier = NSFileProviderItemIdentifier(ItemPath.identifier(for: path))
        } else if entry.isDirectory {
            itemIdentifier = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: path))
        } else if let stableId = entry.stableFileId {
            let drive = mountCapabilities.isMultiDrive ? MultiDrive.split(path)?.driveId : nil
            itemIdentifier = NSFileProviderItemIdentifier(
                drive.map { ItemPath.fileIdentifier(for: stableId, driveId: $0) } ?? ItemPath.fileIdentifier(for: stableId)
            )
        } else {
            // Compatibility fallback when an older bridge omits fileId; rename/reparent are disabled below.
            itemIdentifier = NSFileProviderItemIdentifier(ItemPath.identifier(for: path))
        }

        let parent = ItemPath.parentPath(for: path)
        if trashed {
            parentItemIdentifier = .trashContainer
        } else {
            parentItemIdentifier = path == "/" || parent == "/"
                ? .rootContainer
                : NSFileProviderItemIdentifier(
                    mountCapabilities.pathIdentity
                        ? ItemPath.identifier(for: parent) : ItemPath.directoryIdentifier(for: parent)
                )
        }

        filename = entry.name
        contentType = entry.kind == "directory"
            ? .folder
            : UTType(filenameExtension: (entry.name as NSString).pathExtension) ?? .data
        documentSize = entry.kind == "file" ? NSNumber(value: entry.size) : nil
        contentModificationDate = Date(timeIntervalSince1970: Double(entry.mtimeMs) / 1_000)
        contentPolicy = trashed ? .inherited : OfflinePolicy.contentPolicy(for: path, capabilities: mountCapabilities)
        let metadataVersion = entry.readOnly.map {
            "\(entry.name):\(entry.size):\(entry.mtimeMs):\($0)"
        } ?? "\(entry.name):\(entry.size):\(entry.mtimeMs)"
        // Fixed-size digests: version components are limited to 128 bytes, and a long name or a
        // `/<driveId>`-prefixed folder path can exceed that. The policy is part of the metadata,
        // so a pinned or unpinned item re-reported by the working set counts as changed.
        itemVersion = NSFileProviderItemVersion(
            contentVersion: entry.versionId.map { Data($0.utf8) } ?? OfflinePolicy.digest("folder", path),
            // A Trash item keeps its literal `trash:` prefix (isTrashedItemVersion).
            metadataVersion: (trashed ? Data("trash:".utf8) : Data())
                + OfflinePolicy.digest(metadataVersion, String(contentPolicy.rawValue))
        )

        capabilities = trashed
            ? Self.trashedCapabilities(path: path, entry: entry, mountCapabilities: mountCapabilities)
            : Self.liveCapabilities(path: path, entry: entry, mountCapabilities: mountCapabilities)
    }

    /// Only Put Back (moving it out of the Trash) is offered. Nothing is ever hard-deleted, so a
    /// trashed item has no delete capability.
    private static func trashedCapabilities(
        path: String,
        entry: BridgeEntry,
        mountCapabilities: MountCapabilities
    ) -> NSFileProviderItemCapabilities {
        entry.kind == "file" && entry.stableFileId != nil && mountCapabilities.allowsRestoring(path)
            ? [.allowsReparenting] : []
    }

    private static func liveCapabilities(
        path: String,
        entry: BridgeEntry,
        mountCapabilities: MountCapabilities
    ) -> NSFileProviderItemCapabilities {
        var itemCapabilities: NSFileProviderItemCapabilities = [.allowsEvicting]
        if entry.kind == "directory" && mountCapabilities.allowsListing(path) {
            itemCapabilities.insert(.allowsContentEnumerating)
        }
        if entry.kind == "file" && mountCapabilities.allowsReading(path) {
            itemCapabilities.insert(.allowsReading)
        }
        if entry.kind == "directory" && mountCapabilities.allowsCreatingChildren(of: path) {
            itemCapabilities.insert(.allowsWriting)
        }
        if entry.kind == "file" && entry.readOnly != true && mountCapabilities.allowsWrite(path) {
            itemCapabilities.insert(.allowsWriting)
        }
        if mountCapabilities.allowsDelete(path) {
            itemCapabilities.insert(.allowsDeleting)
        }
        // Only advertise rename/reparent when backed by a stable server file UUID.
        // As in 0.3.1, a path-identity file is renamed by path; it then gets its new `p:` id.
        if entry.kind == "file",
           entry.stableFileId != nil || mountCapabilities.pathIdentity,
           entry.versionId.map({ UUID(uuidString: $0) != nil }) == true,
           mountCapabilities.allowsRenaming(path) {
            itemCapabilities.insert(.allowsRenaming)
            itemCapabilities.insert(.allowsReparenting)
        }
        // Move to Trash soft-deletes the file; only files have a server-side trash.
        if entry.kind == "file",
           entry.stableFileId != nil,
           entry.versionId.map({ UUID(uuidString: $0) != nil }) == true,
           mountCapabilities.allowsTrashing(path) {
            itemCapabilities.insert(.allowsTrashing)
        }
        // The domain root is never deleted, renamed, moved or trashed.
        if path == "/" {
            itemCapabilities.subtract([.allowsDeleting, .allowsRenaming, .allowsReparenting, .allowsTrashing])
        }
        return itemCapabilities
    }

    /// POSIX permissions macOS gives the item on disk. Without `userWritable`, a folder Agent
    /// Drive cannot write to (the multi-drive root, a read-only drive) refuses `touch` and
    /// `mkdir` up front instead of creating local placeholders that never sync.
    public var fileSystemFlags: NSFileProviderFileSystemFlags {
        var flags: NSFileProviderFileSystemFlags = [.userReadable]
        if contentType.conforms(to: .folder) { flags.insert(.userExecutable) }
        if capabilities.contains(.allowsWriting) { flags.insert(.userWritable) }
        return flags
    }

    /// The domain root has no server timestamp; it shows when this extension started.
    private static let rootDateMs = Int64(Date().timeIntervalSince1970 * 1_000)

    public static func root(displayName: String, capabilities: MountCapabilities) -> FileProviderItem {
        FileProviderItem(
            path: "/",
            entry: BridgeEntry(name: displayName, kind: "directory", size: 0, mtimeMs: rootDateMs, versionId: nil),
            capabilities: capabilities
        )
    }

    public static func root(domain: NSFileProviderDomain, capabilities: MountCapabilities) -> FileProviderItem {
        root(displayName: domain.displayName, capabilities: capabilities)
    }
}
