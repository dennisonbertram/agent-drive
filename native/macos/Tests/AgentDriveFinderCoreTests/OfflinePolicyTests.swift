import FileProvider
import Foundation
import XCTest
@testable import AgentDriveFinderCore

final class OfflinePolicyTests: XCTestCase {
    func testOnlyThePinnedItemIsEagerAndEverythingElseKeepsTheSystemDefault() {
        let pinned = ["/Projects", "/Notes/today.md"]
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/Projects", offlinePaths: pinned), .downloadEagerlyAndKeepDownloaded)
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/Notes/today.md", offlinePaths: pinned), .downloadEagerlyAndKeepDownloaded)
        // Children inherit the pinned folder's policy from the system, so they stay `.inherited`.
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/Projects/a.txt", offlinePaths: pinned), .inherited)
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/Projects2", offlinePaths: pinned), .inherited)
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/Notes", offlinePaths: pinned), .inherited)
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/", offlinePaths: pinned), .downloadLazily)
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/", offlinePaths: ["/"]), .downloadEagerlyAndKeepDownloaded)
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/Projects", offlinePaths: []), .inherited)
    }

    func testAnchorIsASmallRevisionTokenAndRejectsOtherAnchors() {
        let anchor = OfflinePolicy.anchor(revision: UInt64.max)
        XCTAssertLessThanOrEqual(anchor.count, 500)
        XCTAssertEqual(OfflinePolicy.revision(fromAnchor: anchor), UInt64.max)
        XCTAssertEqual(OfflinePolicy.revision(fromAnchor: OfflinePolicy.anchor(revision: 0)), 0)
        XCTAssertNil(OfflinePolicy.revision(fromAnchor: ProviderEnumerationState.initialSyncAnchor))
        XCTAssertNil(OfflinePolicy.revision(fromAnchor: Data(#"["/a"]"#.utf8)))
        XCTAssertNil(OfflinePolicy.revision(fromAnchor: Data("offline:-1".utf8)))
    }

    func testCapabilitiesCarryOnlyTheRevisionNeverTheList() throws {
        let base = #""readOnly":false,"write":true,"delete":false,"writePaths":[],"maxReadBytes":1048576,"maxWriteBytes":1048576,"ops":["list","stat","read"]"#
        let legacy = try JSONDecoder().decode(MountCapabilities.self, from: Data("{\(base)}".utf8))
        XCTAssertNil(legacy.offlineRevision)
        let current = try JSONDecoder().decode(
            MountCapabilities.self,
            from: Data(#"{\#(base),"offlineRevision":"abc123","offlinePaths":["/Projects"]}"#.utf8)
        )
        XCTAssertEqual(current.offlineRevision, "abc123")
        XCTAssertNil(current.offlinePaths, "the list only comes from the `offline` call")
        XCTAssertNoThrow(try current.validate())
        let oversized = try JSONDecoder().decode(
            MountCapabilities.self,
            from: Data(#"{\#(base),"offlineRevision":"\#(String(repeating: "x", count: 65))"}"#.utf8)
        )
        XCTAssertThrowsError(try oversized.validate())
    }

    private let drive = "aaaaaaaa-1111-4111-8111-111111111111"

    private func multiDriveCapabilities(offline: [String]) throws -> MountCapabilities {
        let shared = #"{"readOnly":false,"write":true,"delete":false,"writePaths":[],"maxReadBytes":1048576,"maxWriteBytes":1048576,"ops":["list","stat","read"]}"#
        let json = #"{"readOnly":true,"write":false,"delete":false,"writePaths":[],"maxReadBytes":1048576,"maxWriteBytes":0,"ops":["list","stat","read"],"driveIds":["\#(drive)"],"driveCapabilities":\#(shared),"offlineRevision":"r1"}"#
        var capabilities = try JSONDecoder().decode(MountCapabilities.self, from: Data(json.utf8))
        capabilities.offlinePaths = offline
        return capabilities
    }

    func testTheMultiDriveDomainPinsPrefixedPathsInsideDriveFolders() throws {
        let capabilities = try multiDriveCapabilities(offline: ["/\(drive)/Projects", "/\(drive)", "/Projects"])
        XCTAssertTrue(capabilities.isMultiDrive)
        XCTAssertEqual(capabilities.offlineRevision, "r1")
        XCTAssertNoThrow(try capabilities.validate())
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/\(drive)/Projects", capabilities: capabilities), .downloadEagerlyAndKeepDownloaded)
        // A whole drive pinned: its folder in the one location.
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/\(drive)", capabilities: capabilities), .downloadEagerlyAndKeepDownloaded)
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/\(drive)/Projects/a.md", capabilities: capabilities), .inherited)
        // An unprefixed path never matches in the multi-drive domain, and the shared root stays lazy.
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/Projects", capabilities: capabilities), .inherited)
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/", capabilities: capabilities), .downloadLazily)
    }

    func testALegacyPerDriveDomainKeepsUnprefixedPaths() {
        var capabilities = MountCapabilities(
            readOnly: true, write: false, delete: false, writePaths: [],
            maxReadBytes: 1_048_576, maxWriteBytes: 0, ops: ["list", "stat", "read"]
        )
        capabilities.pathIdentity = true
        capabilities.offlinePaths = ["/Projects"]
        XCTAssertFalse(capabilities.isMultiDrive)
        XCTAssertEqual(OfflinePolicy.contentPolicy(for: "/Projects", capabilities: capabilities), .downloadEagerlyAndKeepDownloaded)
        let item = FileProviderItem(
            path: "/Projects",
            entry: BridgeEntry(name: "Projects", kind: "directory", size: 0, mtimeMs: 1, versionId: nil),
            capabilities: capabilities
        )
        XCTAssertEqual(item.contentPolicy, .downloadEagerlyAndKeepDownloaded)
    }

    func testPrefixedDeepFolderVersionsStayWithinAppleLimits() throws {
        let segment = String(repeating: "d", count: 120)
        let path = "/\(drive)/\(segment)/\(segment)/\(segment)"
        let capabilities = try multiDriveCapabilities(offline: [path])
        let folder = FileProviderItem(
            path: path,
            entry: BridgeEntry(name: segment, kind: "directory", size: 0, mtimeMs: 1, versionId: nil),
            capabilities: capabilities
        )
        let trashed = FileProviderItem(
            path: path + "/f.txt",
            entry: BridgeEntry(name: "f.txt", kind: "file", size: 1, mtimeMs: 1, versionId: UUID().uuidString),
            capabilities: capabilities,
            trashed: true
        )
        XCTAssertEqual(folder.contentPolicy, .downloadEagerlyAndKeepDownloaded)
        XCTAssertEqual(trashed.contentPolicy, .inherited)
        XCTAssertTrue(trashed.itemVersion.isTrashedItemVersion)
        for item in [folder, trashed] {
            XCTAssertLessThanOrEqual(item.itemVersion.contentVersion.count, 128)
            XCTAssertLessThanOrEqual(item.itemVersion.metadataVersion.count, 128)
        }
    }

    func testItemsCarryThePolicyAndVersionsStayWithinAppleLimits() {
        var capabilities = MountCapabilities(
            readOnly: true, write: false, delete: false, writePaths: [],
            maxReadBytes: 1_048_576, maxWriteBytes: 0, ops: ["list", "stat", "read"]
        )
        let name = String(repeating: "n", count: 128)
        let entry = BridgeEntry(name: name, kind: "file", size: 5, mtimeMs: 1, versionId: UUID().uuidString)
        let folder = BridgeEntry(name: name, kind: "directory", size: 0, mtimeMs: 1, versionId: nil)
        let path = "/\(name)/\(name)"
        let plain = FileProviderItem(path: path, entry: entry, capabilities: capabilities)
        capabilities.offlinePaths = [path]
        let pinned = FileProviderItem(path: path, entry: entry, capabilities: capabilities)
        let pinnedFolder = FileProviderItem(path: path, entry: folder, capabilities: capabilities)
        XCTAssertEqual(plain.contentPolicy, .inherited)
        XCTAssertEqual(pinned.contentPolicy, .downloadEagerlyAndKeepDownloaded)
        XCTAssertEqual(pinned.itemIdentifier, plain.itemIdentifier)
        XCTAssertEqual(pinned.itemVersion.contentVersion, plain.itemVersion.contentVersion)
        XCTAssertNotEqual(pinned.itemVersion.metadataVersion, plain.itemVersion.metadataVersion)
        for item in [plain, pinned, pinnedFolder] {
            XCTAssertLessThanOrEqual(item.itemVersion.metadataVersion.count, 128)
            XCTAssertLessThanOrEqual(item.itemVersion.contentVersion.count, 128)
        }
    }
}
