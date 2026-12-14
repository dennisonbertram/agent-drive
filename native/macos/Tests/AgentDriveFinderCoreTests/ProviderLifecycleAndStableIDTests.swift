import Darwin
import FileProvider
import Foundation
import XCTest
@testable import AgentDriveFinderCore

final class ProviderLifecycleAndStableIDTests: XCTestCase {
    private let driveId = "d1ed8a9e-82e0-4f68-900e-50737a5a6b40"
    private let fileIdA = "11111111-1111-4111-8111-111111111111"
    private let version1 = "22222222-2222-4222-8222-222222222222"
    private let version2 = "33333333-3333-4333-8333-333333333333"
    private let session1Id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    private let session2Id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

    private static func fullCapabilitiesJSON() -> [String: Any] {
        [
            "readOnly": false,
            "write": true,
            "delete": true,
            "writePaths": [],
            "maxReadBytes": 1_048_576,
            "maxWriteBytes": 1_048_576,
            "ops": [
                "list", "stat", "read", "openWrite", "write", "truncate",
                "finalizeWrite", "flushStatus", "closeWrite", "mkdir",
                "unlink", "rmdir", "rename",
            ],
        ]
    }

    override func tearDown() {
        LifecycleStubURLProtocol.handler = nil
        super.tearDown()
    }

    // MARK: - 1. Connection & Capability State Actor

