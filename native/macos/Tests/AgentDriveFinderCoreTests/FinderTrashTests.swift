import FileProvider
import Foundation
import XCTest
@testable import AgentDriveFinderCore

/// Finder's Trash for an Agent Drive domain: soft-deleted files appear in Finder's own Trash and
/// "Put Back" restores them. Nothing here ever hard-deletes.
final class FinderTrashTests: XCTestCase {
    private let fileId = "11111111-1111-4111-8111-111111111111"
    private let versionId = "22222222-2222-4222-8222-222222222222"

    private func capabilities(
        trash: Bool?,
        delete: Bool = true,
        writePaths: [String] = [],
        ops: [String]? = nil
    ) -> MountCapabilities {
        MountCapabilities(
            readOnly: false,
            write: true,
            delete: delete,
            writePaths: writePaths,
            maxReadBytes: 1_048_576,
            maxWriteBytes: 1_048_576,
            ops: Set(ops ?? [
                "list", "stat", "read", "openWrite", "write", "truncate", "finalizeWrite",
                "flushStatus", "closeWrite", "mkdir", "rename", "unlink", "rmdir", "trash", "restore",
            ]),
            trash: trash
        )
    }

    private func fileEntry(name: String = "a.txt") -> BridgeEntry {
        BridgeEntry(name: name, kind: "file", size: 5, mtimeMs: 1, versionId: versionId, fileId: fileId)
    }

    // MARK: Reparent classification

    func testReparentIntoTrashIsATrash() {
        XCTAssertEqual(
            ProviderMove.classify(isTrashed: false, newParent: .trashContainer, changedFields: [.parentItemIdentifier]),
            .intoTrash
        )
        // Finder may also rename the item to avoid a name clash inside the Trash.
        XCTAssertEqual(
            ProviderMove.classify(
                isTrashed: false, newParent: .trashContainer, changedFields: [.parentItemIdentifier, .filename]
            ),
            .intoTrash
        )
    }

    func testReparentOutOfTrashIsARestore() {
        let folder = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/docs"))
        XCTAssertEqual(
            ProviderMove.classify(isTrashed: true, newParent: .rootContainer, changedFields: [.parentItemIdentifier]),
            .outOfTrash
        )
        XCTAssertEqual(
            ProviderMove.classify(isTrashed: true, newParent: folder, changedFields: [.parentItemIdentifier, .filename]),
            .outOfTrash
        )
    }

    func testChangesInsideTrashAreNotSynced() {
        XCTAssertEqual(
            ProviderMove.classify(isTrashed: true, newParent: .trashContainer, changedFields: [.filename]),
            .withinTrash
        )
        XCTAssertEqual(
            ProviderMove.classify(isTrashed: true, newParent: .trashContainer, changedFields: [.contents]),
            .withinTrash
        )
    }

    func testOrdinaryRenameAndContentEditsAreUnchanged() {
        let folder = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/docs"))
        XCTAssertEqual(
            ProviderMove.classify(isTrashed: false, newParent: folder, changedFields: [.filename]),
            .move
        )
        XCTAssertEqual(
            ProviderMove.classify(isTrashed: false, newParent: folder, changedFields: [.contents]),
            .none
        )
    }

    // MARK: Capability gating

    func testTrashNeedsTheCapabilityAndBothOps() {
        XCTAssertTrue(capabilities(trash: true).supportsTrash)
        XCTAssertFalse(capabilities(trash: false).supportsTrash)
        XCTAssertFalse(capabilities(trash: nil).supportsTrash, "an older CLI without the flag fails closed")
        XCTAssertFalse(capabilities(trash: true, ops: ["list", "stat", "trash"]).supportsTrash)
    }

    func testTrashingAndRestoringHonorDeleteAndWritePaths() {
        let scoped = capabilities(trash: true, writePaths: ["/docs"])
        XCTAssertTrue(scoped.allowsTrashing("/docs/a.txt"))
        XCTAssertFalse(scoped.allowsTrashing("/private/a.txt"))
        XCTAssertTrue(scoped.allowsRestoring("/docs/a.txt"))
        XCTAssertFalse(scoped.allowsRestoring("/private/a.txt"))
        XCTAssertFalse(capabilities(trash: true, delete: false).allowsTrashing("/docs/a.txt"))
        XCTAssertFalse(capabilities(trash: false).allowsRestoring("/docs/a.txt"))
    }

