import FileProvider
import Foundation

/// A temporary File Provider domain is removable only by the session that
/// explicitly created it while it still owns the drive's connection record.
public enum ProviderDomainCleanupPolicy {
    public static func shouldRemove(
        temporaryDomain: Bool?,
        createdByCurrentSession: Bool,
        ownsSession: Bool
    ) -> Bool {
        temporaryDomain == true && createdByCurrentSession && ownsSession
    }

    /// Legacy domains are removed so macOS keeps any edits it has not synced yet.
    public static let legacyRemovalMode: NSFileProviderManager.DomainRemovalMode = .preserveDirtyUserData

    /// The drive of an older per-drive domain (`agent-drive-<uuid>`, raw or base64 encoded);
    /// nil for the multi-drive domain and anything Agent Drive did not create this way.
    public static func legacyDriveId(forDomainIdentifier identifier: String) -> String? {
        let prefix = "agent-drive-"
        let raw = identifier.hasPrefix(prefix)
            ? identifier
            : Data(base64Encoded: identifier).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        guard raw.hasPrefix(prefix), let uuid = UUID(uuidString: String(raw.dropFirst(prefix.count))) else {
            return nil
        }
        let driveId = uuid.uuidString.lowercased()
        return MultiDrive.isDriveId(driveId) ? driveId : nil
    }

    public struct LegacyCleanupPlan: Equatable, Sendable {
        /// Domain identifiers to remove.
        public let remove: [String]
        /// Drives whose old location stays until their pending uploads finish.
        public let keptForPendingUploads: [String]
    }

    /// A legacy domain is kept while the CLI still has a pending upload journal for its drive,
    /// or while an older per-drive mount of that drive is running. `keepAll` (the CLI found a
    /// journal it cannot attribute to a drive) keeps every legacy domain.
    public static func legacyCleanupPlan(
        domainIdentifiers: [String],
        pendingDriveIds: Set<String>,
        keepAll: Bool = false,
        isLocked: (String) -> Bool
    ) -> LegacyCleanupPlan {
        let pending = Set(pendingDriveIds.map { $0.lowercased() })
        var remove: [String] = []
        var kept: [String] = []
        for identifier in domainIdentifiers {
            guard let driveId = legacyDriveId(forDomainIdentifier: identifier) else { continue }
            if keepAll || pending.contains(driveId) { kept.append(driveId) }
            else if !isLocked(driveId) { remove.append(identifier) }
        }
        return LegacyCleanupPlan(remove: remove, keptForPendingUploads: kept)
    }

    /// One line of `tidy` output, written as soon as it happens.
    public enum CleanupEvent: Equatable, Sendable {
        case kept(driveId: String)
        case removed(driveId: String, preservedPath: String?)
        case busy(driveId: String)
        case failed(driveId: String)
    }

    /// Removes the planned domains one at a time. Each removal holds that drive's lock, taken
    /// again right before the call, so a per-drive mount that started after planning is left
    /// alone. Every outcome is reported immediately.
    public static func runLegacyCleanup(
        plan: LegacyCleanupPlan,
        store: ConnectionStore,
        remove: (String) async throws -> URL?,
        emit: (CleanupEvent) -> Void
    ) async {
        for driveId in plan.keptForPendingUploads { emit(.kept(driveId: driveId)) }
        for identifier in plan.remove {
            guard let driveId = legacyDriveId(forDomainIdentifier: identifier) else { continue }
            do {
                let outcome: URL?? = try await store.withDriveLock(driveId: driveId) {
                    try await remove(identifier)
                }
                if let outcome { emit(.removed(driveId: driveId, preservedPath: outcome?.path)) }
                else { emit(.busy(driveId: driveId)) }
            } catch {
                emit(.failed(driveId: driveId))
            }
        }
    }
}
