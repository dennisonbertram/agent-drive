import Foundation

/// The single `Agent Drive` File Provider domain that holds one folder per drive. Inside it the
/// first path component is the drive id (`/<driveId>/notes/a.md`); the CLI routes each request
/// to that drive and names the folders.
public enum MultiDrive {
    public static let domainIdentifier = "agent-drive"
    public static let displayName = "Agent Drive"
    /// The reserved `ConnectionStore` key for the multi-drive helper's connection.
    public static let connectionKey = "00000000-0000-0000-0000-000000000000"
    public static let maxDrives = 1_024
    public static let rootIsReadOnlyMessage =
        "Put files inside one of your drive folders. New drives are created in the Agent Drive console."
    public static let notPermittedMessage =
        "This Agent Drive key cannot change this item: the drive or folder is read-only for it."
    public static let crossDriveMoveMessage =
        "Files cannot be moved between drives. Copy the file to the other drive instead."

    public static func isDriveId(_ value: String) -> Bool {
        value != connectionKey && UUID(uuidString: value)?.uuidString.lowercased() == value
    }

    /// `/<driveId>/rest` -> (driveId, `/rest`); `/<driveId>` -> (driveId, `/`).
    public static func split(_ path: String) -> (driveId: String, path: String)? {
        guard path.hasPrefix("/") else { return nil }
        let rest = path.dropFirst()
        let slash = rest.firstIndex(of: "/")
        let driveId = String(slash.map { rest[..<$0] } ?? rest)
        guard isDriveId(driveId) else { return nil }
        return (driveId, slash.map { String(rest[$0...]) } ?? "/")
    }
}
