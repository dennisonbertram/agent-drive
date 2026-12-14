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
        } else if entry.isDirectory {
            itemIdentifier = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: path))
        } else if let stableId = entry.stableFileId {
            itemIdentifier = NSFileProviderItemIdentifier(ItemPath.fileIdentifier(for: stableId))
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
                : NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: parent))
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
        if entry.kind == "file",
           entry.stableFileId != nil,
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
        return itemCapabilities
    }

    public static func root(displayName: String, capabilities: MountCapabilities) -> FileProviderItem {
        FileProviderItem(
            path: "/",
            entry: BridgeEntry(name: displayName, kind: "directory", size: 0, mtimeMs: 0, versionId: nil),
            capabilities: capabilities
        )
    }

    public static func root(domain: NSFileProviderDomain, capabilities: MountCapabilities) -> FileProviderItem {
        root(displayName: domain.displayName, capabilities: capabilities)
    }
}
