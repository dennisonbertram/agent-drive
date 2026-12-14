import FileProvider
import Foundation
import UniformTypeIdentifiers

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
        let metadataVersion = entry.readOnly.map {
            "\(entry.name):\(entry.size):\(entry.mtimeMs):\($0)"
        } ?? "\(entry.name):\(entry.size):\(entry.mtimeMs)"
        itemVersion = NSFileProviderItemVersion(
            contentVersion: Data((entry.versionId ?? "folder:\(path)").utf8),
            metadataVersion: Data((trashed ? "trash:" + metadataVersion : metadataVersion).utf8)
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
