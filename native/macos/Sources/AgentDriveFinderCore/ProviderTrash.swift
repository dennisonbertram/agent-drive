import FileProvider
import Foundation

/// How a `modifyItem` change moves an item relative to Finder's Trash.
public enum ProviderMove: Equatable, Sendable {
    /// No rename or reparent (content or metadata edits only).
    case none
    /// An ordinary rename or move between folders.
    case move
    /// Move to Trash: soft-delete the file.
    case intoTrash
    /// Put Back (or a drag out of the Trash): restore the file, renaming it if it lands elsewhere.
    case outOfTrash
    /// Any other change to a trashed item; nothing is synced.
    case withinTrash

    public static func classify(
        isTrashed: Bool,
        newParent: NSFileProviderItemIdentifier,
        changedFields: NSFileProviderItemFields
    ) -> ProviderMove {
        if isTrashed {
            return changedFields.contains(.parentItemIdentifier) && newParent != .trashContainer
                ? .outOfTrash : .withinTrash
        }
        if newParent == .trashContainer { return .intoTrash }
        return changedFields.contains(.filename) || changedFields.contains(.parentItemIdentifier)
            ? .move : .none
    }
}

/// Thrown when macOS asks to delete an item that is already in the Trash. Agent Drive never
/// hard-deletes, so the deletion is rejected and macOS keeps the item in the Trash.
public struct TrashedItemDeletionRejected: Error, @unchecked Sendable {
    public let item: FileProviderItem
}

public extension NSFileProviderItemVersion {
    /// The version of an item Finder saw in the Trash: `FileProviderItem` prefixes trashed
    /// items' metadata versions with `trash:`.
    var isTrashedItemVersion: Bool {
        metadataVersion.starts(with: Data("trash:".utf8))
    }
}
