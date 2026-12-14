import FileProvider
import Foundation
import XCTest
@testable import AgentDriveFinderCore

/// One `Agent Drive` domain with one folder per drive: paths are `/<driveId>/...`.
final class MultiDriveTests: XCTestCase {
    private let driveA = "aaaaaaaa-1111-4111-8111-111111111111"
    private let driveB = "bbbbbbbb-2222-4222-8222-222222222222"
    private let fileId = "11111111-1111-4111-8111-111111111111"
    private let version1 = "22222222-2222-4222-8222-222222222222"
    private let sessionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

    override func tearDown() {
        LifecycleStubURLProtocol.handler = nil
        super.tearDown()
    }

    private static let writeOps = [
        "list", "stat", "read", "openWrite", "write", "truncate", "finalizeWrite",
        "flushStatus", "closeWrite", "mkdir", "unlink", "rmdir", "rename",
    ]

    private func capabilitiesJSON() -> [String: Any] {
        let writable: [String: Any] = [
            "readOnly": false, "write": true, "delete": true, "writePaths": [],
            "maxReadBytes": 1_048_576, "maxWriteBytes": 1_048_576, "ops": Self.writeOps,
        ]
        let readOnly: [String: Any] = [
            "readOnly": true, "write": false, "delete": false, "writePaths": [],
            "maxReadBytes": 1_048_576, "maxWriteBytes": 1_048_576, "ops": ["list", "stat", "read"],
        ]
        return [
            "readOnly": true, "write": false, "delete": false, "writePaths": [],
            "maxReadBytes": 1_048_576, "maxWriteBytes": 1_048_576, "ops": Self.writeOps,
            "drives": [driveA: writable, driveB: readOnly],
        ]
    }

    private func capabilities() throws -> MountCapabilities {
        let data = try JSONSerialization.data(withJSONObject: capabilitiesJSON())
        let decoded = try JSONDecoder().decode(MountCapabilities.self, from: data)
        try decoded.validate()
        return decoded
    }

    // MARK: Identifiers

    func testFileIdentifierCarriesTheDriveAndRoundTrips() {
        let identifier = ItemPath.fileIdentifier(for: fileId.uppercased(), driveId: driveA)
        XCTAssertEqual(identifier, "f:\(driveA):\(fileId)")
        XCTAssertEqual(ItemPath.stableFileId(from: identifier), fileId)
        XCTAssertEqual(ItemPath.fileDriveScope(from: identifier), driveA)
        // Legacy single-drive identifiers still parse and carry no drive.
        XCTAssertEqual(ItemPath.stableFileId(from: "f:\(fileId)"), fileId)
        XCTAssertNil(ItemPath.fileDriveScope(from: "f:\(fileId)"))
        XCTAssertNil(ItemPath.stableFileId(from: "f:not-a-drive:\(fileId)"))
        XCTAssertEqual(MultiDrive.split("/\(driveA)/notes/a.md")?.driveId, driveA)
        XCTAssertEqual(MultiDrive.split("/\(driveA)/notes/a.md")?.path, "/notes/a.md")
        XCTAssertEqual(MultiDrive.split("/\(driveA)")?.path, "/")
        XCTAssertNil(MultiDrive.split("/"))
        XCTAssertNil(MultiDrive.split("/notes"))
    }

    func testItemsInsideADriveFolderUseDriveScopedIdentifiers() throws {
        let caps = try capabilities()
        let file = FileProviderItem(
            path: "/\(driveA)/a.txt",
            entry: BridgeEntry(name: "a.txt", kind: "file", size: 1, mtimeMs: 1, versionId: version1, fileId: fileId),
            capabilities: caps
        )
        XCTAssertEqual(file.itemIdentifier.rawValue, "f:\(driveA):\(fileId)")
        XCTAssertEqual(file.parentItemIdentifier.rawValue, ItemPath.directoryIdentifier(for: "/\(driveA)"))

        let folder = FileProviderItem(
            path: "/\(driveA)",
            entry: BridgeEntry(name: "free-pi Claude Code", kind: "directory", size: 0, mtimeMs: 0, versionId: nil, driveId: driveA),
            capabilities: caps
        )
        XCTAssertEqual(folder.filename, "free-pi Claude Code")
        XCTAssertEqual(folder.parentItemIdentifier, .rootContainer)
        XCTAssertTrue(folder.capabilities.contains(.allowsContentEnumerating))
        XCTAssertTrue(folder.capabilities.contains(.allowsWriting), "a writable drive accepts new files")
        XCTAssertFalse(folder.capabilities.contains(.allowsDeleting), "a drive folder cannot be deleted")
        XCTAssertFalse(folder.capabilities.contains(.allowsRenaming))
    }