    func testCapabilitiesDecodeTheTrashFlag() throws {
        let json = Data("""
        {"readOnly":false,"write":true,"delete":true,"trash":true,"writePaths":[],
         "maxReadBytes":1048576,"maxWriteBytes":1048576,"ops":["trash","restore"]}
        """.utf8)
        XCTAssertEqual(try JSONDecoder().decode(MountCapabilities.self, from: json).trash, true)
        let legacy = Data("""
        {"readOnly":false,"write":true,"delete":true,"writePaths":[],
         "maxReadBytes":1048576,"maxWriteBytes":1048576,"ops":[]}
        """.utf8)
        XCTAssertNil(try JSONDecoder().decode(MountCapabilities.self, from: legacy).trash)
    }

    // MARK: Items

    func testLiveFilesOfferTrashingOnlyWhenTrashIsAvailable() {
        let enabled = FileProviderItem(path: "/docs/a.txt", entry: fileEntry(), capabilities: capabilities(trash: true))
        let disabled = FileProviderItem(path: "/docs/a.txt", entry: fileEntry(), capabilities: capabilities(trash: false))
        XCTAssertTrue(enabled.capabilities.contains(.allowsTrashing))
        XCTAssertFalse(disabled.capabilities.contains(.allowsTrashing))
        XCTAssertTrue(disabled.capabilities.contains(.allowsDeleting))
    }

    func testTrashedItemKeepsItsStableIdentityAndLivesInTheTrashContainer() {
        let live = FileProviderItem(path: "/docs/a.txt", entry: fileEntry(), capabilities: capabilities(trash: true))
        let trashed = FileProviderItem(
            path: "/docs/a.txt", entry: fileEntry(), capabilities: capabilities(trash: true), trashed: true
        )
        XCTAssertEqual(trashed.itemIdentifier, live.itemIdentifier)
        XCTAssertEqual(trashed.itemIdentifier.rawValue, "f:\(fileId)")
        XCTAssertEqual(trashed.parentItemIdentifier, .trashContainer)
        XCTAssertTrue(trashed.isInTrash)
        XCTAssertTrue(trashed.capabilities.contains(.allowsReparenting), "Put Back moves it out of the Trash")
        XCTAssertFalse(trashed.capabilities.contains(.allowsDeleting), "no hard deletes")
        XCTAssertFalse(trashed.capabilities.contains(.allowsTrashing))
        XCTAssertFalse(trashed.capabilities.contains(.allowsWriting))
    }

    func testTrashedItemOutsideWritePathsCannotBePutBack() {
        let trashed = FileProviderItem(
            path: "/private/a.txt",
            entry: fileEntry(),
            capabilities: capabilities(trash: true, writePaths: ["/docs"]),
            trashed: true
        )
        XCTAssertFalse(trashed.capabilities.contains(.allowsReparenting))
    }

    // MARK: Identity mapping

    func testIdentityStoreTracksTrashedPathsUntilTheFileIsLiveAgain() async {
        let store = ItemIdentityStore()
        await store.recordTrashed(path: "/docs/a.txt", entry: fileEntry())
        var trashedPath = await store.trashedPath(forFileId: fileId)
        XCTAssertEqual(trashedPath, "/docs/a.txt")
        var livePath = await store.cachedPath(forFileId: fileId)
        XCTAssertNil(livePath)

        // Seen live again (restored elsewhere, e.g. by the CLI): no longer in the Trash.
        await store.record(path: "/docs/b.txt", entry: fileEntry(name: "b.txt"))
        trashedPath = await store.trashedPath(forFileId: fileId)
        XCTAssertNil(trashedPath)
        livePath = await store.cachedPath(forFileId: fileId)
        XCTAssertEqual(livePath, "/docs/b.txt")
    }

    func testReplacingTheTrashSnapshotForgetsRestoredFiles() async {
        let store = ItemIdentityStore()
        let other = "33333333-3333-4333-8333-333333333333"
        await store.recordTrashed(path: "/docs/a.txt", entry: fileEntry())
        await store.replaceTrashed([(
            path: "/docs/c.txt",
            entry: BridgeEntry(name: "c.txt", kind: "file", size: 1, mtimeMs: 1, versionId: versionId, fileId: other)
        )])
        let first = await store.trashedPath(forFileId: fileId)
        let second = await store.trashedPath(forFileId: other)
        XCTAssertNil(first)
        XCTAssertEqual(second, "/docs/c.txt")
    }
}
