import FileProvider
import Foundation
import XCTest
@testable import AgentDriveFinderCore

final class DomainCleanupPolicyTests: XCTestCase {
    func testCleanupRequiresTemporaryModeCreationAndCurrentSessionOwnership() {
        XCTAssertFalse(ProviderDomainCleanupPolicy.shouldRemove(
            temporaryDomain: nil, createdByCurrentSession: true, ownsSession: true
        ))
        XCTAssertFalse(ProviderDomainCleanupPolicy.shouldRemove(
            temporaryDomain: false, createdByCurrentSession: true, ownsSession: true
        ))
        XCTAssertFalse(ProviderDomainCleanupPolicy.shouldRemove(
            temporaryDomain: true, createdByCurrentSession: false, ownsSession: true
        ))
        XCTAssertFalse(ProviderDomainCleanupPolicy.shouldRemove(
            temporaryDomain: true, createdByCurrentSession: true, ownsSession: false
        ))
        XCTAssertTrue(ProviderDomainCleanupPolicy.shouldRemove(
            temporaryDomain: true, createdByCurrentSession: true, ownsSession: true
        ))
    }

    private let pending = "aaaaaaaa-1111-4111-8111-111111111111"
    private let idle = "bbbbbbbb-2222-4222-8222-222222222222"
    private let locked = "cccccccc-3333-4333-8333-333333333333"

    func testLegacyIdentifiersAreRecognizedAndEverythingElseIsIgnored() {
        XCTAssertEqual(ProviderDomainCleanupPolicy.legacyDriveId(forDomainIdentifier: "agent-drive-\(idle)"), idle)
        XCTAssertEqual(
            ProviderDomainCleanupPolicy.legacyDriveId(forDomainIdentifier: "agent-drive-\(idle.uppercased())"), idle
        )
        let encoded = Data("agent-drive-\(idle)".utf8).base64EncodedString()
        XCTAssertEqual(ProviderDomainCleanupPolicy.legacyDriveId(forDomainIdentifier: encoded), idle)
        for other in [
            MultiDrive.domainIdentifier,
            "agent-drive-\(MultiDrive.connectionKey)",
            "agent-drive-not-a-uuid",
            "agent-workspace-\(idle)",
            "com.example.\(idle)",
            "",
        ] {
            XCTAssertNil(ProviderDomainCleanupPolicy.legacyDriveId(forDomainIdentifier: other), other)
        }
    }

    func testCleanupNeverRemovesADomainWithPendingUploadsOrAnActiveOldMount() {
        let plan = ProviderDomainCleanupPolicy.legacyCleanupPlan(
            domainIdentifiers: [
                "agent-drive-\(pending)", "agent-drive-\(idle)", "agent-drive-\(locked)",
                MultiDrive.domainIdentifier, "unrelated",
            ],
            pendingDriveIds: [pending.uppercased()],
            isLocked: { $0 == self.locked }
        )
        XCTAssertEqual(plan.remove, ["agent-drive-\(idle)"])
        XCTAssertEqual(plan.keptForPendingUploads, [pending])
    }

    func testLegacyDomainsAreRemovedPreservingDirtyUserData() {
        XCTAssertEqual(ProviderDomainCleanupPolicy.legacyRemovalMode, .preserveDirtyUserData)
    }

    func testKeepAllKeepsEveryLegacyDomainWhenAJournalCannotBeAttributed() {
        let plan = ProviderDomainCleanupPolicy.legacyCleanupPlan(
            domainIdentifiers: ["agent-drive-\(idle)", "agent-drive-\(pending)"],
            pendingDriveIds: [],
            keepAll: true,
            isLocked: { _ in false }
        )
        XCTAssertEqual(plan.remove, [])
        XCTAssertEqual(plan.keptForPendingUploads, [idle, pending])
    }

    func testRemovalRetakesTheLockSoAMountStartedAfterPlanningIsLeftAlone() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ad-tidy-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = try ConnectionStore(directory: directory)
        let plan = ProviderDomainCleanupPolicy.legacyCleanupPlan(
            domainIdentifiers: ["agent-drive-\(idle)", "agent-drive-\(locked)"],
            pendingDriveIds: [pending],
            isLocked: { store.isLocked(driveId: $0) }
        )
        XCTAssertEqual(plan.remove.count, 2)
        // A per-drive mount of `locked` starts between planning and removal.
        let connection = try MountConnection(driveId: locked, port: 43210, token: "t")
        let session = try store.startSession(
            try MountDescriptor(connection: connection, sessionId: "11111111-1111-4111-8111-111111111111")
        )
        defer { try? session.close() }
        var removed: [String] = []
        var events: [ProviderDomainCleanupPolicy.CleanupEvent] = []
        await ProviderDomainCleanupPolicy.runLegacyCleanup(
            plan: plan,
            store: store,
            remove: { identifier in
                removed.append(identifier)
                // While removing, the drive's lock is held so no mount can start.
                XCTAssertTrue(store.isLocked(driveId: self.idle))
                return URL(fileURLWithPath: "/preserved/\(identifier)")
            },
            emit: { events.append($0) }
        )
        XCTAssertEqual(removed, ["agent-drive-\(idle)"])
        XCTAssertEqual(events, [
            .removed(driveId: idle, preservedPath: "/preserved/agent-drive-\(idle)"),
            .busy(driveId: locked),
        ])
        XCTAssertFalse(store.isLocked(driveId: idle))
    }
}