    // MARK: Capabilities per drive

    func testCapabilitiesAreEnforcedPerDriveAndTheRootIsReadOnly() throws {
        let caps = try capabilities()
        XCTAssertTrue(caps.isMultiDrive)
        XCTAssertTrue(caps.allowsListing("/"))
        XCTAssertFalse(caps.allowsCreatingChildren(of: "/"))
        XCTAssertFalse(caps.allowsCreating("/new.txt", under: "/"))
        XCTAssertFalse(caps.allowsWrite("/new.txt"))

        XCTAssertTrue(caps.allowsWrite("/\(driveA)/x.txt"))
        XCTAssertTrue(caps.allowsCreating("/\(driveA)/new", under: "/\(driveA)"))
        XCTAssertTrue(caps.allowsDelete("/\(driveA)/x.txt"))
        XCTAssertFalse(caps.allowsDelete("/\(driveA)"))

        XCTAssertTrue(caps.allowsReading("/\(driveB)/x.txt"))
        XCTAssertFalse(caps.allowsWrite("/\(driveB)/x.txt"), "a drive without write scope is read-only")
        XCTAssertFalse(caps.allowsDelete("/\(driveB)/x.txt"))
        XCTAssertFalse(caps.allowsCreatingChildren(of: "/\(driveB)"))

        XCTAssertFalse(caps.allowsRename(from: "/\(driveA)/x.txt", to: "/\(driveB)/x.txt"))
        XCTAssertTrue(caps.allowsRename(from: "/\(driveA)/x.txt", to: "/\(driveA)/y.txt"))
        // A drive this session has not heard of yet is never writable.
        XCTAssertFalse(caps.allowsWrite("/dddddddd-4444-4444-8444-444444444444/x.txt"))
    }

    func testCapabilitiesRejectMalformedDriveKeys() throws {
        var json = capabilitiesJSON()
        json["drives"] = ["not-a-uuid": (json["drives"] as! [String: Any])[driveA]!]
        let decoded = try JSONDecoder().decode(
            MountCapabilities.self, from: JSONSerialization.data(withJSONObject: json)
        )
        XCTAssertThrowsError(try decoded.validate())
    }

    // MARK: Root enumeration, refresh, and the read-only root

