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

    public init(path: String, entry: BridgeEntry, capabilities mountCapabilities: MountCapabilities) {
        self.canonicalPath = path
        self.stableFileId = entry.stableFileId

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
        parentItemIdentifier = path == "/" || parent == "/"
            ? .rootContainer
            : NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: parent))

        filename = entry.name
        contentType = entry.kind == "directory"
            ? .folder
            : UTType(filenameExtension: (entry.name as NSString).pathExtension) ?? .data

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
        capabilities = itemCapabilities
        documentSize = entry.kind == "file" ? NSNumber(value: entry.size) : nil
        contentModificationDate = Date(timeIntervalSince1970: Double(entry.mtimeMs) / 1_000)
        let metadataVersion = entry.readOnly.map {
            "\(entry.name):\(entry.size):\(entry.mtimeMs):\($0)"
        } ?? "\(entry.name):\(entry.size):\(entry.mtimeMs)"
        itemVersion = NSFileProviderItemVersion(
            contentVersion: Data((entry.versionId ?? "folder:\(path)").utf8),
            metadataVersion: Data(metadataVersion.utf8)
        )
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