    func testConnectionStateRecoversFromFirstCapabilityFailureAndHelperRestart() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)

        let conn1 = try MountConnection(driveId: driveId, port: 41001, token: "token-1")
        let desc1 = try MountDescriptor(connection: conn1, sessionId: session1Id)
        let session1 = try store.startSession(desc1)

        let capabilityCalls = ThreadSafeBox<[String]>([])
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let auth = request.value(forHTTPHeaderField: "Authorization") ?? ""
            if sent["op"] as? String == "capabilities" {
                let count = capabilityCalls.modify { list -> Int in
                    list.append(auth)
                    return list.count
                }
                // First capability call fails; second succeeds.
                if count == 1 {
                    throw URLError(.cannotConnectToHost)
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            }
            // Simulate helper restart rejecting old token on stat.
            if auth == "Bearer token-1", sent["op"] as? String == "stat" {
                return (
                    HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!,
                    Data()
                )
            }
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!,
                json: [
                    "id": id,
                    "ok": true,
                    "entry": [
                        "name": "a.txt",
                        "kind": "file",
                        "size": 5,
                        "mtimeMs": 1_700_000_000_000,
                        "versionId": self.version1,
                        "fileId": self.fileIdA,
                    ],
                ]
            )
        }

        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )

        // First capability fetch fails and is evicted (not cached).
        do {
            _ = try await state.activeSession()
            XCTFail("Expected first capability fetch to fail")
        } catch let error as BridgeClientError {
            XCTAssertEqual(error, .unavailable)
        }
        let cachedAfterFailure = await state.currentCachedCapabilities
        XCTAssertNil(cachedAfterFailure)

        // Second capability fetch succeeds and caches for session 1.
        let active1 = try await state.activeSession()
        XCTAssertEqual(active1.descriptor.sessionId, session1Id)
        let active1Cached = try await state.activeSession()
        XCTAssertEqual(active1Cached.descriptor.sessionId, session1Id)
        XCTAssertEqual(capabilityCalls.value, ["Bearer token-1", "Bearer token-1"])

        // Helper restarts with a new port, token, and sessionId.
        try session1.close()
        let conn2 = try MountConnection(driveId: driveId, port: 41002, token: "token-2")
        let desc2 = try MountDescriptor(connection: conn2, sessionId: session2Id)
        let session2 = try store.startSession(desc2)
        defer { try? session2.close() }

        // Next operation automatically reloads descriptor and fetches fresh capabilities.
        let entry = try await state.withSession { session in
            try await session.bridge.stat(path: "/a.txt")
        }
        XCTAssertEqual(entry.stableFileId, fileIdA)
        let currentDesc = await state.currentDescriptor
        XCTAssertEqual(currentDesc?.sessionId, session2Id)
        XCTAssertEqual(capabilityCalls.value, ["Bearer token-1", "Bearer token-1", "Bearer token-2"])
    }

    func testInvalidateCancelsInFlightCapabilityFetchWithoutStalePublication() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41003, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let entered = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            entered.signal()
            _ = release.wait(timeout: .now() + 2)
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!,
                json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
            )
        }

        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )

        let fetchTask = Task {
            try await state.activeSession()
        }
        XCTAssertEqual(entered.wait(timeout: .now() + 2), .success)

        await state.invalidate()
        release.signal()

        do {
            _ = try await fetchTask.value
            XCTFail("Expected invalidated fetch to fail")
        } catch {
            // Either CancellationError or BridgeClientError.unavailable is expected.
            XCTAssertTrue(error is CancellationError || (error as? BridgeClientError) == .unavailable)
        }
        let invalidated = await state.isInvalidated
        let cached = await state.currentCachedCapabilities
        XCTAssertTrue(invalidated)
        XCTAssertNil(cached, "Late callback after invalidate must not publish capabilities")
    }

    // MARK: - 2. Stable File Provider IDs, Rename/Reparent, Restart, and Legacy Transition

    func testStableFileIdPreservedAcrossRenameReparentAndExtensionRestart() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41004, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let fileState = ThreadSafeBox<(path: String, version: String)>((path: "/work/old.txt", version: version1))
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            switch op {
            case "capabilities":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            case "list":
                let listPath = sent["path"] as? String
                let current = fileState.value
                var entries: [[String: Any]] = []
                if listPath == "/" {
                    entries.append(["name": "work", "kind": "directory", "size": 0, "mtimeMs": 10])
                    entries.append(["name": "archive", "kind": "directory", "size": 0, "mtimeMs": 10])
                } else if listPath == ItemPath.parentPath(for: current.path) {
                    entries.append([
                        "name": (current.path as NSString).lastPathComponent,
                        "kind": "file",
                        "size": 12,
                        "mtimeMs": 20,
                        "versionId": current.version,
                        "fileId": self.fileIdA,
                    ])
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "entries": entries, "nextCursor": NSNull()]
                )
            case "stat":
                let path = sent["path"] as? String
                let current = fileState.value
                if path == current.path {
                    return try LifecycleStubURLProtocol.jsonResponse(
                        url: request.url!,
                        json: [
                            "id": id,
                            "ok": true,
                            "entry": [
                                "name": (current.path as NSString).lastPathComponent,
                                "kind": "file",
                                "size": 12,
                                "mtimeMs": 20,
                                "versionId": current.version,
                                "fileId": self.fileIdA,
                            ],
                        ]
                    )
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": false, "errno": "ENOENT"]
                )
            case "rename":
                let dest = try XCTUnwrap(sent["destinationPath"] as? String)
                fileState.set((path: dest, version: self.version2))
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": true,
                        "entry": ["id": self.fileIdA, "path": dest, "versionId": self.version2],
                    ]
                )
            default:
                throw BridgeClientError.malformedResponse
            }
        }

        let indexURL = dir.appendingPathComponent("item-index-\(driveId).json")
        let state1 = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let identity1 = ItemIdentityStore(storageURL: indexURL)
        let core1 = ProviderCore(
            connectionState: state1,
            identityStore: identity1,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir }
        )

        // Enumerate /work to discover /work/old.txt with stable fileId.
        let workDirId = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/work"))
        let enumerator = try core1.enumerator(for: workDirId)
        let initialItems = try await enumerateAll(enumerator)
        XCTAssertEqual(initialItems.count, 1)
        let originalItem = try XCTUnwrap(initialItems.first)
        XCTAssertEqual(originalItem.itemIdentifier.rawValue, "f:\(fileIdA)")
        XCTAssertEqual(originalItem.parentItemIdentifier, workDirId)
        XCTAssertTrue(originalItem.capabilities.contains(.allowsRenaming))
        XCTAssertTrue(originalItem.capabilities.contains(.allowsReparenting))

        // Rename + reparent /work/old.txt -> /archive/renamed.txt.
        let archiveDirId = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/archive"))
        let (renamedItem, _) = try await core1.modifyItem(
            identifier: originalItem.itemIdentifier,
            parentIdentifier: archiveDirId,
            filename: "renamed.txt",
            baseVersion: originalItem.itemVersion,
            changedFields: [.filename, .parentItemIdentifier],
            contents: nil,
            progress: Progress(totalUnitCount: 1)
        )
        XCTAssertEqual(renamedItem.itemIdentifier, originalItem.itemIdentifier, "Identifier must stay stable across rename/reparent")
        XCTAssertEqual(renamedItem.parentItemIdentifier, archiveDirId)
        XCTAssertEqual(renamedItem.filename, "renamed.txt")

        // Simulate extension restart: fresh ProviderConnectionState + ItemIdentityStore reading persisted index.
        let state2 = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let identity2 = ItemIdentityStore(storageURL: indexURL)
        let core2 = ProviderCore(
            connectionState: state2,
            identityStore: identity2,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir }
        )
        let lookedUpAfterRestart = try await core2.item(for: originalItem.itemIdentifier)
        XCTAssertEqual(lookedUpAfterRestart.itemIdentifier, originalItem.itemIdentifier)
        XCTAssertEqual(lookedUpAfterRestart.filename, "renamed.txt")
        XCTAssertEqual(lookedUpAfterRestart.parentItemIdentifier, archiveDirId)

        // Simulate extension restart with NO persisted index (cold cache) — bounded BFS resolves stable ID!
        let identityCold = ItemIdentityStore(storageURL: nil)
        let coreCold = ProviderCore(
            connectionState: state2,
            identityStore: identityCold,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir }
        )
        let lookedUpCold = try await coreCold.item(for: originalItem.itemIdentifier)
        XCTAssertEqual(lookedUpCold.itemIdentifier, originalItem.itemIdentifier)
        XCTAssertEqual(lookedUpCold.filename, "renamed.txt")
    }

    func testLegacyPathIdentifierSignalsReenumerationAndNeverTreatsAsDifferentItem() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41005, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let sendFileId = ThreadSafeBox<Bool>(true)
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            if sent["op"] as? String == "capabilities" {
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            }
            var entry: [String: Any] = [
                "name": "doc.txt",
                "kind": "file",
                "size": 4,
                "mtimeMs": 100,
                "versionId": self.version1,
            ]
            if sendFileId.value {
                entry["fileId"] = self.fileIdA
            }
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!,
                json: ["id": id, "ok": true, "entry": entry]
            )
        }

        let legacySignals = ThreadSafeBox<Int>(0)
        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let identity = ItemIdentityStore(
            storageURL: nil,
            onLegacyIdentifierEncountered: { legacySignals.modify { $0 += 1 } }
        )
        let core = ProviderCore(
            connectionState: state,
            identityStore: identity,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir },
            onLegacyIdentifierEncountered: { legacySignals.modify { $0 += 1 } }
        )

        let legacyId = NSFileProviderItemIdentifier(ItemPath.identifier(for: "/doc.txt"))

        // When bridge provides stable fileId, legacy p: identifier triggers re-enumeration and returns ENOENT.
        do {
            _ = try await core.item(for: legacyId)
            XCTFail("Expected legacy identifier to force re-enumeration via ENOENT")
        } catch let error as BridgeClientError {
            XCTAssertEqual(error, .remote("ENOENT"))
        }
        XCTAssertEqual(legacySignals.value, 1)

        // When an older bridge omits fileId, compatibility window resolves item WITHOUT rename/reparent capabilities.
        sendFileId.set(false)
        let compatItem = try await core.item(for: legacyId)
        XCTAssertFalse(compatItem.capabilities.contains(.allowsRenaming))
        XCTAssertFalse(compatItem.capabilities.contains(.allowsReparenting))

        // Enforce gate in modifyItem: rename is rejected when no stable fileId exists.
        do {
            _ = try await core.modifyItem(
                identifier: legacyId,
                parentIdentifier: .rootContainer,
                filename: "doc-renamed.txt",
                baseVersion: compatItem.itemVersion,
                changedFields: [.filename],
                contents: nil,
                progress: Progress(totalUnitCount: 1)
            )
            XCTFail("Expected rename without stable fileId to be rejected")
        } catch let error as BridgeClientError {
            XCTAssertEqual(error, .notPermitted)
        }
    }

    // MARK: - 3. Coherent Enumeration Snapshots, Anchors, and Restart Recovery

    func testMultiPageEnumerationFailureDoesNotPublishPartialSnapshotOrAdvanceAnchor() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41006, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let failPage2 = ThreadSafeBox<Bool>(true)
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            if sent["op"] as? String == "capabilities" {
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            }
            let cursor = sent["cursor"] as? String
            if cursor == nil {
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": true,
                        "entries": [[
                            "name": "page1.txt",
                            "kind": "file",
                            "size": 1,
                            "mtimeMs": 1,
                            "versionId": self.version1,
                            "fileId": self.fileIdA,
                        ]],
                        "nextCursor": "cursor-2",
                    ]
                )
            }
            if failPage2.value {
                throw URLError(.networkConnectionLost)
            }
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!,
                json: [
                    "id": id,
                    "ok": true,
                    "entries": [[
                        "name": "page2.txt",
                        "kind": "file",
                        "size": 2,
                        "mtimeMs": 2,
                        "versionId": self.version2,
                        "fileId": "44444444-4444-4444-8444-444444444444",
                    ]],
                    "nextCursor": NSNull(),
                ]
            )
        }

        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let enumerator = ProviderDirectoryEnumerator(
            path: "/",
            connectionState: state,
            identityStore: ItemIdentityStore()
        )
        let initialAnchor = enumerator.currentPublishedAnchorData
        XCTAssertNotEqual(initialAnchor, ProviderEnumerationState.initialSyncAnchor)

        // Page 1 succeeds, page 2 fails: the anchor stays.
        do {
            _ = try await enumerateAll(enumerator)
            XCTFail("Expected page 2 failure")
        } catch {
            XCTAssertEqual(enumerator.currentPublishedAnchorData, initialAnchor, "Failed enumeration must not advance anchor")
        }

        // Now page 2 succeeds: the listing completes, the anchor read before it still holds.
        failPage2.set(false)
        let items = try await enumerateAll(enumerator)
        XCTAssertEqual(items.count, 2)
        let publishedAnchor = enumerator.currentPublishedAnchorData
        XCTAssertEqual(publishedAnchor, initialAnchor)
        let unchanged = await enumerateChanges(enumerator, from: NSFileProviderSyncAnchor(rawValue: initialAnchor))
        XCTAssertNil(unchanged.error)
        XCTAssertEqual(unchanged.nextAnchor?.rawValue, initialAnchor)

        // Simulate restart: new enumerator receives old anchor -> returns syncAnchorExpired (-1002),
        // then recovers via full enumeration.
        let restartedEnumerator = ProviderDirectoryEnumerator(
            path: "/",
            connectionState: state,
            identityStore: ItemIdentityStore()
        )
        let changeResult = await enumerateChanges(
            restartedEnumerator,
            from: NSFileProviderSyncAnchor(rawValue: publishedAnchor)
        )
        XCTAssertEqual((changeResult.error as NSError?)?.domain, NSFileProviderErrorDomain)
        XCTAssertEqual((changeResult.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)

        let recoveredItems = try await enumerateAll(restartedEnumerator)
        XCTAssertEqual(recoveredItems.count, 2)
        let recoveredAnchor = restartedEnumerator.currentPublishedAnchorData
        let followUpChanges = await enumerateChanges(
            restartedEnumerator,
            from: NSFileProviderSyncAnchor(rawValue: recoveredAnchor)
        )
        XCTAssertNil(followUpChanges.error)
    }

    // MARK: - 3b. Paged listings across recreated enumerators and short page tokens

    /// A folder served page by page like the bridge: `pages[cursor]` (the first page under "")
    /// gives the entry indexes and the next cursor. Unknown cursors fail with `EINVAL`.
    private final class PagedFolderStub: @unchecked Sendable {
        let pages: [String: (range: Range<Int>, next: String?)]
        let removed = ThreadSafeBox<Set<Int>>([])
        /// Like a file still being written, every listing stamps entries with a new time.
        let freshTimes = ThreadSafeBox(false)
        /// Entries hidden in one folder only, by the path the bridge is asked to list.
        let removedByPath = ThreadSafeBox<[String: Set<Int>]>([:])
        /// The cursor of every list call ("" for the first page).
        let calls = ThreadSafeBox<[String]>([])
        /// Cursors whose next call fails once with this errno.
        let failOnce = ThreadSafeBox<[String: String]>([:])
        /// Holds the next list call until released: before it reads the folder, or after.
        let gate = ThreadSafeBox<(entered: DispatchSemaphore, release: DispatchSemaphore, afterRead: Bool)?>(nil)
        let trash: Bool

        /// Arms the gate; returns (entered, release).
        func holdNextList(afterRead: Bool) -> (entered: DispatchSemaphore, release: DispatchSemaphore) {
            let pair = (entered: DispatchSemaphore(value: 0), release: DispatchSemaphore(value: 0))
            gate.set((pair.entered, pair.release, afterRead))
            return pair
        }

        init(pages: [String: (range: Range<Int>, next: String?)], trash: Bool = false) {
            self.pages = pages
            self.trash = trash
        }

        static func fileId(_ index: Int) -> String {
            String(format: "00000000-0000-4000-8000-%012d", index)
        }
    }

    private func installPagedFolder(_ stub: PagedFolderStub) {
        let version = version1
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = sent["op"] as? String
            if op == "capabilities" {
                var capabilities = Self.fullCapabilitiesJSON()
                if stub.trash {
                    capabilities["trash"] = true
                    capabilities["ops"] = (capabilities["ops"] as! [String]) + ["trash", "restore"]
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": true, "capabilities": capabilities]
                )
            }
            let cursor = sent["cursor"] as? String ?? ""
            stub.calls.modify { $0.append(cursor) }
            if let errno = stub.failOnce.modify({ $0.removeValue(forKey: cursor) }) {
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": false, "errno": errno]
                )
            }
            guard let page = stub.pages[cursor] else {
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": false, "errno": "EINVAL"]
                )
            }
            let gate = stub.gate.modify { held -> (entered: DispatchSemaphore, release: DispatchSemaphore, afterRead: Bool)? in
                defer { held = nil }
                return held
            }
            if let gate, !gate.afterRead {
                gate.entered.signal()
                _ = gate.release.wait(timeout: .now() + 10)
            }
            // Paths compare by bytes: `café` composed and decomposed are different folders.
            let listed = Data((sent["path"] as? String ?? "").utf8)
            let removed = stub.removed.value.union(
                stub.removedByPath.value.first { Data($0.key.utf8) == listed }?.value ?? []
            )
            let entries = page.range.filter { !removed.contains($0) }.map { index -> [String: Any] in
                var entry: [String: Any] = [
                    "name": "file-\(index).png", "kind": "file", "size": index,
                    "mtimeMs": stub.freshTimes.value ? Int(Date().timeIntervalSince1970 * 1_000_000) : 1,
                    "versionId": version, "fileId": PagedFolderStub.fileId(index),
                ]
                if op == "trash" { entry["path"] = "/assets/file-\(index).png" }
                return entry
            }
            if let gate, gate.afterRead {
                gate.entered.signal()
                _ = gate.release.wait(timeout: .now() + 10)
            }
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!,
                json: ["id": id, "ok": true, "entries": entries, "nextCursor": page.next ?? NSNull()]
            )
        }
    }

    /// 56 files served 50 per page, like the API.
    private static let twoPages: [String: (range: Range<Int>, next: String?)] = [
        "": (0..<50, "page-2"),
        "page-2": (50..<56, nil),
    ]

    private func withPagedMount(
        port: Int,
        _ stub: PagedFolderStub,
        _ body: (ProviderConnectionState) async throws -> Void
    ) async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: port, token: "token-1")
        let mountSession = try store.startSession(try MountDescriptor(connection: conn, sessionId: session1Id))
        defer { try? mountSession.close() }
        installPagedFolder(stub)
        LifecycleStubURLProtocol.answersConcurrently = true
        defer { LifecycleStubURLProtocol.answersConcurrently = false }
        try await body(ProviderConnectionState(store: store, driveId: driveId, session: LifecycleStubURLProtocol.makeSession()))
    }

    private func enumeratePage(
        _ enumerator: NSFileProviderEnumerator,
        _ page: NSFileProviderPage
    ) async -> (items: [FileProviderItem], next: NSFileProviderPage?, error: Error?) {
        await withCheckedContinuation { continuation in
            enumerator.enumerateItems(for: CollectingEnumerationObserver(continuation: continuation), startingAt: page)
        }
    }

    private func syncAnchor(_ enumerator: NSFileProviderEnumerator) async -> NSFileProviderSyncAnchor {
        await withCheckedContinuation { continuation in
            enumerator.currentSyncAnchor! { continuation.resume(returning: $0!) }
        }
    }

    private static let firstPage = NSFileProviderPage.initialPageSortedByName as NSFileProviderPage

    private func assertPageExpired(_ error: Error?, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual((error as NSError?)?.domain, NSFileProviderErrorDomain, file: file, line: line)
        XCTAssertEqual((error as NSError?)?.code, NSFileProviderError.pageExpired.rawValue, file: file, line: line)
    }

    private func makeCore(_ state: ProviderConnectionState, maxPages: Int = ProviderEnumerationState.defaultMaxPages) -> ProviderCore {
        ProviderCore(
            connectionState: state,
            identityStore: ItemIdentityStore(),
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { FileManager.default.temporaryDirectory },
            maxPages: maxPages
        )
    }

    private func firstPageToken(_ enumerator: NSFileProviderEnumerator) async throws -> NSFileProviderPage {
        let page = await enumeratePage(enumerator, Self.firstPage)
        return try XCTUnwrap(page.next)
    }

    private func folder(_ path: String) -> NSFileProviderItemIdentifier {
        NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: path))
    }

    /// macOS asks a new enumerator for page 2. It is served, and the listing that started at page
    /// 1 on the first enumerator completes: a scan of the unchanged folder does not expire.
    func testRecreatedEnumeratorServesPage2AndCompletesTheListing() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41016, stub) { state in
            let core = makeCore(state)
            let first = try core.enumerator(for: folder("/assets"))
            let page1 = await enumeratePage(first, Self.firstPage)
            XCTAssertEqual(page1.items.count, 50)
            first.invalidate()

            let recreated = try core.enumerator(for: folder("/assets"))
            let page2 = await enumeratePage(recreated, try XCTUnwrap(page1.next))
            XCTAssertNil(page2.error, "page 2 on a recreated enumerator must not expire")
            XCTAssertEqual(page2.items.count, 6)
            XCTAssertNil(page2.next)
            XCTAssertEqual(stub.calls.value, ["", "page-2"])
            // The listing that started on `first` completed on `recreated`: it counts.
            let anchor = await syncAnchor(recreated)
            let scan = await enumerateChanges(recreated, from: anchor)
            XCTAssertNil(scan.error)
        }
    }

    /// Finder keeps page tokens of at most 500 bytes; the API cursor can be far longer.
    func testLongBridgeCursorIsNeverHandedToFinder() async throws {
        let longCursor = String(repeating: "c", count: 3_000)
        let stub = PagedFolderStub(pages: ["": (0..<50, longCursor), longCursor: (50..<56, nil)])
        try await withPagedMount(port: 41020, stub) { state in
            let enumerator = try makeCore(state).enumerator(for: folder("/assets"))
            let page1 = await enumeratePage(enumerator, Self.firstPage)
            let token = try XCTUnwrap(page1.next)
            XCTAssertLessThanOrEqual(token.rawValue.count, 500)
            let page2 = await enumeratePage(enumerator, token)
            XCTAssertNil(page2.error)
            XCTAssertEqual(page2.items.count, 6)
            XCTAssertEqual(stub.calls.value, ["", longCursor])
        }
    }

    /// A token belongs to one folder; folders compare by their bytes, so `café` written with a
    /// composed `é` and with `e` + combining accent are different folders.
    func testPageTokenFromAnotherFolderIsRefused() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41026, stub) { state in
            let core = makeCore(state)
            let composed = try core.enumerator(for: folder("/caf\u{e9}"))
            let token = try await firstPageToken(composed)
            for other in ["/cafe\u{301}", "/assets"] {
                let result = await enumeratePage(try core.enumerator(for: folder(other)), token)
                assertPageExpired(result.error)
            }
            XCTAssertEqual(stub.calls.value, [""])
            let page2 = await enumeratePage(try core.enumerator(for: folder("/caf\u{e9}")), token)
            XCTAssertNil(page2.error)
            XCTAssertEqual(page2.items.count, 6)
        }
    }

    /// A second request for a page gets the first answer again, without asking the bridge.
    func testDuplicateRequestReplaysTheFirstAnswer() async throws {
        let stub = PagedFolderStub(pages: ["": (0..<50, "c2"), "c2": (50..<100, "c3"), "c3": (100..<106, nil)])
        try await withPagedMount(port: 41021, stub) { state in
            let enumerator = try makeCore(state).enumerator(for: folder("/assets"))
            let page2Token = try await firstPageToken(enumerator)
            let page2 = await enumeratePage(enumerator, page2Token)
            let replay = await enumeratePage(enumerator, page2Token)
            XCTAssertNil(replay.error)
            XCTAssertEqual(replay.items.map(\.itemIdentifier), page2.items.map(\.itemIdentifier))
            XCTAssertEqual(replay.next, page2.next)
            XCTAssertEqual(stub.calls.value, ["", "c2"])

            let page3 = await enumeratePage(enumerator, try XCTUnwrap(page2.next))
            XCTAssertNil(page3.error)
            XCTAssertNil(page3.next)
        }
    }

    /// A failed page does not end the listing: asking again continues it.
    func testFailedPageDoesNotEndTheListing() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41027, stub) { state in
            let enumerator = try makeCore(state).enumerator(for: folder("/assets"))
            let token = try await firstPageToken(enumerator)
            stub.failOnce.set(["page-2": "EIO"])
            let failed = await enumeratePage(enumerator, token)
            XCTAssertNotNil(failed.error)
            let retried = await enumeratePage(enumerator, token)
            XCTAssertNil(retried.error, "a failure must not clear the live listing")
            XCTAssertEqual(retried.items.count, 6)
        }
    }

    /// A finished listing releases its tokens: asking for one of its pages again expires.
    func testFinishedListingReleasesItsTokens() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41028, stub) { state in
            let table = PageTokenTable()
            let enumerator = ProviderDirectoryEnumerator(
                path: "/assets", connectionState: state, identityStore: ItemIdentityStore(), pageTokens: table
            )
            let token = try await firstPageToken(enumerator)
            XCTAssertEqual(table.tokenCount, 1)
            _ = await enumeratePage(enumerator, token)
            XCTAssertEqual(table.tokenCount, 0)
            assertPageExpired(await enumeratePage(enumerator, token).error)
            XCTAssertEqual(stub.calls.value, ["", "page-2"])
        }
    }

    /// Under load, answered tokens and old listings go first; the newest listing keeps its page.
    func testEvictionKeepsTheNewestListingsNextPage() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41029, stub) { state in
            let table = PageTokenTable(maxTokens: 2, maxListings: 2)
            let make = {
                ProviderDirectoryEnumerator(
                    path: "/assets", connectionState: state, identityStore: ItemIdentityStore(), pageTokens: table
                )
            }
            var tokens: [NSFileProviderPage] = []
            for _ in 0..<3 {
                tokens.append(try await firstPageToken(make()))
            }
            XCTAssertLessThanOrEqual(table.tokenCount, 2)
            assertPageExpired(await enumeratePage(make(), tokens[0]).error)
            let newest = await enumeratePage(make(), tokens[2])
            XCTAssertNil(newest.error)
            XCTAssertEqual(newest.items.count, 6)
        }
    }

    func testInvalidOrUnknownPageTokenExpiresWithoutBridgeCalls() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41018, stub) { state in
            let enumerator = try makeCore(state).enumerator(for: folder("/assets"))
            // Not a page token (not UTF-8, empty, too long), or a token this extension never issued.
            for raw in [Data([0xff, 0xfe]), Data(), Data(repeating: 0x61, count: 4_097), Data("page-2".utf8)] {
                let result = await enumeratePage(enumerator, NSFileProviderPage(rawValue: raw))
                assertPageExpired(result.error)
                XCTAssertTrue(result.items.isEmpty)
            }
            XCTAssertEqual(stub.calls.value, [])
        }
    }

    /// Page count and cursor history stay with the listing: a two-cursor cycle is caught even
    /// when every page goes to a new enumerator.
    func testCursorCycleAcrossRecreatedEnumeratorsFailsWithBoundedCalls() async throws {
        let stub = PagedFolderStub(pages: ["": (0..<1, "c1"), "c1": (1..<2, "c2"), "c2": (2..<3, "c1")])
        try await withPagedMount(port: 41024, stub) { state in
            let core = makeCore(state)
            var page: NSFileProviderPage? = Self.firstPage
            var error: Error?
            for _ in 0..<10 {
                guard let current = page else { break }
                let enumerator = try core.enumerator(for: folder("/assets"))
                let result = await enumeratePage(enumerator, current)
                enumerator.invalidate()
                page = result.next
                error = result.error
                if error != nil { break }
            }
            XCTAssertNotNil(error)
            XCTAssertEqual(stub.calls.value, ["", "c1", "c2"])
        }
    }

    /// The page limit also holds across enumerators.
    func testPageLimitHoldsAcrossRecreatedEnumerators() async throws {
        var pages: [String: (range: Range<Int>, next: String?)] = ["": (0..<1, "p1")]
        for index in 1..<20 { pages["p\(index)"] = (index..<(index + 1), "p\(index + 1)") }
        let stub = PagedFolderStub(pages: pages)
        try await withPagedMount(port: 41025, stub) { state in
            let core = makeCore(state, maxPages: 4)
            var page: NSFileProviderPage? = Self.firstPage
            var error: Error?
            for _ in 0..<20 {
                guard let current = page else { break }
                let result = await enumeratePage(try core.enumerator(for: folder("/assets")), current)
                page = result.next
                error = result.error
                if error != nil { break }
            }
            XCTAssertNotNil(error)
            XCTAssertEqual(stub.calls.value.count, 4)
        }
    }

    /// The bridge forgets Trash cursors; a stale one must expire the page so Finder restarts.
    func testExpiredTrashCursorExpiresThePage() async throws {
        let stub = PagedFolderStub(pages: ["": (0..<2, "t-2")], trash: true)
        try await withPagedMount(port: 41022, stub) { state in
            let trash = try makeCore(state).enumerator(for: .trashContainer)
            let page1 = await enumeratePage(trash, Self.firstPage)
            XCTAssertNil(page1.error)
            stub.failOnce.set(["t-2": "ESTALE"])
            let page2 = await enumeratePage(trash, try XCTUnwrap(page1.next))
            assertPageExpired(page2.error)
        }
    }

    // MARK: - 3c. Sync anchors: expire on change (issue #222)

    private static func isAnchorExpired(_ error: Error?) -> Bool {
        (error as NSError?)?.domain == NSFileProviderErrorDomain
            && (error as NSError?)?.code == NSFileProviderError.syncAnchorExpired.rawValue
    }

    /// A change scan never tells Finder about an item: only Finder's own full re-list does.
    private func assertReportsNothing(
        _ scan: (updated: [FileProviderItem], deleted: [NSFileProviderItemIdentifier], nextAnchor: NSFileProviderSyncAnchor?, error: Error?),
        file: StaticString = #filePath, line: UInt = #line
    ) {
        XCTAssertEqual(scan.updated.count, 0, "a scan reported updates", file: file, line: line)
        XCTAssertEqual(scan.deleted.count, 0, "a scan reported deletions", file: file, line: line)
    }

    /// What fileproviderd does (NSFileProviderEnumerating.h): read the anchor, list every page,
    /// then scan changes from the anchor it read BEFORE the listing. On an expired anchor it lists
    /// again and retries (capped here at 5). Enumerators take turns. Returns the expiry count.
    private func runFinderCycles(
        _ enumerators: [NSFileProviderEnumerator],
        rounds: Int,
        file: StaticString = #filePath, line: UInt = #line
    ) async throws -> Int {
        var expiries = 0
        for _ in 0..<rounds {
            for enumerator in enumerators {
                for _ in 0..<5 {
                    let anchor = await syncAnchor(enumerator)
                    _ = try await enumerateAll(enumerator)
                    let scan = await enumerateChanges(enumerator, from: anchor)
                    assertReportsNothing(scan, file: file, line: line)
                    if Self.isAnchorExpired(scan.error) {
                        expiries += 1
                        continue
                    }
                    XCTAssertNil(scan.error, file: file, line: line)
                    XCTAssertEqual(scan.nextAnchor?.rawValue, anchor.rawValue, file: file, line: line)
                    break
                }
            }
        }
        return expiries
    }

    /// Finder-style cycles that must not expire at all.
    private func assertConverges(
        _ enumerators: [NSFileProviderEnumerator], rounds: Int,
        file: StaticString = #filePath, line: UInt = #line
    ) async throws {
        let expiries = try await runFinderCycles(enumerators, rounds: rounds, file: file, line: line)
        XCTAssertEqual(expiries, 0, "expected no expiries", file: file, line: line)
    }

    /// The real-Mac storm: every scan after a listing expired, Finder listed again, and so on
    /// (6,300 expiries in 4 minutes). Two live enumerators of /assets, 10 rounds, no change.
    func testListThenScanFromTheEarlierAnchorDoesNotExpireOnEitherEnumerator() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41040, stub) { state in
            let core = makeCore(state)
            let first = try core.enumerator(for: folder("/assets"))
            let second = try core.enumerator(for: folder("/assets"))
            let expiries = try await runFinderCycles([first, second], rounds: 10)
            XCTAssertEqual(expiries, 0, "a scan after a listing must not expire the anchor read before it")
            XCTAssertEqual(stub.calls.value.count, 10 * 2 * 4, "two pages listed and two scanned per cycle")
            // An anchor one enumerator issued holds on the other.
            let fromFirst = await syncAnchor(first)
            let crossed = await enumerateChanges(second, from: fromFirst)
            XCTAssertNil(crossed.error)
            XCTAssertLessThanOrEqual(fromFirst.rawValue.count, 500)
        }
    }

    /// A change between the listing and the scan expires exactly once; Finder's re-list converges.
    func testAChangeExpiresOnceAndFindersRelistConverges() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41041, stub) { state in
            let enumerator = try makeCore(state).enumerator(for: folder("/assets"))
            let anchor = await syncAnchor(enumerator)
            _ = try await enumerateAll(enumerator)
            stub.removed.set([3])  // deleted elsewhere
            let scan = await enumerateChanges(enumerator, from: anchor)
            XCTAssertTrue(Self.isAnchorExpired(scan.error))
            assertReportsNothing(scan)
            let again = await enumerateChanges(enumerator, from: anchor)
            XCTAssertTrue(Self.isAnchorExpired(again.error), "the old anchor stays expired")
            try await assertConverges([enumerator], rounds: 3)
            let fresh = await syncAnchor(enumerator)
            XCTAssertNotEqual(fresh.rawValue, anchor.rawValue)
        }
    }

    /// A remote deletion in a folder Finder is in sync with: one expiry, then the re-list
    /// (which removes the file on Finder's side) converges. No scan reports a deletion.
    func testRemoteDeletionExpiresOnceThenConverges() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41042, stub) { state in
            let core = makeCore(state)
            let enumerator = try core.enumerator(for: folder("/assets"))
            try await assertConverges([enumerator], rounds: 1)
            let synced = await syncAnchor(enumerator)
            stub.removed.set([0, 55])
            let first = await enumerateChanges(enumerator, from: synced)
            XCTAssertTrue(Self.isAnchorExpired(first.error))
            assertReportsNothing(first)
            try await assertConverges([enumerator, try core.enumerator(for: folder("/assets"))], rounds: 3)
        }
    }

    /// A file that leaves /docs for the Trash: no scan of either reports a deletion; both converge.
    func testAFileMovedToTheTrashIsNeverDeletedByAScan() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages, trash: true)
        stub.removedByPath.set(["/docs": []])
        try await withPagedMount(port: 41043, stub) { state in
            let core = makeCore(state)
            let docs = try core.enumerator(for: folder("/docs"))
            let trash = try core.enumerator(for: .trashContainer)
            try await assertConverges([docs, trash], rounds: 1)
            let docsAnchor = await syncAnchor(docs)
            let trashAnchor = await syncAnchor(trash)
            stub.removedByPath.set(["/docs": [9]])  // file 9 left /docs; the Trash still lists it
            let docsScan = await enumerateChanges(docs, from: docsAnchor)
            let trashScan = await enumerateChanges(trash, from: trashAnchor)
            XCTAssertTrue(Self.isAnchorExpired(docsScan.error))
            XCTAssertNil(trashScan.error)
            assertReportsNothing(docsScan)
            assertReportsNothing(trashScan)
            try await assertConverges([docs, trash], rounds: 2)
        }
    }

    /// A move between two folders: both scans expire (no updates, no deletions), both converge.
    func testACrossFolderMoveExpiresBothFoldersAndConverges() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        stub.removedByPath.set(["/b": [4]])
        try await withPagedMount(port: 41044, stub) { state in
            let core = makeCore(state)
            let a = try core.enumerator(for: folder("/a"))
            let b = try core.enumerator(for: folder("/b"))
            try await assertConverges([a, b], rounds: 1)
            let anchorA = await syncAnchor(a)
            let anchorB = await syncAnchor(b)
            stub.removedByPath.set(["/a": [4]])  // file 4 moved from /a to /b
            for (enumerator, anchor) in [(a, anchorA), (b, anchorB)] {
                let scan = await enumerateChanges(enumerator, from: anchor)
                XCTAssertTrue(Self.isAnchorExpired(scan.error))
                assertReportsNothing(scan)
            }
            try await assertConverges([a, b], rounds: 2)
        }
    }

    /// `café` with a composed `é` and with `e` + combining accent are different folders: one's
    /// anchor expires on the other with no bridge call, and a change in one leaves the other alone.
    func testComposedAndDecomposedFoldersHaveSeparateEntries() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41045, stub) { state in
            let core = makeCore(state)
            let composed = try core.enumerator(for: folder("/caf\u{e9}"))
            let decomposed = try core.enumerator(for: folder("/cafe\u{301}"))
            try await assertConverges([composed, decomposed], rounds: 1)
            let composedAnchor = await syncAnchor(composed)
            let decomposedAnchor = await syncAnchor(decomposed)
            XCTAssertNotEqual(composedAnchor.rawValue, decomposedAnchor.rawValue)
            let calls = stub.calls.value.count
            let crossed = await enumerateChanges(decomposed, from: composedAnchor)
            XCTAssertTrue(Self.isAnchorExpired(crossed.error))
            XCTAssertEqual(stub.calls.value.count, calls, "an expired anchor costs no bridge call")
            stub.removedByPath.set(["/cafe\u{301}": [1]])
            let changed = await enumerateChanges(decomposed, from: decomposedAnchor)
            XCTAssertTrue(Self.isAnchorExpired(changed.error))
            let untouched = await enumerateChanges(composed, from: composedAnchor)
            XCTAssertNil(untouched.error)
        }
    }

    /// A listing that completes with a change while a scan is fetching: the scan expires instead
    /// of reporting, and the folder converges. Two concurrent scans of an unchanged folder both
    /// finish with the same anchor.
    func testListingDuringAScanAndConcurrentScans() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41046, stub) { state in
            let core = makeCore(state)
            let scanner = try core.enumerator(for: folder("/assets"))
            let lister = try core.enumerator(for: folder("/assets"))
            try await assertConverges([scanner], rounds: 1)
            let anchor = await syncAnchor(scanner)

            let first = Task { [scanner] in
                await withCheckedContinuation { continuation in
                    scanner.enumerateChanges(for: CollectingChangeObserver(continuation: continuation), from: anchor)
                }
            }
            let second = await enumerateChanges(lister, from: anchor)
            let firstResult = await first.value
            for result in [firstResult, second] {
                XCTAssertNil(result.error)
                XCTAssertEqual(result.nextAnchor?.rawValue, anchor.rawValue)
                assertReportsNothing(result)
            }

            let gate = stub.holdNextList(afterRead: true)
            let held = Task { [scanner] in
                await withCheckedContinuation { continuation in
                    scanner.enumerateChanges(for: CollectingChangeObserver(continuation: continuation), from: anchor)
                }
            }
            XCTAssertEqual(gate.entered.wait(timeout: .now() + 10), .success)
            stub.removed.set([2])
            _ = try await enumerateAll(lister)  // completes with the change: the generation moves
            gate.release.signal()
            let heldResult = await held.value
            XCTAssertTrue(Self.isAnchorExpired(heldResult.error))
            assertReportsNothing(heldResult)
            try await assertConverges([scanner, lister], rounds: 2)
        }
    }

    /// The bridge stamps a file still being written with the current time on every listing; that
    /// alone must not count as a change, or the expiry loop comes back.
    func testAFileStampedWithANewTimeOnEveryListingDoesNotExpire() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        stub.freshTimes.set(true)
        try await withPagedMount(port: 41052, stub) { state in
            let core = makeCore(state)
            try await assertConverges([try core.enumerator(for: folder("/assets")), try core.enumerator(for: folder("/assets"))], rounds: 3)
        }
    }

    /// A listing whose state this cache dropped (too many listings at once) cannot vouch for
    /// what Finder holds: the next scan expires once, then the folder converges.
    func testAListingWhoseStateWasDroppedExpiresOnceThenConverges() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41053, stub) { state in
            let cache = EnumerationStateCache(maxPendingListings: 1)
            let tokens = PageTokenTable()
            let make = {
                ProviderDirectoryEnumerator(
                    path: "/assets", connectionState: state, identityStore: ItemIdentityStore(),
                    stateCache: cache, pageTokens: tokens
                )
            }
            let enumerator = make()
            try await assertConverges([enumerator], rounds: 1)
            let anchor = await syncAnchor(enumerator)
            let first = try await firstPageToken(enumerator)
            _ = try await firstPageToken(make())   // a second listing pushes out the first one's state
            stub.removed.set([52])                  // the first listing's page 2 now differs
            let page2 = await enumeratePage(enumerator, first)
            XCTAssertNil(page2.error)
            stub.removed.set([])                    // and the folder goes back to what was recorded
            let scan = await enumerateChanges(enumerator, from: anchor)
            XCTAssertTrue(Self.isAnchorExpired(scan.error), "the dropped listing must not be trusted")
            try await assertConverges([enumerator], rounds: 2)
        }
    }

    /// A failed listing during a scan fails it with a retryable error and changes nothing.
    func testATransientFailureDuringAScanChangesNothing() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41047, stub) { state in
            let enumerator = try makeCore(state).enumerator(for: folder("/assets"))
            try await assertConverges([enumerator], rounds: 1)
            let anchor = await syncAnchor(enumerator)
            stub.failOnce.set(["page-2": "EIO"])
            let failed = await enumerateChanges(enumerator, from: anchor)
            XCTAssertNotNil(failed.error)
            XCTAssertFalse(Self.isAnchorExpired(failed.error), "a transient failure must not expire")
            let retried = await enumerateChanges(enumerator, from: anchor)
            XCTAssertNil(retried.error)
            XCTAssertEqual(retried.nextAnchor?.rawValue, anchor.rawValue)
        }
    }

    /// After a restart nothing the earlier process issued is accepted, including the literal
    /// `initial` anchor of older builds and 0.3.1's UUIDs. Each expires once, with no bridge call,
    /// and the listing Finder then runs gives an anchor that holds.
    func testAnchorFromAnEarlierProcessExpiresOnceThenHolds() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41048, stub) { state in
            let before = try makeCore(state).enumerator(for: folder("/assets"))
            try await assertConverges([before], rounds: 1)
            let old = await syncAnchor(before)
            let restarted = try makeCore(state).enumerator(for: folder("/assets"))
            let calls = stub.calls.value.count
            for stale in [old.rawValue, ProviderEnumerationState.initialSyncAnchor, Data(UUID().uuidString.utf8)] {
                let scan = await enumerateChanges(restarted, from: NSFileProviderSyncAnchor(rawValue: stale))
                XCTAssertTrue(Self.isAnchorExpired(scan.error))
            }
            XCTAssertEqual(stub.calls.value.count, calls, "an expired anchor costs no bridge call")
            try await assertConverges([restarted], rounds: 3)
        }
    }

    /// The folder cap evicts the least recently used folder; its anchor then expires once.
    func testEvictedFolderAnchorExpiresOnceThenHolds() async throws {
        let stub = PagedFolderStub(pages: Self.twoPages)
        try await withPagedMount(port: 41049, stub) { state in
            let cache = EnumerationStateCache(maxFolders: 2)
            let make = { (path: String) in
                ProviderDirectoryEnumerator(path: path, connectionState: state, identityStore: ItemIdentityStore(), stateCache: cache)
            }
            let evicted = make("/a")
            try await assertConverges([evicted], rounds: 1)
            let anchor = await syncAnchor(evicted)
            for path in ["/b", "/c"] { _ = await syncAnchor(make(path) as NSFileProviderEnumerator) }
            let stale = await enumerateChanges(evicted, from: anchor)
            XCTAssertTrue(Self.isAnchorExpired(stale.error))
            try await assertConverges([evicted], rounds: 3)
        }
    }

    /// A stable folder of more than 100,000 items: the folder's state is one digest, and listing
    /// then scanning finds it unchanged.
    func testAHugeStableFolderDoesNotExpire() async throws {
        var pages: [String: (range: Range<Int>, next: String?)] = [:]
        let pageSize = 300  // the bridge caps a list response at 64 KB
        for start in stride(from: 0, to: 100_001, by: pageSize) {
            let next = start + pageSize < 100_001 ? "p\(start + pageSize)" : nil
            pages[start == 0 ? "" : "p\(start)"] = (start..<min(start + pageSize, 100_001), next)
        }
        let stub = PagedFolderStub(pages: pages)
        try await withPagedMount(port: 41050, stub) { state in
            let enumerator = try makeCore(state).enumerator(for: folder("/big"))
            try await assertConverges([enumerator], rounds: 1)
        }
    }

    /// The working set: an unchanged offline list does not expire, on either of two enumerators;
    /// a change expires once (two concurrent scans included), never reports an item, and converges.
    func testWorkingSetExpiresOnChangeOnlyAndConverges() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let drive = OfflineDrive()
        drive.pinned = ["/Projects"]
        drive.set("/Projects", Self.folder("Projects"))
        let (core, mountSession) = try makeOfflineCore(drive: drive, dir: dir, port: 41051)
        defer { try? mountSession.close() }
        let first = try core.enumerator(for: .workingSet)
        let second = try core.enumerator(for: .workingSet)
        try await assertConverges([first, second], rounds: 5)

        let anchor = await syncAnchor(first)
        drive.pinned = ["/Projects", "/Notes"]
        drive.set("/Notes", Self.folder("Notes"))
        drive.set("/Projects", nil)
        let scans = [first, second].map { enumerator in
            Task { [enumerator] in
                await withCheckedContinuation { continuation in
                    enumerator.enumerateChanges(for: CollectingChangeObserver(continuation: continuation), from: anchor)
                }
            }
        }
        for scan in scans {
            let result = await scan.value
            XCTAssertTrue(Self.isAnchorExpired(result.error))
            assertReportsNothing(result)
        }
        // The system may rescan without listing the working set again: the next scan holds.
        let next = await syncAnchor(first)
        let direct = await enumerateChanges(first, from: next)
        XCTAssertNil(direct.error)
        try await assertConverges([first, second], rounds: 3)
    }

    // MARK: - 4. Cursor Cycles in All Three Loops

    func testCursorCyclesFailOnceInItemEnumerationChangeEnumerationAndRecursiveDelete() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41007, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let listCalls = ThreadSafeBox<Int>(0)
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            if sent["op"] as? String == "capabilities" {
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            }
            if sent["op"] as? String == "list" {
                listCalls.modify { $0 += 1 }
                // Cyclic cursor: nil -> "c1" -> "c1"
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "entries": [], "nextCursor": "c1"]
                )
            }
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!,
                json: ["id": id, "ok": true]
            )
        }

        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let identity = ItemIdentityStore()
        let enumerator = ProviderDirectoryEnumerator(
            path: "/",
            connectionState: state,
            identityStore: identity,
            maxPages: 16
        )

        // 1. Item enumeration cycle fails promptly (on page 2 when "c1" repeats).
        do {
            _ = try await enumerateAll(enumerator)
            XCTFail("Expected cursor cycle to fail in enumerateItems")
        } catch {
            XCTAssertEqual(listCalls.value, 2)
        }

        // 2. Change enumeration cycle fails promptly.
        listCalls.set(0)
        let changeResult = await enumerateChanges(
            enumerator,
            from: NSFileProviderSyncAnchor(rawValue: enumerator.currentPublishedAnchorData)
        )
        XCTAssertNotNil(changeResult.error)
        XCTAssertEqual(listCalls.value, 2)

        // 3. Recursive removal cycle fails promptly.
        listCalls.set(0)
        let core = ProviderCore(
            connectionState: state,
            identityStore: identity,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir },
            maxPages: 16
        )
        let bridge = DriveBridge(connection: conn, session: LifecycleStubURLProtocol.makeSession())
        do {
            try await core.removeRecursively(path: "/dir", client: bridge, maxPages: 16)
            XCTFail("Expected cursor cycle to fail in removeRecursively")
        } catch let error as BridgeClientError {
            XCTAssertEqual(error, .malformedResponse)
            XCTAssertEqual(listCalls.value, 2)
        }
    }

    // MARK: - 5. Cancellation in Recursive Delete

    func testCancellationBeforeAndAfterOneRecursiveChildPreventsLaterDeletes() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41008, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let deletedPaths = ThreadSafeBox<[String]>([])
        let cancelHandle = ThreadSafeBox<Task<Void, Error>?>(nil)

        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            switch op {
            case "list":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": true,
                        "entries": [
                            ["name": "first.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": self.version1, "fileId": self.fileIdA],
                            ["name": "second.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": self.version2, "fileId": "44444444-4444-4444-8444-444444444444"],
                        ],
                        "nextCursor": NSNull(),
                    ]
                )
            case "unlink", "rmdir":
                let path = try XCTUnwrap(sent["path"] as? String)
                deletedPaths.modify { $0.append("\(op):\(path)") }
                if path == "/dir/first.txt" {
                    cancelHandle.value?.cancel()
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true]
                )
            default:
                throw BridgeClientError.malformedResponse
            }
        }

        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let core = ProviderCore(
            connectionState: state,
            identityStore: ItemIdentityStore(),
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir }
        )
        let bridge = DriveBridge(connection: conn, session: LifecycleStubURLProtocol.makeSession())

        // Case A: Cancelled before starting -> zero destructive RPCs.
        let preCancelled = Task {
            try await Task.sleep(nanoseconds: 50_000_000)
            try await core.removeRecursively(path: "/dir", client: bridge)
        }
        preCancelled.cancel()
        do {
            try await preCancelled.value
            XCTFail("Expected CancellationError")
        } catch {
            XCTAssertTrue(error is CancellationError)
            let mapped = providerError(error, context: .mutation)
            XCTAssertEqual(mapped.domain, NSCocoaErrorDomain)
            XCTAssertEqual(mapped.code, NSUserCancelledError)
            XCTAssertTrue(deletedPaths.value.isEmpty)
        }

        // Case B: Cancelled after first child is unlinked -> second child and rmdir are NOT executed.
        let task = Task {
            try await core.removeRecursively(path: "/dir", client: bridge)
        }
        cancelHandle.set(task)
        do {
            try await task.value
            XCTFail("Expected CancellationError after first child")
        } catch {
            XCTAssertTrue(error is CancellationError)
            let mapped = providerError(error, context: .mutation)
            XCTAssertEqual(mapped.domain, NSCocoaErrorDomain)
            XCTAssertEqual(mapped.code, NSUserCancelledError)
            XCTAssertEqual(deletedPaths.value, ["unlink:/dir/first.txt"])
        }
    }

    // MARK: - 6. Cancellation During Finalize / Status Polling & Reconciliation by Operation ID

    func testCancellationDuringFinalizeDoesNotRetryAndReconcilesByOperationId() async throws {
        let conn = try MountConnection(driveId: driveId, port: 41009, token: "token-1")
        let finalizeCalls = ThreadSafeBox<Int>(0)
        let seenOperationId = ThreadSafeBox<String?>(nil)
        let enteredFinalize = DispatchSemaphore(value: 0)
        let allowFinalizeReturn = DispatchSemaphore(value: 0)

        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            if op == "finalizeWrite" {
                finalizeCalls.modify { $0 += 1 }
                seenOperationId.set(sent["operationId"] as? String)
                enteredFinalize.signal()
                _ = allowFinalizeReturn.wait(timeout: .now() + 2)
                throw URLError(.cancelled)
            }
            if op == "flushStatus" {
                XCTAssertEqual(sent["operationId"] as? String, seenOperationId.value)
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": true,
                        "version": ["id": self.version2, "path": "/work/file.txt"],
                    ]
                )
            }
            throw BridgeClientError.malformedResponse
        }

        let bridge = DriveBridge(connection: conn, session: LifecycleStubURLProtocol.makeSession())
        let task = Task {
            try await bridge.finalizeWrite(handleId: "stage-ambiguous")
        }
        XCTAssertEqual(enteredFinalize.wait(timeout: .now() + 2), .success)
        task.cancel()
        allowFinalizeReturn.signal()

        var ambiguousOpId: String?
        do {
            _ = try await task.value
            XCTFail("Expected ambiguous cancellation failure")
        } catch BridgeClientError.remoteFailure(let failure) {
            XCTAssertEqual(failure.errno, "ECANCELED")
            XCTAssertEqual(failure.mutationOutcome, "unknown")
            XCTAssertNotNil(failure.operationId)
            ambiguousOpId = failure.operationId
        }
        // Must NOT have issued a retry!
        XCTAssertEqual(finalizeCalls.value, 1)

        // Reconcile the ambiguous submitted operation by operationId.
        let reconciled = try await bridge.flushStatus(
            handleId: "stage-ambiguous",
            operationId: try XCTUnwrap(ambiguousOpId)
        )
        XCTAssertEqual(reconciled.version, version2)
    }

    // MARK: - 7. Recovery Path Preservation on Close & Conflict Flow

    func testUnsubmittedStageClosePreservesRecoveryPathAndConflictErrorIsDiscoverable() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41010, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let sourceFile = dir.appendingPathComponent("local.txt")
        try Data("hello".utf8).write(to: sourceFile)

        let mode = ThreadSafeBox<String>("cancelBeforeFlush")
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            switch op {
            case "capabilities":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            case "openWrite":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": true,
                        "handleId": "stage-rec",
                        "recoveryPath": "/tmp/initial-recovery.txt",
                        "size": 0,
                    ]
                )
            case "truncate":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "size": 5]
                )
            case "write":
                if mode.value == "cancelBeforeFlush" {
                    return try LifecycleStubURLProtocol.jsonResponse(
                        url: request.url!,
                        json: ["id": id, "ok": false, "errno": "EIO"]
                    )
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "bytesWritten": 5]
                )
            case "closeWrite":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "recoveryPath": "/tmp/closed-recovery.txt"]
                )
            case "finalizeWrite":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": false,
                        "errno": "ESTALE",
                        "recoveryPath": "/tmp/conflict-recovery.txt",
                        "currentVersionId": self.version2,
                    ]
                )
            default:
                throw BridgeClientError.malformedResponse
            }
        }

        let refreshedParents = ThreadSafeBox<[NSFileProviderItemIdentifier]>([])
        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let core = ProviderCore(
            connectionState: state,
            identityStore: ItemIdentityStore(),
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir },
            onConflictRefresh: { parent in refreshedParents.modify { $0.append(parent) } }
        )

        // Case A: Unsubmitted stage fails during write -> closeWrite returns recoveryPath and it is preserved!
        do {
            _ = try await core.createItem(
                parentIdentifier: .rootContainer,
                filename: "local.txt",
                isDirectory: false,
                contents: sourceFile,
                fields: [.contents],
                progress: Progress(totalUnitCount: 5)
            )
            XCTFail("Expected write failure")
        } catch BridgeClientError.remoteFailure(let failure) {
            XCTAssertEqual(failure.recoveryPath, "/tmp/closed-recovery.txt")
        }

        // Case B: ESTALE conflict on finalizeWrite -> cannotSynchronize (-2005) + discoverable recoveryPath + parent refresh.
        mode.set("conflict")
        do {
            _ = try await core.createItem(
                parentIdentifier: .rootContainer,
                filename: "local.txt",
                isDirectory: false,
                contents: sourceFile,
                fields: [.contents],
                progress: Progress(totalUnitCount: 5)
            )
            XCTFail("Expected ESTALE conflict")
        } catch {
            let mapped = providerError(error, context: .mutation)
            XCTAssertEqual(mapped.domain, NSFileProviderErrorDomain)
            XCTAssertEqual(mapped.code, NSFileProviderError.cannotSynchronize.rawValue)
            XCTAssertEqual(mapped.userInfo[NSFilePathErrorKey] as? String, "/tmp/conflict-recovery.txt")
            XCTAssertEqual(mapped.userInfo["AgentDriveRecoveryPath"] as? String, "/tmp/conflict-recovery.txt")
            XCTAssertEqual(mapped.userInfo["AgentDriveCurrentVersionId"] as? String, version2)
            XCTAssertNotNil(mapped.userInfo[NSLocalizedRecoverySuggestionErrorKey])
            XCTAssertEqual(refreshedParents.value, [.rootContainer])
        }
    }

    // MARK: - 8. Injected fsync Failure Closes FD Exactly Once in Both Fetch Paths

    func testFsyncFailureClosesFileDescriptorExactlyOnceInFullAndPartialFetch() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41011, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let payload = Data("abcdefgh".utf8)
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            switch sent["op"] as? String {
            case "capabilities":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            case "stat":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": true,
                        "entry": [
                            "name": "data.bin",
                            "kind": "file",
                            "size": payload.count,
                            "mtimeMs": 100,
                            "versionId": self.version1,
                            "fileId": self.fileIdA,
                        ],
                    ]
                )
            case "read":
                let offset = sent["offset"] as? Int ?? 0
                let size = sent["size"] as? Int ?? payload.count
                let slice = payload.subdata(in: offset..<min(payload.count, offset + size))
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "data": slice.base64EncodedString()]
                )
            default:
                throw BridgeClientError.malformedResponse
            }
        }

        let closeCounts = ThreadSafeBox<[Int32: Int]>([:])
        let failingFsyncOps = FileDescriptorOps(
            fsync: { _ in
                errno = EIO
                return -1
            },
            close: { fd in
                closeCounts.modify { counts in counts[fd, default: 0] += 1 }
                return Darwin.close(fd)
            }
        )

        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let identity = ItemIdentityStore()
        await identity.record(
            path: "/data.bin",
            entry: BridgeEntry(
                name: "data.bin",
                kind: "file",
                size: Int64(payload.count),
                mtimeMs: 100,
                versionId: version1,
                fileId: fileIdA
            )
        )
        let core = ProviderCore(
            connectionState: state,
            identityStore: identity,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir },
            fdOps: failingFsyncOps
        )
        let itemId = NSFileProviderItemIdentifier(ItemPath.fileIdentifier(for: fileIdA))

        // Full fetch path
        do {
            _ = try await core.fetchContents(for: itemId, version: nil, progress: Progress())
            XCTFail("Expected fsync failure on full fetch")
        } catch let error as BridgeClientError {
            XCTAssertEqual(error, .unavailable)
        }
        XCTAssertEqual(closeCounts.value.count, 1)
        XCTAssertEqual(closeCounts.value.values.first, 1, "Full fetch must close FD exactly once when fsync fails")

        // Partial fetch path
        closeCounts.set([:])
        let itemVersion = NSFileProviderItemVersion(
            contentVersion: Data(version1.utf8),
            metadataVersion: Data("m".utf8)
        )
        do {
            _ = try await core.fetchPartialContents(
                for: itemId,
                version: itemVersion,
                minimalRange: NSRange(location: 0, length: 4),
                aligningTo: 4,
                progress: Progress()
            )
            XCTFail("Expected fsync failure on partial fetch")
        } catch let error as BridgeClientError {
            XCTAssertEqual(error, .unavailable)
        }
        XCTAssertEqual(closeCounts.value.count, 1)
        XCTAssertEqual(closeCounts.value.values.first, 1, "Partial fetch must close FD exactly once when fsync fails")
    }

    // MARK: - 9. Owned Ephemeral URLSession & Redirect Refusal

    func testDriveBridgeDefaultsToOwnedEphemeralSessionAndRefusesRedirects() async throws {
        let conn = try MountConnection(driveId: driveId, port: 41012, token: "token-secret")
        let defaultBridge = DriveBridge(connection: conn)

        XCTAssertTrue(defaultBridge.session !== URLSession.shared, "Production DriveBridge must not use URLSession.shared")
        XCTAssertNil(defaultBridge.session.configuration.urlCache)
        XCTAssertNil(defaultBridge.session.configuration.httpCookieStorage)
        XCTAssertFalse(defaultBridge.session.configuration.httpShouldSetCookies)
        XCTAssertNil(defaultBridge.session.configuration.urlCredentialStorage)

        // Verify redirect refusal against a real loopback HTTP server using DriveBridge's default owned session.
        let (port, acceptCount, serverTask) = try startOneShotRedirectServer()
        defer { serverTask.cancel() }

        let redirectConn = try MountConnection(driveId: driveId, port: port, token: "token-secret")
        let bridge = DriveBridge(connection: redirectConn)
        do {
            _ = try await bridge.capabilities()
            XCTFail("Expected HTTP redirect to be refused")
        } catch let error as BridgeClientError {
            XCTAssertEqual(error, .rejected)
        }
        XCTAssertEqual(acceptCount.value, 1, "Redirect target must never be requested")
    }

    private func startOneShotRedirectServer() throws -> (Int, ThreadSafeBox<Int>, Task<Void, Never>) {
        let serverFD = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(serverFD, 0)
        var reuse: Int32 = 1
        setsockopt(serverFD, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindResult = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(serverFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0, Darwin.listen(serverFD, 4) == 0 else {
            _ = Darwin.close(serverFD)
            throw BridgeClientError.unavailable
        }

        var boundAddr = sockaddr_in()
        var addrLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameResult = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(serverFD, $0, &addrLen)
            }
        }
        guard nameResult == 0 else {
            _ = Darwin.close(serverFD)
            throw BridgeClientError.unavailable
        }
        let port = Int(UInt16(bigEndian: boundAddr.sin_port))
        let acceptCount = ThreadSafeBox<Int>(0)

        let task = Task.detached {
            defer { _ = Darwin.close(serverFD) }
            var clientAddr = sockaddr_in()
            var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.accept(serverFD, $0, &clientLen)
                }
            }
            guard clientFD >= 0 else { return }
            defer { _ = Darwin.close(clientFD) }
            acceptCount.modify { $0 += 1 }
            var buffer = [UInt8](repeating: 0, count: 4_096)
            _ = Darwin.read(clientFD, &buffer, buffer.count)
            let response = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:\(port)/redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            _ = response.withCString { ptr in
                Darwin.write(clientFD, ptr, strlen(ptr))
            }
        }
        return (port, acceptCount, task)
    }

    // MARK: - 10. Regression Tests for Review Findings

    func testCreateItemDoesNotAcknowledgeNewerRemoteVersionWhenStatRacesCommit() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41013, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let sourceFile = dir.appendingPathComponent("upload.txt")
        try Data("hello".utf8).write(to: sourceFile)

        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            switch op {
            case "capabilities":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            case "openWrite":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id, "ok": true, "handleId": "stage-race",
                        "recoveryPath": "/tmp/race-recovery.txt", "size": 0,
                    ]
                )
            case "truncate":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "size": 5]
                )
            case "write":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "bytesWritten": 5]
                )
            case "finalizeWrite":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id, "ok": true,
                        "version": ["id": self.version1, "path": "/upload.txt"],
                    ]
                )
            case "stat":
                // Remote edit landed between finalizeWrite and stat: newer version2 + different size.
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id, "ok": true,
                        "entry": [
                            "name": "upload.txt",
                            "kind": "file",
                            "size": 99,
                            "mtimeMs": 200,
                            "versionId": self.version2,
                            "fileId": self.fileIdA,
                        ],
                    ]
                )
            default:
                throw BridgeClientError.malformedResponse
            }
        }

        let refreshedParents = ThreadSafeBox<[NSFileProviderItemIdentifier]>([])
        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let core = ProviderCore(
            connectionState: state,
            identityStore: ItemIdentityStore(),
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir },
            onConflictRefresh: { parent in refreshedParents.modify { $0.append(parent) } }
        )

        let (created, _) = try await core.createItem(
            parentIdentifier: .rootContainer,
            filename: "upload.txt",
            isDirectory: false,
            contents: sourceFile,
            fields: [.contents],
            progress: Progress(totalUnitCount: 5)
        )
        XCTAssertEqual(
            created.itemVersion.contentVersionString,
            version1,
            "createItem must acknowledge the committed version, never a newer remote edit from stat"
        )
        XCTAssertEqual(created.documentSize?.int64Value, 5)
        XCTAssertEqual(refreshedParents.value, [.rootContainer])
    }

    func testFolderChangeEnumerationNeverDeletesTheGlobalIdOfAMovedFile() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41014, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let fileState = ThreadSafeBox<(path: String, version: String)>((path: "/work/report.txt", version: version1))
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            switch op {
            case "capabilities":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            case "list":
                let listPath = sent["path"] as? String
                let current = fileState.value
                var entries: [[String: Any]] = []
                if listPath == "/" {
                    entries.append(["name": "work", "kind": "directory", "size": 0, "mtimeMs": 10])
                    entries.append(["name": "archive", "kind": "directory", "size": 0, "mtimeMs": 10])
                } else if listPath == ItemPath.parentPath(for: current.path) {
                    entries.append([
                        "name": (current.path as NSString).lastPathComponent,
                        "kind": "file",
                        "size": 12,
                        "mtimeMs": 20,
                        "versionId": current.version,
                        "fileId": self.fileIdA,
                    ])
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "entries": entries, "nextCursor": NSNull()]
                )
            case "stat":
                let path = sent["path"] as? String
                let current = fileState.value
                if path == current.path {
                    return try LifecycleStubURLProtocol.jsonResponse(
                        url: request.url!,
                        json: [
                            "id": id,
                            "ok": true,
                            "entry": [
                                "name": (current.path as NSString).lastPathComponent,
                                "kind": "file",
                                "size": 12,
                                "mtimeMs": 20,
                                "versionId": current.version,
                                "fileId": self.fileIdA,
                            ],
                        ]
                    )
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": false, "errno": "ENOENT"]
                )
            case "rename":
                let dest = try XCTUnwrap(sent["destinationPath"] as? String)
                fileState.set((path: dest, version: self.version2))
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": true,
                        "entry": ["id": self.fileIdA, "path": dest, "versionId": self.version2],
                    ]
                )
            default:
                throw BridgeClientError.malformedResponse
            }
        }

        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let identity = ItemIdentityStore()
        let core = ProviderCore(
            connectionState: state,
            identityStore: identity,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir }
        )

        let workDirId = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/work"))
        let archiveDirId = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/archive"))
        let workEnumerator = try core.enumerator(for: workDirId)

        let initialItems = try await enumerateAll(workEnumerator)
        let reportItem = try XCTUnwrap(initialItems.first)
        XCTAssertEqual(reportItem.itemIdentifier.rawValue, "f:\(fileIdA)")
        let anchorBeforeMove = NSFileProviderSyncAnchor(rawValue: workEnumerator.currentPublishedAnchorData)

        // Move /work/report.txt -> /archive/report.txt
        _ = try await core.modifyItem(
            identifier: reportItem.itemIdentifier,
            parentIdentifier: archiveDirId,
            filename: "report.txt",
            baseVersion: reportItem.itemVersion,
            changedFields: [.parentItemIdentifier],
            contents: nil,
            progress: Progress(totalUnitCount: 1)
        )

        // Refresh /work via enumerateChanges: it must never delete f:<fileIdA>. The folder
        // changed, so the anchor expires and Finder lists /work again.
        let changes = await enumerateChanges(workEnumerator, from: anchorBeforeMove)
        XCTAssertEqual((changes.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        XCTAssertTrue(changes.deleted.isEmpty, "a scan never emits didDeleteItems")
        XCTAssertTrue(changes.updated.isEmpty)
    }

    func testCrossFolderMoveConflictSignalsBothSourceAndDestinationParents() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41015, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            switch op {
            case "capabilities":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            case "stat":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": true,
                        "entry": [
                            "name": "report.txt",
                            "kind": "file",
                            "size": 12,
                            "mtimeMs": 20,
                            "versionId": self.version1,
                            "fileId": self.fileIdA,
                        ],
                    ]
                )
            case "rename":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: [
                        "id": id,
                        "ok": false,
                        "errno": "ESTALE",
                        "currentVersionId": self.version2,
                    ]
                )
            default:
                throw BridgeClientError.malformedResponse
            }
        }

        let refreshedParents = ThreadSafeBox<[NSFileProviderItemIdentifier]>([])
        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let identity = ItemIdentityStore()
        await identity.record(
            path: "/work/report.txt",
            entry: BridgeEntry(
                name: "report.txt",
                kind: "file",
                size: 12,
                mtimeMs: 20,
                versionId: version1,
                fileId: fileIdA
            )
        )
        let core = ProviderCore(
            connectionState: state,
            identityStore: identity,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir },
            onConflictRefresh: { parent in refreshedParents.modify { $0.append(parent) } }
        )

        let workDirId = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/work"))
        let archiveDirId = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/archive"))
        let itemId = NSFileProviderItemIdentifier(ItemPath.fileIdentifier(for: fileIdA))
        let baseVersion = NSFileProviderItemVersion(
            contentVersion: Data(version1.utf8),
            metadataVersion: Data("m".utf8)
        )

        do {
            _ = try await core.modifyItem(
                identifier: itemId,
                parentIdentifier: archiveDirId,
                filename: "report.txt",
                baseVersion: baseVersion,
                changedFields: [.parentItemIdentifier],
                contents: nil,
                progress: Progress(totalUnitCount: 1)
            )
            XCTFail("Expected ESTALE on cross-folder move")
        } catch BridgeClientError.remoteFailure(let failure) {
            XCTAssertEqual(failure.errno, "ESTALE")
        }

        XCTAssertEqual(
            Set(refreshedParents.value),
            Set([workDirId, archiveDirId]),
            "Cross-folder move conflict must refresh both source and destination parent folders"
        )
    }

    func testBulkDeletionInFolderDoesNotScanDriveDuringChangeEnumeration() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41016, token: "token-1")
        let desc = try MountDescriptor(connection: conn, sessionId: session1Id)
        let mountSession = try store.startSession(desc)
        defer { try? mountSession.close() }

        let fileIdB = "44444444-4444-4444-8444-444444444444"
        let fileIdC = "55555555-5555-4555-8555-555555555555"
        let deleted = ThreadSafeBox<Bool>(false)
        let listedPaths = ThreadSafeBox<[String]>([])

        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            switch op {
            case "capabilities":
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
                )
            case "list":
                let listPath = try XCTUnwrap(sent["path"] as? String)
                listedPaths.modify { $0.append(listPath) }
                let entries: [[String: Any]]
                if listPath == "/work", !deleted.value {
                    entries = [
                        ["name": "a.txt", "kind": "file", "size": 1, "mtimeMs": 10, "versionId": self.version1, "fileId": self.fileIdA],
                        ["name": "b.txt", "kind": "file", "size": 1, "mtimeMs": 10, "versionId": self.version1, "fileId": fileIdB],
                        ["name": "c.txt", "kind": "file", "size": 1, "mtimeMs": 10, "versionId": self.version1, "fileId": fileIdC],
                    ]
                } else {
                    entries = []
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "entries": entries, "nextCursor": NSNull()]
                )
            default:
                throw BridgeClientError.malformedResponse
            }
        }

        let state = ProviderConnectionState(
            store: store,
            driveId: driveId,
            session: LifecycleStubURLProtocol.makeSession()
        )
        let identity = ItemIdentityStore()
        let core = ProviderCore(
            connectionState: state,
            identityStore: identity,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir }
        )

        let workDirId = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/work"))
        let enumerator = try core.enumerator(for: workDirId)
        let initialItems = try await enumerateAll(enumerator)
        XCTAssertEqual(initialItems.count, 3)
        let anchorBeforeDelete = NSFileProviderSyncAnchor(rawValue: enumerator.currentPublishedAnchorData)

        // All 3 files deleted remotely; enumerateChanges must ONLY list "/work" (zero root/BFS scans).
        deleted.set(true)
        listedPaths.set([])
        let changes = await enumerateChanges(enumerator, from: anchorBeforeDelete)
        XCTAssertEqual((changes.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        XCTAssertEqual(listedPaths.value, ["/work"], "Bulk deletion must not trigger full-drive BFS scans")
        XCTAssertTrue(changes.deleted.isEmpty, "Finder's own re-list removes the files")
        let relisted = try await enumerateAll(enumerator)
        XCTAssertTrue(relisted.isEmpty)
    }

    // MARK: - Finder Trash with Put Back

    func testTrashListPutBackAndNoHardDeleteThroughTheBridge() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41020, token: "token-1")
        let mountSession = try store.startSession(MountDescriptor(connection: conn, sessionId: session1Id))
        defer { try? mountSession.close() }

        // nil path: the file is in the trash at /docs/a.txt.
        let livePath = ThreadSafeBox<String?>("/docs/a.txt")
        let calls = ThreadSafeBox<[[String: String]]>([])
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            calls.modify {
                $0.append(sent.compactMapValues { $0 as? String }.filter { $0.key != "id" })
            }
            let fileJSON: (String) -> [String: Any] = { path in
                [
                    "name": (path as NSString).lastPathComponent, "kind": "file", "size": 5,
                    "mtimeMs": 20, "versionId": self.version1, "fileId": self.fileIdA,
                ]
            }
            switch op {
            case "capabilities":
                var capabilities = Self.fullCapabilitiesJSON()
                capabilities["trash"] = true
                capabilities["ops"] = (capabilities["ops"] as! [String]) + ["trash", "restore"]
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": true, "capabilities": capabilities]
                )
            case "list":
                let path = sent["path"] as? String
                let entries = livePath.value.flatMap { ItemPath.parentPath(for: $0) == path ? [fileJSON($0)] : nil } ?? []
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": true, "entries": entries, "nextCursor": NSNull()]
                )
            case "stat":
                if let current = livePath.value, sent["path"] as? String == current {
                    return try LifecycleStubURLProtocol.jsonResponse(
                        url: request.url!, json: ["id": id, "ok": true, "entry": fileJSON(current)]
                    )
                }
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": false, "errno": "ENOENT"]
                )
            case "unlink":
                livePath.set(nil)
                return try LifecycleStubURLProtocol.jsonResponse(url: request.url!, json: ["id": id, "ok": true, "entry": [:]])
            case "trash":
                var entry = fileJSON("/docs/a.txt")
                entry["path"] = "/docs/a.txt"
                let entries: [[String: Any]] = livePath.value == nil ? [entry] : []
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": true, "entries": entries, "nextCursor": NSNull()]
                )
            case "restore":
                livePath.set("/docs/a.txt")
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "entry": ["path": "/docs/a.txt", "versionId": self.version1]]
                )
            case "rename":
                let destination = try XCTUnwrap(sent["destinationPath"] as? String)
                livePath.set(destination)
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!,
                    json: ["id": id, "ok": true, "entry": ["id": self.fileIdA, "path": destination, "versionId": self.version1]]
                )
            default:
                throw BridgeClientError.malformedResponse
            }
        }

        let core = ProviderCore(
            connectionState: ProviderConnectionState(store: store, driveId: driveId, session: LifecycleStubURLProtocol.makeSession()),
            identityStore: ItemIdentityStore(),
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir }
        )
        let docs = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/docs"))
        let liveItems = try await enumerateAll(try core.enumerator(for: docs))
        let live = try XCTUnwrap(liveItems.first)
        XCTAssertTrue(live.capabilities.contains(.allowsTrashing))

        // Move to Trash: a guarded soft delete, and the item now lives in the Trash container.
        let (trashed, _) = try await core.modifyItem(
            identifier: live.itemIdentifier, parentIdentifier: .trashContainer, filename: "a.txt",
            baseVersion: live.itemVersion, changedFields: [.parentItemIdentifier], contents: nil,
            progress: Progress(totalUnitCount: 1)
        )
        XCTAssertEqual(trashed.itemIdentifier, live.itemIdentifier)
        XCTAssertEqual(trashed.parentItemIdentifier, .trashContainer)
        XCTAssertEqual(calls.value.last, ["op": "unlink", "path": "/docs/a.txt", "ifVersionId": version1])

        // The Trash container lists it with the same stable identity.
        let listed = try await enumerateAll(try core.enumerator(for: .trashContainer))
        XCTAssertEqual(listed.map(\.itemIdentifier), [live.itemIdentifier])
        XCTAssertEqual(listed.first?.parentItemIdentifier, .trashContainer)
        let resolved = try await core.item(for: live.itemIdentifier)
        XCTAssertEqual(resolved.parentItemIdentifier, .trashContainer)

        // Emptying the Trash never hard-deletes: the deletion is rejected and no RPC is sent.
        let before = calls.value.count
        do {
            try await core.deleteItem(identifier: live.itemIdentifier, baseVersion: trashed.itemVersion, recursive: false)
            XCTFail("Deleting a trashed item must be rejected")
        } catch {
            XCTAssertEqual(
                providerError(error).code, NSFileProviderError.deletionRejected.rawValue,
                "\(error)"
            )
        }
        XCTAssertEqual(calls.value.count, before)

        // Put Back into another folder under a new name: restore pinned to the version, then rename.
        let archive = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/archive"))
        let (restored, _) = try await core.modifyItem(
            identifier: live.itemIdentifier, parentIdentifier: archive, filename: "b.txt",
            baseVersion: trashed.itemVersion, changedFields: [.parentItemIdentifier, .filename], contents: nil,
            progress: Progress(totalUnitCount: 1)
        )
        XCTAssertEqual(restored.itemIdentifier, live.itemIdentifier)
        XCTAssertEqual(restored.parentItemIdentifier, archive)
        XCTAssertEqual(restored.filename, "b.txt")
        XCTAssertFalse(restored.isInTrash)
        XCTAssertEqual(
            Array(calls.value.suffix(2).map { $0["op"] }),
            ["restore", "rename"]
        )
        XCTAssertEqual(calls.value.suffix(2).first?["versionId"], version1)
        XCTAssertEqual(livePath.value, "/archive/b.txt")
        let trashAfter = try await enumerateAll(try core.enumerator(for: .trashContainer))
        XCTAssertTrue(trashAfter.isEmpty)
    }

    func testTrashContainerIsEmptyWithoutTheTrashCapability() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41021, token: "token-1")
        let mountSession = try store.startSession(MountDescriptor(connection: conn, sessionId: session1Id))
        defer { try? mountSession.close() }
        let ops = ThreadSafeBox<[String]>([])
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            ops.modify { $0.append(sent["op"] as? String ?? "") }
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!, json: ["id": id, "ok": true, "capabilities": Self.fullCapabilitiesJSON()]
            )
        }
        let core = ProviderCore(
            connectionState: ProviderConnectionState(store: store, driveId: driveId, session: LifecycleStubURLProtocol.makeSession()),
            identityStore: ItemIdentityStore(),
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir }
        )
        let items = try await enumerateAll(try core.enumerator(for: .trashContainer))
        XCTAssertTrue(items.isEmpty)
        XCTAssertFalse(ops.value.contains("trash"))
    }

    // MARK: - Finder Trash review hardening

    private struct TrashHarness {
        let core: ProviderCore
        let identity: ItemIdentityStore
        let ops: ThreadSafeBox<[String]>
        let refreshed: ThreadSafeBox<[NSFileProviderItemIdentifier]>
        let cleanup: () -> Void
    }

    /// A core whose bridge advertises the Trash. `reply(op, request)` answers everything except
    /// `capabilities`; return nil for `{ok: false, errno: ENOENT}`.
    private func trashHarness(
        port: Int,
        writePaths: [String] = [],
        reply: @escaping @Sendable (String, [String: Any]) throws -> [String: Any]?
    ) throws -> TrashHarness {
        let dir = makeTempDir()
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: port, token: "token-1")
        let mountSession = try store.startSession(MountDescriptor(connection: conn, sessionId: session1Id))
        let ops = ThreadSafeBox<[String]>([])
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = try XCTUnwrap(sent["op"] as? String)
            ops.modify { $0.append(op) }
            if op == "capabilities" {
                var capabilities = Self.fullCapabilitiesJSON()
                capabilities["trash"] = true
                capabilities["writePaths"] = writePaths
                capabilities["ops"] = (capabilities["ops"] as! [String]) + ["trash", "restore"]
                return try LifecycleStubURLProtocol.jsonResponse(
                    url: request.url!, json: ["id": id, "ok": true, "capabilities": capabilities]
                )
            }
            var body = try reply(op, sent) ?? ["ok": false, "errno": "ENOENT"]
            body["id"] = id
            if body["ok"] == nil { body["ok"] = true }
            return try LifecycleStubURLProtocol.jsonResponse(url: request.url!, json: body)
        }
        let identity = ItemIdentityStore()
        let refreshed = ThreadSafeBox<[NSFileProviderItemIdentifier]>([])
        let core = ProviderCore(
            connectionState: ProviderConnectionState(store: store, driveId: driveId, session: LifecycleStubURLProtocol.makeSession()),
            identityStore: identity,
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir },
            onConflictRefresh: { parent in refreshed.modify { $0.append(parent) } }
        )
        return TrashHarness(core: core, identity: identity, ops: ops, refreshed: refreshed) {
            try? mountSession.close()
            try? FileManager.default.removeItem(at: dir)
        }
    }

    private var trashedEntry: BridgeEntry {
        BridgeEntry(name: "a.txt", kind: "file", size: 5, mtimeMs: 20, versionId: version1, fileId: fileIdA)
    }

    private static func liveFileJSON() -> [String: Any] {
        [
            "name": "a.txt", "kind": "file", "size": 5, "mtimeMs": 20,
            "versionId": "22222222-2222-4222-8222-222222222222",
            "fileId": "11111111-1111-4111-8111-111111111111",
        ]
    }

    private func trashVersion(_ capabilities: MountCapabilities? = nil) -> NSFileProviderItemVersion {
        let caps = capabilities ?? MountCapabilities(
            readOnly: false, write: true, delete: true, writePaths: [], maxReadBytes: 1, maxWriteBytes: 1,
            ops: ["trash", "restore"], trash: true
        )
        return FileProviderItem(path: "/docs/a.txt", entry: trashedEntry, capabilities: caps, trashed: true).itemVersion
    }

    private var liveVersion: NSFileProviderItemVersion {
        NSFileProviderItemVersion(contentVersion: Data(version1.utf8), metadataVersion: Data("a.txt:5:20".utf8))
    }

    func testPendingEditOnARemotelyTrashedFileIsAConflictNotAnAcknowledgement() async throws {
        let harness = try trashHarness(port: 41030) { op, _ in
            switch op {
            case "openWrite": return ["handleId": "h1", "recoveryPath": "/tmp/agent-drive-recovery/a.txt", "size": 0]
            case "truncate": return ["size": 3]
            case "write": return ["bytesWritten": 3]
            // The writeback keeps the edit and the server refuses it: the file is in the trash.
            case "finalizeWrite": return ["ok": false, "errno": "ESTALE", "recoveryPath": "/tmp/agent-drive-recovery/a.txt"]
            case "closeWrite": return [:]
            default: return nil
            }
        }
        defer { harness.cleanup() }
        await harness.identity.recordTrashed(path: "/docs/a.txt", entry: trashedEntry)
        let contents = FileManager.default.temporaryDirectory.appendingPathComponent("edit-\(UUID().uuidString)")
        try Data("new".utf8).write(to: contents)
        defer { try? FileManager.default.removeItem(at: contents) }
        let docs = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/docs"))
        do {
            _ = try await harness.core.modifyItem(
                identifier: NSFileProviderItemIdentifier("f:\(fileIdA)"), parentIdentifier: docs,
                filename: "a.txt", baseVersion: liveVersion, changedFields: [.contents],
                contents: contents, progress: Progress(totalUnitCount: 1)
            )
            XCTFail("A pending edit must not be acknowledged without being saved")
        } catch {
            let mapped = providerError(error, context: .mutation)
            XCTAssertEqual(mapped.code, NSFileProviderError.cannotSynchronize.rawValue, "\(error)")
            XCTAssertEqual(mapped.userInfo["AgentDriveRecoveryPath"] as? String, "/tmp/agent-drive-recovery/a.txt")
        }
        XCTAssertTrue(harness.ops.value.contains("finalizeWrite"))
    }

    func testPutBackNeedsTheTrashVersionFinderShowed() async throws {
        let harness = try trashHarness(port: 41031) { _, _ in nil }
        defer { harness.cleanup() }
        await harness.identity.recordTrashed(path: "/docs/a.txt", entry: trashedEntry)
        let docs = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/docs"))
        let otherTrashVersion = NSFileProviderItemVersion(
            contentVersion: Data(version2.utf8), metadataVersion: trashVersion().metadataVersion
        )
        // Based on a live item (trashed elsewhere meanwhile) or on another deletion's version.
        for base in [liveVersion, otherTrashVersion] {
            do {
                _ = try await harness.core.modifyItem(
                    identifier: NSFileProviderItemIdentifier("f:\(fileIdA)"), parentIdentifier: docs,
                    filename: "a.txt", baseVersion: base, changedFields: [.parentItemIdentifier],
                    contents: nil, progress: Progress(totalUnitCount: 1)
                )
                XCTFail("Put Back must be pinned to the Trash item Finder showed")
            } catch {
                XCTAssertEqual(providerError(error).code, NSFileProviderError.cannotSynchronize.rawValue)
            }
        }
        XCTAssertFalse(harness.ops.value.contains("restore"))
        XCTAssertTrue(harness.refreshed.value.contains(.trashContainer))
    }

    func testPutBackReportsAFailedMoveInsteadOfACompletedOne() async throws {
        let harness = try trashHarness(port: 41032) { op, sent in
            switch op {
            case "restore": return ["entry": ["path": "/docs/a.txt", "versionId": "22222222-2222-4222-8222-222222222222"]]
            case "rename": return ["ok": false, "errno": "EEXIST"]
            case "stat":
                // The destination holds a different file.
                var other = Self.liveFileJSON()
                other["fileId"] = "44444444-4444-4444-8444-444444444444"
                return sent["path"] as? String == "/archive/a.txt" ? ["entry": other] : nil
            default: return nil
            }
        }
        defer { harness.cleanup() }
        await harness.identity.recordTrashed(path: "/docs/a.txt", entry: trashedEntry)
        let archive = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/archive"))
        do {
            _ = try await harness.core.modifyItem(
                identifier: NSFileProviderItemIdentifier("f:\(fileIdA)"), parentIdentifier: archive,
                filename: "a.txt", baseVersion: trashVersion(), changedFields: [.parentItemIdentifier],
                contents: nil, progress: Progress(totalUnitCount: 1)
            )
            XCTFail("A failed move must be reported")
        } catch {
            XCTAssertEqual(providerError(error).code, NSFileProviderError.filenameCollision.rawValue, "\(error)")
        }
        XCTAssertTrue(harness.refreshed.value.contains(NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/docs"))))
    }

    func testPutBackConfirmsARenameWhoseReplyWasLost() async throws {
        let harness = try trashHarness(port: 41033) { op, sent in
            switch op {
            case "restore": return ["entry": ["path": "/docs/a.txt", "versionId": "22222222-2222-4222-8222-222222222222"]]
            case "rename": throw URLError(.networkConnectionLost)
            case "stat": return sent["path"] as? String == "/archive/a.txt" ? ["entry": Self.liveFileJSON()] : nil
            default: return nil
            }
        }
        defer { harness.cleanup() }
        await harness.identity.recordTrashed(path: "/docs/a.txt", entry: trashedEntry)
        let archive = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/archive"))
        let (item, pending) = try await harness.core.modifyItem(
            identifier: NSFileProviderItemIdentifier("f:\(fileIdA)"), parentIdentifier: archive,
            filename: "a.txt", baseVersion: trashVersion(), changedFields: [.parentItemIdentifier],
            contents: nil, progress: Progress(totalUnitCount: 1)
        )
        XCTAssertEqual(item.parentItemIdentifier, archive)
        XCTAssertTrue(pending.isEmpty)
    }

    func testDeletingATrashItemNeverUnlinksAFilePutBackElsewhere() async throws {
        // Someone already put the file back: it resolves live, but Finder's base is the Trash item.
        let harness = try trashHarness(port: 41034) { op, sent in
            op == "stat" && sent["path"] as? String == "/docs/a.txt" ? ["entry": Self.liveFileJSON()] : nil
        }
        defer { harness.cleanup() }
        await harness.identity.record(path: "/docs/a.txt", entry: trashedEntry)
        do {
            try await harness.core.deleteItem(
                identifier: NSFileProviderItemIdentifier("f:\(fileIdA)"), baseVersion: trashVersion(), recursive: false
            )
            XCTFail("Emptying the Trash must not delete a live file")
        } catch {
            XCTAssertEqual(providerError(error).code, NSFileProviderError.deletionRejected.rawValue, "\(error)")
        }
        XCTAssertFalse(harness.ops.value.contains("unlink"))
    }

    func testColdTrashLookupFailureIsRetryableNotMissing() async throws {
        let harness = try trashHarness(port: 41035) { op, _ in
            if op == "trash" { throw URLError(.cannotConnectToHost) }
            return nil
        }
        defer { harness.cleanup() }
        do {
            _ = try await harness.core.item(for: NSFileProviderItemIdentifier("f:\(fileIdA)"))
            XCTFail("Expected an error")
        } catch {
            XCTAssertEqual(providerError(error).code, NSFileProviderError.serverUnreachable.rawValue, "\(error)")
        }
        XCTAssertFalse(harness.ops.value.contains("list"), "the Trash is checked before the drive-wide scan")
    }

    func testCachedTrashItemOutsideTheCurrentWritePathsIsNotShown() async throws {
        let harness = try trashHarness(port: 41036, writePaths: ["/other"]) { _, _ in nil }
        defer { harness.cleanup() }
        await harness.identity.recordTrashed(path: "/docs/a.txt", entry: trashedEntry)
        do {
            _ = try await harness.core.item(for: NSFileProviderItemIdentifier("f:\(fileIdA)"))
            XCTFail("Expected noSuchItem")
        } catch {
            XCTAssertEqual(providerError(error).code, NSFileProviderError.noSuchItem.rawValue, "\(error)")
        }
    }

    func testAFileDeletedElsewhereRefreshesTheTrash() async throws {
        let present = ThreadSafeBox(true)
        let harness = try trashHarness(port: 41037) { op, sent in
            switch op {
            case "list":
                let entries = present.value && sent["path"] as? String == "/docs" ? [Self.liveFileJSON()] : []
                return ["entries": entries, "nextCursor": NSNull()]
            default: return nil
            }
        }
        defer { harness.cleanup() }
        let docs = NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/docs"))
        let enumerator = try harness.core.enumerator(for: docs)
        _ = try await enumerateAll(enumerator)
        let anchor = await withCheckedContinuation { continuation in
            enumerator.currentSyncAnchor { continuation.resume(returning: $0!) }
        }
        present.set(false)
        let changes = await enumerateChanges(enumerator, from: anchor)
        XCTAssertEqual((changes.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        XCTAssertEqual(changes.deleted, [])
        XCTAssertTrue(harness.refreshed.value.contains(.trashContainer))
    }

    // MARK: - Offline folders (working set)

    /// A synthetic drive behind the stub bridge: pinned paths, entries by path, and one-shot
    /// I/O failures per path.
    private final class OfflineDrive: @unchecked Sendable {
        private let lock = NSLock()
        private var _pinned: [String] = []
        private var _entries: [String: [String: Any]] = [:]
        private var _failOnce: Set<String> = []
        var pinned: [String] {
            get { lock.withLock { _pinned } }
            set { lock.withLock { _pinned = newValue } }
        }
        func set(_ path: String, _ entry: [String: Any]?) { lock.withLock { _entries[path] = entry } }
        func entry(_ path: String) -> [String: Any]? { lock.withLock { _entries[path] } }
        func failOnce(_ path: String) { lock.withLock { _ = _failOnce.insert(path) } }
        func takeFailure(_ path: String) -> Bool { lock.withLock { _failOnce.remove(path) != nil } }
    }

    private static func folder(_ name: String) -> [String: Any] {
        ["name": name, "kind": "directory", "size": 0, "mtimeMs": 1]
    }

    private static func file(_ name: String, id: String, version: String, mtime: Int = 1) -> [String: Any] {
        ["name": name, "kind": "file", "size": 5, "mtimeMs": mtime, "versionId": version, "fileId": id]
    }

    private func makeOfflineCore(
        drive: OfflineDrive,
        dir: URL,
        snapshotURL: URL? = nil,
        port: Int = 41020
    ) throws -> (ProviderCore, MountSession) {
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: port, token: "token-1")
        let mountSession = try store.startSession(try MountDescriptor(connection: conn, sessionId: session1Id))
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let path = sent["path"] as? String ?? ""
            func reply(_ json: [String: Any]) throws -> (HTTPURLResponse, Data) {
                try LifecycleStubURLProtocol.jsonResponse(url: request.url!, json: ["id": id].merging(json) { $1 })
            }
            switch sent["op"] as? String {
            case "capabilities":
                var capabilities = Self.fullCapabilitiesJSON()
                capabilities["offlineRevision"] = "r\(drive.pinned.joined(separator: "|").utf8.count)-\(drive.pinned.count)"
                return try reply(["ok": true, "capabilities": capabilities])
            case "offline":
                return try reply(["ok": true, "offlinePaths": drive.pinned])
            case "stat":
                if drive.takeFailure(path) { return try reply(["ok": false, "errno": "EIO"]) }
                if let entry = drive.entry(path) { return try reply(["ok": true, "entry": entry]) }
                return try reply(["ok": false, "errno": "ENOENT"])
            default:
                return try reply(["ok": false, "errno": "ENOSYS"])
            }
        }
        let state = ProviderConnectionState(
            store: store, driveId: driveId, session: LifecycleStubURLProtocol.makeSession()
        )
        let core = ProviderCore(
            connectionState: state,
            identityStore: ItemIdentityStore(),
            domainDisplayName: "Agent Drive",
            temporaryDirectoryProvider: { dir },
            offlineSnapshots: OfflineSnapshotStore(storageURL: snapshotURL)
        )
        return (core, mountSession)
    }

    private func offlineSyncAnchor(_ enumerator: NSFileProviderEnumerator) async throws -> NSFileProviderSyncAnchor {
        let anchor = await withCheckedContinuation { continuation in
            enumerator.currentSyncAnchor! { continuation.resume(returning: $0) }
        }
        return try XCTUnwrap(anchor)
    }

    func testWorkingSetReportsOfflineItemsAndExpiresOnChangeWithASmallAnchor() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let drive = OfflineDrive()
        drive.pinned = ["/Projects"]
        drive.set("/Projects", Self.folder("Projects"))
        drive.set("/Notes/today.md", Self.file("today.md", id: fileIdA, version: version1))
        let (core, mountSession) = try makeOfflineCore(drive: drive, dir: dir)
        defer { try? mountSession.close() }
        let workingSet = try core.enumerator(for: .workingSet)

        let initial = try await enumerateAll(workingSet)
        XCTAssertEqual(initial.map(\.canonicalPath), ["/Projects"])
        XCTAssertEqual(initial.first?.contentPolicy, .downloadEagerlyAndKeepDownloaded)
        let anchor = try await offlineSyncAnchor(workingSet)
        XCTAssertLessThanOrEqual(anchor.rawValue.count, 500)
        let unchanged = await enumerateChanges(workingSet, from: anchor)
        XCTAssertNil(unchanged.error)
        XCTAssertEqual(unchanged.nextAnchor?.rawValue, anchor.rawValue)

        // `offline remove /Projects`, `offline add /Notes/today.md`, and a pin that never existed.
        drive.pinned = ["/Notes/today.md", "/gone"]
        let changes = await enumerateChanges(workingSet, from: anchor)
        XCTAssertEqual((changes.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        XCTAssertEqual(changes.updated.count + changes.deleted.count, 0, "a scan never reports items")
        // The system rescans: the new pin is listed, and the unpinned folder reads with its
        // new policy when the system asks for it.
        let next = try await offlineSyncAnchor(workingSet)
        XCTAssertNotEqual(next.rawValue, anchor.rawValue)
        let relisted = try await enumerateAll(workingSet)
        XCTAssertEqual(
            Dictionary(uniqueKeysWithValues: relisted.map { ($0.canonicalPath, $0.contentPolicy) }),
            ["/Notes/today.md": .downloadEagerlyAndKeepDownloaded]
        )
        let item = try await core.item(for: NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/Projects")))
        XCTAssertEqual(item.contentPolicy, .inherited)

        let settled = await enumerateChanges(workingSet, from: next)
        XCTAssertNil(settled.error)
        XCTAssertEqual(settled.nextAnchor?.rawValue, next.rawValue)
        // A stale anchor (or one from an older build) forces a full re-enumeration.
        for stale in [anchor.rawValue, ProviderEnumerationState.initialSyncAnchor] {
            let expired = await enumerateChanges(workingSet, from: NSFileProviderSyncAnchor(rawValue: stale))
            XCTAssertEqual((expired.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        }
    }

    func testTransientStatFailureKeepsTheAnchorAndTheNextPassExpires() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let drive = OfflineDrive()
        drive.pinned = ["/doc.txt"]
        drive.set("/doc.txt", Self.file("doc.txt", id: fileIdA, version: version1))
        let (core, mountSession) = try makeOfflineCore(drive: drive, dir: dir, port: 41021)
        defer { try? mountSession.close() }
        let workingSet = try core.enumerator(for: .workingSet)
        _ = try await enumerateAll(workingSet)
        let anchor = try await offlineSyncAnchor(workingSet)

        drive.set("/doc.txt", Self.file("doc.txt", id: fileIdA, version: version2, mtime: 2))
        drive.failOnce("/doc.txt")
        let failed = await enumerateChanges(workingSet, from: anchor)
        XCTAssertNotNil(failed.error, "an I/O error must not read as 'deleted'")
        XCTAssertNotEqual((failed.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        XCTAssertEqual(failed.deleted, [])
        let unchangedAnchor = try await offlineSyncAnchor(workingSet)
        XCTAssertEqual(unchangedAnchor.rawValue, anchor.rawValue)

        let retried = await enumerateChanges(workingSet, from: anchor)
        XCTAssertEqual((retried.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        let relisted = try await enumerateAll(workingSet)
        XCTAssertEqual(relisted.first?.itemVersion.contentVersion, Data(version2.utf8))
    }

    func testWorkingSetChangedWhileTheExtensionWasStoppedExpiresAndRelists() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let fileIdB = "44444444-4444-4444-8444-444444444444"
        let drive = OfflineDrive()
        drive.pinned = ["/Folder", "/doc.txt", "/later"]
        drive.set("/Folder", Self.folder("Folder"))
        drive.set("/doc.txt", Self.file("doc.txt", id: fileIdA, version: version1))
        let snapshotURL = dir.appendingPathComponent("state/offline-snapshot.json")
        let (core, mountSession) = try makeOfflineCore(drive: drive, dir: dir, snapshotURL: snapshotURL, port: 41022)
        defer { try? mountSession.close() }
        let initial = try await enumerateAll(try core.enumerator(for: .workingSet))
        XCTAssertEqual(Set(initial.map(\.canonicalPath)), ["/Folder", "/doc.txt"])
        let anchor = try await offlineSyncAnchor(try core.enumerator(for: .workingSet))

        // A fresh enumerator over the persisted snapshot, as after an extension restart.
        func restartedWorkingSet() throws -> NSFileProviderEnumerator {
            try ProviderCore(
                connectionState: core.connectionState,
                identityStore: ItemIdentityStore(),
                domainDisplayName: "Agent Drive",
                temporaryDirectoryProvider: { dir },
                offlineSnapshots: OfflineSnapshotStore(storageURL: snapshotURL)
            ).enumerator(for: .workingSet)
        }
        // Unchanged: the anchor from before the restart holds.
        let unchanged = await enumerateChanges(try restartedWorkingSet(), from: anchor)
        XCTAssertNil(unchanged.error)

        drive.set("/later", Self.folder("later"))                                    // created
        drive.set("/doc.txt", Self.file("doc.txt", id: fileIdB, version: version2))  // replaced
        drive.set("/Folder", nil)                                                    // removed
        let restarted = try restartedWorkingSet()
        let changes = await enumerateChanges(restarted, from: anchor)
        XCTAssertEqual((changes.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        XCTAssertEqual(changes.updated.count + changes.deleted.count, 0, "a scan never reports items")
        let relisted = try await enumerateAll(restarted)
        XCTAssertEqual(Set(relisted.map(\.canonicalPath)), ["/later", "/doc.txt"])
        XCTAssertEqual(
            relisted.first { $0.canonicalPath == "/doc.txt" }?.itemIdentifier.rawValue,
            "f:\(fileIdB)"
        )
    }

    func testRefreshedSessionStartsANewCapabilityRequestInsteadOfJoiningASlowOne() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try ConnectionStore(directory: dir)
        let conn = try MountConnection(driveId: driveId, port: 41023, token: "token-1")
        let mountSession = try store.startSession(try MountDescriptor(connection: conn, sessionId: session1Id))
        defer { try? mountSession.close() }
        let calls = ThreadSafeBox<Int>(0)
        let entered = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            if sent["op"] as? String == "offline" {
                return try LifecycleStubURLProtocol.jsonResponse(url: request.url!, json: [
                    "id": id, "ok": true, "offlinePaths": [],
                ])
            }
            let call = calls.modify { count -> Int in
                count += 1
                return count
            }
            if call == 1 {
                entered.signal()
                _ = release.wait(timeout: .now() + 2)
            }
            var capabilities = Self.fullCapabilitiesJSON()
            capabilities["offlineRevision"] = call == 1 ? "before-signal" : "after-signal"
            return try LifecycleStubURLProtocol.jsonResponse(
                url: request.url!, json: ["id": id, "ok": true, "capabilities": capabilities]
            )
        }
        let state = ProviderConnectionState(
            store: store, driveId: driveId, session: LifecycleStubURLProtocol.makeSession()
        )
        let slow = Task { try await state.activeSession() }
        XCTAssertEqual(entered.wait(timeout: .now() + 2), .success)
        let refreshing = Task { try await state.refreshedSession() }
        // Let the refresh issue its own request before the old one finishes.
        try await Task.sleep(nanoseconds: 100_000_000)
        release.signal()
        let refreshed = try await refreshing.value
        _ = try? await slow.value
        XCTAssertEqual(refreshed.capabilities.offlineRevision, "after-signal")
        XCTAssertEqual(calls.value, 2)
        let cached = await state.currentCachedCapabilities
        XCTAssertEqual(cached?.offlineRevision, "after-signal")
    }

    // MARK: - Helpers

    private func makeTempDir() -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("ad-pr7-test-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private func enumerateAll(_ enumerator: NSFileProviderEnumerator) async throws -> [FileProviderItem] {
        var collected: [FileProviderItem] = []
        var nextPage: NSFileProviderPage? = NSFileProviderPage.initialPageSortedByName as NSFileProviderPage
        while let page = nextPage {
            let result = await withCheckedContinuation { (continuation: CheckedContinuation<(items: [FileProviderItem], next: NSFileProviderPage?, error: Error?), Never>) in
                let observer = CollectingEnumerationObserver(continuation: continuation)
                enumerator.enumerateItems(for: observer, startingAt: page)
            }
            if let error = result.error { throw error }
            collected.append(contentsOf: result.items)
            nextPage = result.next
        }
        return collected
    }

    private func enumerateChanges(
        _ enumerator: NSFileProviderEnumerator,
        from anchor: NSFileProviderSyncAnchor
    ) async -> (updated: [FileProviderItem], deleted: [NSFileProviderItemIdentifier], nextAnchor: NSFileProviderSyncAnchor?, error: Error?) {
        await withCheckedContinuation { continuation in
            let observer = CollectingChangeObserver(continuation: continuation)
            enumerator.enumerateChanges!(for: observer, from: anchor)
        }
    }
}

final class CollectingEnumerationObserver: NSObject, NSFileProviderEnumerationObserver {
    private let continuation: CheckedContinuation<(items: [FileProviderItem], next: NSFileProviderPage?, error: Error?), Never>
    private var items: [FileProviderItem] = []

    init(continuation: CheckedContinuation<(items: [FileProviderItem], next: NSFileProviderPage?, error: Error?), Never>) {
        self.continuation = continuation
    }

    func didEnumerate(_ updatedItems: [NSFileProviderItemProtocol]) {
        items.append(contentsOf: updatedItems.compactMap { $0 as? FileProviderItem })
    }

    func finishEnumerating(upTo nextPage: NSFileProviderPage?) {
        continuation.resume(returning: (items, nextPage, nil))
    }

    func finishEnumeratingWithError(_ error: Error) {
        continuation.resume(returning: (items, nil, error))
    }
}

final class CollectingChangeObserver: NSObject, NSFileProviderChangeObserver {
    private let continuation: CheckedContinuation<(updated: [FileProviderItem], deleted: [NSFileProviderItemIdentifier], nextAnchor: NSFileProviderSyncAnchor?, error: Error?), Never>
    private var updated: [FileProviderItem] = []
    private var deleted: [NSFileProviderItemIdentifier] = []

    init(continuation: CheckedContinuation<(updated: [FileProviderItem], deleted: [NSFileProviderItemIdentifier], nextAnchor: NSFileProviderSyncAnchor?, error: Error?), Never>) {
        self.continuation = continuation
    }

    func didUpdate(_ updatedItems: [NSFileProviderItemProtocol]) {
        updated.append(contentsOf: updatedItems.compactMap { $0 as? FileProviderItem })
    }

    func didDeleteItems(withIdentifiers deletedItemIdentifiers: [NSFileProviderItemIdentifier]) {
        deleted.append(contentsOf: deletedItemIdentifiers)
    }

    func finishEnumeratingChanges(upTo anchor: NSFileProviderSyncAnchor, moreComing: Bool) {
        continuation.resume(returning: (updated, deleted, anchor, nil))
    }

    func finishEnumeratingWithError(_ error: Error) {
        continuation.resume(returning: (updated, deleted, nil, error))
    }
}

final class ThreadSafeBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Value
    init(_ value: Value) { self.storage = value }
    var value: Value { lock.withLock { storage } }
    func set(_ value: Value) { lock.withLock { storage = value } }
    @discardableResult
    func modify<T>(_ body: (inout Value) -> T) -> T {
        lock.withLock { body(&storage) }
    }
}

final class LifecycleStubURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?
    /// Answers each request on its own thread, so a request held by a test does not hold the
    /// others (URLSession starts loading them one at a time).
    nonisolated(unsafe) static var answersConcurrently = false

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard Self.answersConcurrently else { return answer() }
        let box = UncheckedBox(self)
        DispatchQueue.global().async { box.value.answer() }
    }

    private final class UncheckedBox: @unchecked Sendable {
        let value: LifecycleStubURLProtocol
        init(_ value: LifecycleStubURLProtocol) { self.value = value }
    }

    private func answer() {
        do {
            let (response, data) = try XCTUnwrap(Self.handler)(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}

    static func makeSession() -> URLSession {
        let config = DriveBridge.makeEphemeralSessionConfiguration()
        config.protocolClasses = [LifecycleStubURLProtocol.self]
        return DriveBridge.makeOwnedSession(configuration: config)
    }

    static func jsonResponse(url: URL, json: [String: Any]) throws -> (HTTPURLResponse, Data) {
        let data = try JSONSerialization.data(withJSONObject: json)
        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: nil,
            headerFields: ["Content-Type": "application/json"]
        )!
        return (response, data)
    }

    static func decodeJSON(_ request: URLRequest) throws -> [String: Any] {
        let data = bodyData(request) ?? Data()
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    static func bodyData(_ request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4_096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            data.append(buffer, count: count)
        }
        return data
    }
}