    private func serveRoot(drives: ThreadSafeBox<[(String, String)]>, listed: ThreadSafeBox<[String]>) {
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            switch sent["op"] as? String {
            case "capabilities":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": true, "capabilities": self.capabilitiesJSON()]
                )
            case "list":
                let path = sent["path"] as? String ?? ""
                listed.modify { $0.append(path) }
                let entries: [[String: Any]] = path == "/"
                    ? drives.value.map { ["name": $0.1, "kind": "directory", "size": 0, "mtimeMs": 0, "driveId": $0.0] }
                    : []
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": true, "entries": entries, "nextCursor": NSNull()]
                )
            default:
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": false, "errno": "ENOENT"]
                )
            }
        }
    }

    private func connectionState(_ dir: URL) throws -> (ProviderConnectionState, MountSession) {
        let store = try ConnectionStore(directory: dir)
        let connection = try MountConnection(driveId: MultiDrive.connectionKey, port: 41100, token: "token")
        let session = try store.startSession(try MountDescriptor(connection: connection, sessionId: sessionId))
        let state = ProviderConnectionState(
            store: store, driveId: MultiDrive.connectionKey, session: LifecycleStubURLProtocol.makeSession()
        )
        return (state, session)
    }

    func testRootListsOneFolderPerDriveAndFollowsDrivesAppearingAndDisappearing() async throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let drives = ThreadSafeBox<[(String, String)]>([(driveA, "free-pi Claude Code"), (driveB, "Notes")])
        let listed = ThreadSafeBox<[String]>([])
        serveRoot(drives: drives, listed: listed)
        let (state, session) = try connectionState(dir)
        defer { try? session.close() }

        let enumerator = ProviderDirectoryEnumerator(path: "/", connectionState: state, identityStore: ItemIdentityStore())
        let items = try await enumerateAllItems(enumerator)
        XCTAssertEqual(items.map(\.filename).sorted(), ["Notes", "free-pi Claude Code"])
        XCTAssertEqual(
            Set(items.map(\.itemIdentifier.rawValue)),
            [ItemPath.directoryIdentifier(for: "/\(driveA)"), ItemPath.directoryIdentifier(for: "/\(driveB)")]
        )
        XCTAssertTrue(items.allSatisfy { $0.parentItemIdentifier == .rootContainer })

        // Drive B's key is removed and a new drive C appears; a rename of A is picked up.
        let driveC = "dddddddd-4444-4444-8444-444444444444"
        drives.set([(driveA, "Claude Code"), (driveC, "Backups")])
        let changes = await enumerateRootChanges(
            enumerator, from: NSFileProviderSyncAnchor(rawValue: enumerator.currentPublishedAnchorData)
        )
        XCTAssertEqual((changes.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        XCTAssertTrue(changes.deleted.isEmpty && changes.updated.isEmpty, "a scan never reports items")
        let relisted = try await enumerateAllItems(enumerator)
        XCTAssertEqual(Set(relisted.map(\.filename)), ["Claude Code", "Backups"])
    }

    func testCreatingAtTheRootFailsWithOneClearError() async throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        serveRoot(drives: ThreadSafeBox([(driveA, "A")]), listed: ThreadSafeBox([]))
        let (state, session) = try connectionState(dir)
        defer { try? session.close() }
        let core = ProviderCore(
            connectionState: state,
            identityStore: ItemIdentityStore(),
            domainDisplayName: MultiDrive.displayName,
            temporaryDirectoryProvider: { dir }
        )
        for isDirectory in [false, true] {
            do {
                _ = try await core.createItem(
                    parentIdentifier: .rootContainer, filename: "new", isDirectory: isDirectory,
                    contents: nil, fields: [], progress: Progress()
                )
                XCTFail("creating at the root must fail")
            } catch {
                let mapped = providerError(error, context: .mutation)
                XCTAssertEqual(mapped.domain, NSCocoaErrorDomain)
                XCTAssertEqual(mapped.code, NSFileWriteVolumeReadOnlyError)
                XCTAssertEqual(mapped.localizedDescription, MultiDrive.rootIsReadOnlyMessage)
            }
        }
        let root = try await core.item(for: .rootContainer)
        XCTAssertEqual(root.filename, "Agent Drive")
        XCTAssertFalse(root.capabilities.contains(.allowsWriting))
    }

    func testResolvingADriveScopedFileScansOnlyThatDrive() async throws {
        let listed = ThreadSafeBox<[String]>([])
        serveRoot(drives: ThreadSafeBox([(driveA, "A"), (driveB, "B")]), listed: listed)
        let connection = try MountConnection(driveId: MultiDrive.connectionKey, port: 41100, token: "token")
        let bridge = DriveBridge(connection: connection, session: LifecycleStubURLProtocol.makeSession())
        do {
            _ = try await ItemIdentityStore().resolve(
                identifier: NSFileProviderItemIdentifier(ItemPath.fileIdentifier(for: fileId, driveId: driveB)),
                bridge: bridge
            )
            XCTFail("an unknown file must not resolve")
        } catch {
            XCTAssertEqual(error as? BridgeClientError, .remote("ENOENT"))
        }
        XCTAssertEqual(listed.value, ["/\(driveB)"])
    }

    func testAnEntryFinderCannotShowIsSkippedNotTheWholeListing() async throws {
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            return try LifecycleStubURLProtocol.jsonResponse(url: request.url!, json: [
                "id": sent["id"] as! String, "ok": true, "nextCursor": NSNull(),
                "entries": [
                    ["name": "Research\\Archive", "kind": "directory", "size": 0, "mtimeMs": 0, "driveId": self.driveA],
                    ["name": "Notes", "kind": "directory", "size": 0, "mtimeMs": 0, "driveId": self.driveB],
                ],
            ])
        }
        let connection = try MountConnection(driveId: MultiDrive.connectionKey, port: 41100, token: "token")
        let page = try await DriveBridge(connection: connection, session: LifecycleStubURLProtocol.makeSession())
            .list(path: "/")
        XCTAssertEqual(page.entries.map(\.name), ["Notes"])
    }

    func testACachedPathInAnotherDriveDoesNotResolveADriveScopedIdentifier() async throws {
        let listed = ThreadSafeBox<[String]>([])
        let stats = ThreadSafeBox<[String]>([])
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = sent["id"] as! String
            let path = sent["path"] as? String ?? ""
            if sent["op"] as? String == "stat" {
                stats.modify { $0.append(path) }
                return try LifecycleStubURLProtocol.jsonResponse(url: request.url!, json: ["id": id, "ok": true, "entry": [
                    "name": "a.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": self.version1, "fileId": self.fileId,
                ]])
            }
            listed.modify { $0.append(path) }
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!, json: ["id": id, "ok": true, "entries": [], "nextCursor": NSNull()]
            )
        }
        let store = ItemIdentityStore()
        await store.record(
            path: "/\(driveA)/a.txt",
            entry: BridgeEntry(name: "a.txt", kind: "file", size: 1, mtimeMs: 1, versionId: version1, fileId: fileId)
        )
        let connection = try MountConnection(driveId: MultiDrive.connectionKey, port: 41100, token: "token")
        let bridge = DriveBridge(connection: connection, session: LifecycleStubURLProtocol.makeSession())
        do {
            _ = try await store.resolve(
                identifier: NSFileProviderItemIdentifier(ItemPath.fileIdentifier(for: fileId, driveId: driveB)),
                bridge: bridge
            )
            XCTFail("a file id qualified with drive B must not resolve to drive A's path")
        } catch {
            XCTAssertEqual(error as? BridgeClientError, .remote("ENOENT"))
        }
        XCTAssertEqual(stats.value, [], "the cached path in drive A is never used")
        XCTAssertEqual(listed.value, ["/\(driveB)"])
    }

    func testCompactCapabilitiesFitManyDrivesUnderTheMetadataLimit() throws {
        let ids = (0..<25).map { String(format: "%08x-1111-4111-8111-111111111111", $0 + 1) }
        let writePaths = (0..<16).map { "/" + String(repeating: "p", count: 199 - String($0).count) + String($0) }
        let shared: [String: Any] = [
            "readOnly": false, "write": true, "delete": true, "writePaths": writePaths,
            "maxReadBytes": 1_048_576, "maxWriteBytes": 1_048_576, "ops": Self.writeOps,
        ]
        let json: [String: Any] = [
            "readOnly": true, "write": false, "delete": false, "writePaths": [],
            "maxReadBytes": 1_048_576, "maxWriteBytes": 1_048_576, "ops": Self.writeOps,
            "driveIds": ids, "driveCapabilities": shared,
        ]
        let data = try JSONSerialization.data(withJSONObject: ["id": "x", "ok": true, "capabilities": json])
        XCTAssertLessThan(data.count, 64_000)
        let caps = try JSONDecoder().decode(MountCapabilities.self, from: JSONSerialization.data(withJSONObject: json))
        try caps.validate()
        XCTAssertEqual(caps.drives?.count, 25)
        XCTAssertTrue(caps.allowsWrite("/\(ids[3])\(writePaths[5])/x.txt"))
        XCTAssertFalse(caps.allowsWrite("/\(ids[3])/elsewhere.txt"))
    }

    func testADriveRelativePathOfUpTo1024BytesStillWorksInsideADriveFolder() throws {
        let inner = "/" + String(repeating: "n", count: 1_019)
        XCTAssertEqual(inner.utf8.count, 1_020)
        let path = "/\(driveA)\(inner)"
        XCTAssertTrue(ItemPath.isCanonical(path))
        XCTAssertEqual(MultiDrive.split(path)?.path, inner)
        XCTAssertTrue(try capabilities().allowsWrite(path))
    }

    func testTrashIsPerDriveAndATrashedFileCarriesItsDrive() throws {
        let shared: [String: Any] = [
            "readOnly": false, "write": true, "delete": true, "writePaths": [], "trash": true,
            "maxReadBytes": 1_048_576, "maxWriteBytes": 1_048_576, "ops": Self.writeOps + ["trash", "restore"],
        ]
        let json: [String: Any] = [
            "readOnly": true, "write": false, "delete": false, "writePaths": [], "trash": true,
            "maxReadBytes": 1_048_576, "maxWriteBytes": 1_048_576, "ops": Self.writeOps + ["trash", "restore"],
            "driveIds": [driveA, driveB], "driveCapabilities": shared, "trashOffDriveIds": [driveB],
        ]
        let caps = try JSONDecoder().decode(MountCapabilities.self, from: JSONSerialization.data(withJSONObject: json))
        try caps.validate()
        XCTAssertTrue(caps.supportsTrash)
        XCTAssertTrue(caps.allowsTrashing("/\(driveA)/a.txt"))
        XCTAssertTrue(caps.allowsRestoring("/\(driveA)/a.txt"))
        XCTAssertFalse(caps.allowsTrashing("/\(driveB)/a.txt"), "Trash stays off for a drive whose probe failed")
        XCTAssertFalse(caps.allowsRestoring("/\(driveB)/a.txt"))
        XCTAssertTrue(caps.allowsDelete("/\(driveB)/a.txt"))
        XCTAssertFalse(caps.allowsTrashing("/\(driveA)"))

        let trashed = FileProviderItem(
            path: "/\(driveA)/docs/a.txt",
            entry: BridgeEntry(name: "a.txt", kind: "file", size: 1, mtimeMs: 1, versionId: version1, fileId: fileId),
            capabilities: caps,
            trashed: true
        )
        XCTAssertEqual(trashed.itemIdentifier.rawValue, "f:\(driveA):\(fileId)")
        XCTAssertEqual(trashed.parentItemIdentifier, .trashContainer)
    }

    func testTheRootAndReadOnlyDriveFoldersAdvertiseNoWritesAndAreNotWritableOnDisk() throws {
        let caps = try capabilities()
        let writes: NSFileProviderItemCapabilities = [
            .allowsWriting, .allowsDeleting, .allowsRenaming, .allowsReparenting, .allowsTrashing,
        ]
        let root = FileProviderItem.root(displayName: MultiDrive.displayName, capabilities: caps)
        XCTAssertTrue(root.capabilities.isDisjoint(with: writes))
        XCTAssertTrue(root.capabilities.contains(.allowsContentEnumerating))
        XCTAssertFalse(root.fileSystemFlags.contains(.userWritable))
        XCTAssertTrue(root.fileSystemFlags.contains([.userReadable, .userExecutable]))
        XCTAssertGreaterThan(root.contentModificationDate!.timeIntervalSince1970, 1_000_000_000)

        let readOnlyDrive = FileProviderItem(
            path: "/\(driveB)",
            entry: BridgeEntry(name: "Notes", kind: "directory", size: 0, mtimeMs: 1, versionId: nil, driveId: driveB),
            capabilities: caps
        )
        XCTAssertTrue(readOnlyDrive.capabilities.isDisjoint(with: writes))
        XCTAssertFalse(readOnlyDrive.fileSystemFlags.contains(.userWritable))
        let readOnlyFile = FileProviderItem(
            path: "/\(driveB)/a.txt",
            entry: BridgeEntry(name: "a.txt", kind: "file", size: 1, mtimeMs: 1, versionId: version1, fileId: fileId),
            capabilities: caps
        )
        XCTAssertFalse(readOnlyFile.fileSystemFlags.contains(.userWritable))

        let writableDrive = FileProviderItem(
            path: "/\(driveA)",
            entry: BridgeEntry(name: "A", kind: "directory", size: 0, mtimeMs: 1, versionId: nil, driveId: driveA),
            capabilities: caps
        )
        XCTAssertTrue(writableDrive.fileSystemFlags.contains(.userWritable))
        XCTAssertFalse(writableDrive.capabilities.contains(.allowsDeleting))

        // One drive per location: a writable root takes new files but is never deleted or renamed.
        let single = try XCTUnwrap(caps.drives?[driveA])
        let singleRoot = FileProviderItem.root(displayName: "Agent Drive", capabilities: single)
        XCTAssertTrue(singleRoot.capabilities.contains(.allowsWriting))
        XCTAssertTrue(singleRoot.capabilities.isDisjoint(with: [.allowsDeleting, .allowsRenaming, .allowsReparenting]))
        let readOnlyRoot = FileProviderItem.root(displayName: "Agent Drive", capabilities: try XCTUnwrap(caps.drives?[driveB]))
        XCTAssertTrue(readOnlyRoot.capabilities.isDisjoint(with: writes))
        XCTAssertFalse(readOnlyRoot.fileSystemFlags.contains(.userWritable))
    }

    func testARefusedWriteIsNotPresentedAsASignInProblem() {
        let refused = providerError(BridgeClientError.notPermitted, context: .mutation)
        XCTAssertEqual(refused.domain, NSFileProviderErrorDomain)
        XCTAssertEqual(refused.code, NSFileProviderError.cannotSynchronize.rawValue)
        XCTAssertNotEqual(refused.code, NSFileProviderError.notAuthenticated.rawValue)
        XCTAssertEqual(refused.localizedDescription, MultiDrive.notPermittedMessage)
        // A credential the CLI bridge rejects (HTTP 401/403) still asks for attention to sign-in.
        XCTAssertEqual(providerError(BridgeClientError.rejected).code, NSFileProviderError.notAuthenticated.rawValue)
    }

    // MARK: Capability refresh

    func testCapabilitiesExpireSoNewDrivesBecomeWritableWithoutARemount() async throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let calls = ThreadSafeBox(0)
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            calls.modify { $0 += 1 }
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!,
                json: ["id": sent["id"] as! String, "ok": true, "capabilities": self.capabilitiesJSON()]
            )
        }
        let store = try ConnectionStore(directory: dir)
        let connection = try MountConnection(driveId: MultiDrive.connectionKey, port: 41100, token: "token")
        let session = try store.startSession(try MountDescriptor(connection: connection, sessionId: sessionId))
        defer { try? session.close() }
        let clock = ThreadSafeBox(Date(timeIntervalSince1970: 0))
        let state = ProviderConnectionState(
            loadDescriptor: { try store.load(driveId: MultiDrive.connectionKey) },
            session: LifecycleStubURLProtocol.makeSession(),
            capabilityLifetime: 60,
            now: { clock.value }
        )
        _ = try await state.activeSession()
        _ = try await state.activeSession()
        XCTAssertEqual(calls.value, 1)
        clock.set(Date(timeIntervalSince1970: 61))
        _ = try await state.activeSession()
        XCTAssertEqual(calls.value, 2)
    }

    // MARK: Helpers

    private func tempDir() -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("ad-multi-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private func enumerateAllItems(_ enumerator: NSFileProviderEnumerator) async throws -> [FileProviderItem] {
        var collected: [FileProviderItem] = []
        var nextPage: NSFileProviderPage? = NSFileProviderPage.initialPageSortedByName as NSFileProviderPage
        while let page = nextPage {
            let result = await withCheckedContinuation { continuation in
                enumerator.enumerateItems(for: CollectingEnumerationObserver(continuation: continuation), startingAt: page)
            }
            if let error = result.error { throw error }
            collected.append(contentsOf: result.items)
            nextPage = result.next
        }
        return collected
    }

    private func enumerateRootChanges(
        _ enumerator: NSFileProviderEnumerator,
        from anchor: NSFileProviderSyncAnchor
    ) async -> (updated: [FileProviderItem], deleted: [NSFileProviderItemIdentifier], nextAnchor: NSFileProviderSyncAnchor?, error: Error?) {
        await withCheckedContinuation { continuation in
            enumerator.enumerateChanges!(for: CollectingChangeObserver(continuation: continuation), from: anchor)
        }
    }
}
