import FileProvider
import Foundation
import XCTest
@testable import AgentDriveFinderCore

/// A per-drive domain registered by Agent Drive.app 0.3.1 holds items identified as
/// `p:<base64url path>` (files and folders alike) and 0.3.1 kept its sync anchors in memory.
/// The current extension must keep serving those identifiers so macOS never has to replace
/// items, and must never loop on them.
final class LegacyDomainMigrationTests: XCTestCase {
    private let driveId = "d1ed8a9e-82e0-4f68-900e-50737a5a6b40"
    private let fileId = "11111111-1111-4111-8111-111111111111"
    private let version = "22222222-2222-4222-8222-222222222222"
    private let sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

    override func tearDown() {
        LifecycleStubURLProtocol.handler = nil
        super.tearDown()
    }

    /// `/docs/a.txt` ("hello") and `/notes.md`, served like the CLI bridge does today (with file ids).
    private func serveDrive(calls: ThreadSafeBox<[String]>) {
        let file: [String: Any] = [
            "name": "a.txt", "kind": "file", "size": 5, "mtimeMs": 1, "versionId": version, "fileId": fileId,
        ]
        let notes: [String: Any] = [
            "name": "notes.md", "kind": "file", "size": 0, "mtimeMs": 1,
            "versionId": "33333333-3333-4333-8333-333333333333",
            "fileId": "44444444-4444-4444-8444-444444444444",
        ]
        let docs: [String: Any] = ["name": "docs", "kind": "directory", "size": 0, "mtimeMs": 1]
        LifecycleStubURLProtocol.handler = { request in
            let sent = try LifecycleStubURLProtocol.decodeJSON(request)
            let id = try XCTUnwrap(sent["id"] as? String)
            let op = sent["op"] as? String ?? ""
            let path = sent["path"] as? String ?? ""
            calls.modify { $0.append("\(op) \(path)") }
            var json: [String: Any] = ["id": id, "ok": true]
            switch (op, path) {
            case ("capabilities", _):
                json["capabilities"] = [
                    "readOnly": false, "write": true, "delete": true, "writePaths": [],
                    "maxReadBytes": 1_048_576, "maxWriteBytes": 1_048_576,
                    "ops": ["list", "stat", "read", "openWrite", "write", "truncate", "finalizeWrite",
                            "flushStatus", "closeWrite", "mkdir", "unlink", "rmdir", "rename"],
                ]
            case ("list", "/"): json["entries"] = [docs, notes]; json["nextCursor"] = NSNull()
            case ("list", "/docs"): json["entries"] = [file]; json["nextCursor"] = NSNull()
            case ("stat", "/docs"): json["entry"] = docs
            case ("stat", "/docs/a.txt"): json["entry"] = file
            case ("read", "/docs/a.txt"): json["data"] = Data("hello".utf8).base64EncodedString()
            case ("openWrite", "/docs/a.txt"):
                json["handleId"] = "h1"; json["recoveryPath"] = "/recovery/h1"; json["size"] = 0
            case ("truncate", _): json["size"] = sent["size"]
            case ("write", _):
                json["bytesWritten"] = Data(base64Encoded: sent["data"] as? String ?? "")?.count ?? 0
            case ("finalizeWrite", _):
                json["version"] = ["id": "55555555-5555-4555-8555-555555555555", "path": "/docs/a.txt"]
            case ("rename", "/docs/a.txt"):
                json["entry"] = [
                    "id": self.fileId, "path": sent["destinationPath"] as? String ?? "",
                    "versionId": "66666666-6666-4666-8666-666666666666",
                ]
            default: json = ["id": id, "ok": false, "errno": "ENOENT"]
            }
            return try LifecycleStubURLProtocol.jsonResponse(url: request.url!, json: json)
        }
    }

    private func legacyCore(_ dir: URL, signals: ThreadSafeBox<Int>) throws -> (ProviderCore, MountSession) {
        let store = try ConnectionStore(directory: dir)
        let connection = try MountConnection(driveId: driveId, port: 41200, token: "token")
        let session = try store.startSession(try MountDescriptor(connection: connection, sessionId: sessionId))
        let state = ProviderConnectionState(
            loadDescriptor: { [driveId] in try store.load(driveId: driveId) },
            session: LifecycleStubURLProtocol.makeSession(),
            pathIdentity: true
        )
        let core = ProviderCore(
            connectionState: state,
            identityStore: ItemIdentityStore(pathIdentity: true, onLegacyIdentifierEncountered: {
                signals.modify { $0 += 1 }
            }),
            domainDisplayName: "Agent Drive d1ed8a9e",
            temporaryDirectoryProvider: { dir },
            onLegacyIdentifierEncountered: { signals.modify { $0 += 1 } }
        )
        return (core, session)
    }

    private func legacy(_ path: String) -> NSFileProviderItemIdentifier {
        NSFileProviderItemIdentifier(ItemPath.identifier(for: path))
    }

    func testA031DomainKeepsServingItsPathIdentifiersAndReadsSucceed() async throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let calls = ThreadSafeBox<[String]>([])
        let signals = ThreadSafeBox(0)
        serveDrive(calls: calls)
        let (core, session) = try legacyCore(dir, signals: signals)
        defer { try? session.close() }

        // The root lists folders and files under exactly the identifiers 0.3.1 stored.
        let root = try await enumerateAll(try core.enumerator(for: .rootContainer))
        XCTAssertEqual(Set(root.map(\.itemIdentifier)), [legacy("/docs"), legacy("/notes.md")])
        XCTAssertTrue(root.allSatisfy { $0.parentItemIdentifier == .rootContainer })

        // A 0.3.1 folder identifier enumerates; its children name it as their parent.
        let docs = try await enumerateAll(try core.enumerator(for: legacy("/docs")))
        XCTAssertEqual(docs.map(\.itemIdentifier), [legacy("/docs/a.txt")])
        XCTAssertEqual(docs.first?.parentItemIdentifier, legacy("/docs"))

        // A 0.3.1 file identifier resolves to the same identifier, and its content downloads.
        let item = try await core.item(for: legacy("/docs/a.txt"))
        XCTAssertEqual(item.itemIdentifier, legacy("/docs/a.txt"))
        XCTAssertTrue(item.capabilities.contains(.allowsRenaming), "renamed by path, as 0.3.1 did")
        let fetched = try await core.fetchContents(for: legacy("/docs/a.txt"), version: nil, progress: Progress())
        XCTAssertEqual(try Data(contentsOf: fetched.url), Data("hello".utf8))
        XCTAssertEqual(fetched.item.itemIdentifier, legacy("/docs/a.txt"))
        let folder = try await core.item(for: legacy("/docs"))
        XCTAssertEqual(folder.itemIdentifier, legacy("/docs"))

        XCTAssertEqual(signals.value, 0, "serving 0.3.1 identifiers never asks macOS to re-enumerate")
        XCTAssertLessThanOrEqual(calls.value.count, 10, "\(calls.value)")
    }

    func testA031EditThenRenameCommitsTheEditFirstAndRenamesByPathAs031Did() async throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let calls = ThreadSafeBox<[String]>([])
        serveDrive(calls: calls)
        let (core, session) = try legacyCore(dir, signals: ThreadSafeBox(0))
        defer { try? session.close() }
        let contents = dir.appendingPathComponent("edited.txt")
        try Data("edited".utf8).write(to: contents)
        let base = NSFileProviderItemVersion(contentVersion: Data(version.utf8), metadataVersion: Data())

        // A queued 0.3.1 edit plus rename: the content is committed, the rename stays pending.
        let combined = try await core.modifyItem(
            identifier: legacy("/docs/a.txt"), parentIdentifier: legacy("/docs"), filename: "b.txt",
            baseVersion: base, changedFields: [.contents, .filename], contents: contents, progress: Progress()
        )
        XCTAssertTrue(calls.value.contains("finalizeWrite "), "the edit is committed: \(calls.value)")
        XCTAssertEqual(combined.item.itemIdentifier, legacy("/docs/a.txt"))
        XCTAssertEqual(combined.stillPendingFields, [.filename])

        // The rename then goes through by path and the item takes its new path identifier.
        let renamed = try await core.modifyItem(
            identifier: legacy("/docs/a.txt"), parentIdentifier: legacy("/docs"), filename: "b.txt",
            baseVersion: base, changedFields: [.filename], contents: nil, progress: Progress()
        )
        XCTAssertTrue(calls.value.contains("rename /docs/a.txt"))
        XCTAssertEqual(renamed.item.itemIdentifier, legacy("/docs/b.txt"))
        let item = try await core.item(for: legacy("/docs/a.txt"))
        XCTAssertTrue(item.capabilities.contains(.allowsRenaming), "0.3.1 files stay renamable")
    }

    func testARecreatedEnumeratorKeepsTheAnchorSoA031AnchorExpiresOnlyOnce() async throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let calls = ThreadSafeBox<[String]>([])
        serveDrive(calls: calls)
        let (core, session) = try legacyCore(dir, signals: ThreadSafeBox(0))
        defer { try? session.close() }
        let stale = NSFileProviderSyncAnchor(rawValue: Data(UUID().uuidString.utf8))
        let first = try core.enumerator(for: .rootContainer)
        let expired = await changes(first, from: stale)
        XCTAssertEqual((expired.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)
        _ = try await enumerateAll(first)
        var anchor = NSFileProviderSyncAnchor(rawValue: (first as! ProviderDirectoryEnumerator).currentPublishedAnchorData)
        // macOS drops and recreates enumerators; each new one must accept the anchor it holds.
        for _ in 0..<3 {
            let recreated = try core.enumerator(for: .rootContainer)
            let next = await changes(recreated, from: anchor)
            XCTAssertNil(next.error)
            XCTAssertTrue(next.deleted.isEmpty)
            anchor = try XCTUnwrap(next.nextAnchor)
        }
    }

    func testA031AnchorExpiresOnceAndChangeEnumerationThenConverges() async throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let calls = ThreadSafeBox<[String]>([])
        let signals = ThreadSafeBox(0)
        serveDrive(calls: calls)
        let (core, session) = try legacyCore(dir, signals: signals)
        defer { try? session.close() }
        let enumerator = try core.enumerator(for: .rootContainer)

        // 0.3.1 anchors were random UUIDs held in memory: an anchor from that process expires.
        let stale = await changes(enumerator, from: NSFileProviderSyncAnchor(rawValue: Data(UUID().uuidString.utf8)))
        XCTAssertEqual((stale.error as NSError?)?.code, NSFileProviderError.syncAnchorExpired.rawValue)

        // macOS then enumerates once and keeps every item it already had.
        let items = try await enumerateAll(enumerator)
        XCTAssertEqual(Set(items.map(\.itemIdentifier)), [legacy("/docs"), legacy("/notes.md")])
        var anchor = NSFileProviderSyncAnchor(rawValue: (enumerator as! ProviderDirectoryEnumerator).currentPublishedAnchorData)
        for _ in 0..<3 {
            let next = await changes(enumerator, from: anchor)
            XCTAssertNil(next.error)
            XCTAssertTrue(next.updated.isEmpty)
            XCTAssertTrue(next.deleted.isEmpty, "nothing 0.3.1 stored is deleted")
            anchor = try XCTUnwrap(next.nextAnchor)
        }
        XCTAssertEqual(signals.value, 0)
        XCTAssertLessThanOrEqual(calls.value.count, 6, "\(calls.value)")
    }

    func testIdentifiersFromANewerBuildAreOneCleanNoSuchItemInA031Domain() async throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let calls = ThreadSafeBox<[String]>([])
        let signals = ThreadSafeBox(0)
        serveDrive(calls: calls)
        let (core, session) = try legacyCore(dir, signals: signals)
        defer { try? session.close() }
        for identifier in [
            NSFileProviderItemIdentifier(ItemPath.directoryIdentifier(for: "/docs")),
            NSFileProviderItemIdentifier(ItemPath.fileIdentifier(for: fileId)),
            NSFileProviderItemIdentifier("p:not-base64!"),
        ] {
            do {
                _ = try await core.item(for: identifier)
                XCTFail("\(identifier.rawValue) must not resolve")
            } catch {
                XCTAssertEqual(providerError(error).code, NSFileProviderError.noSuchItem.rawValue)
            }
            XCTAssertThrowsError(try core.enumerator(for: identifier))
        }
        XCTAssertEqual(signals.value, 0, "no re-enumeration loop")
        XCTAssertTrue(calls.value.allSatisfy { !$0.hasPrefix("list") }, "no drive scan: \(calls.value)")
    }

    // MARK: Helpers

    private func tempDir() -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("ad-legacy-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private func enumerateAll(_ enumerator: NSFileProviderEnumerator) async throws -> [FileProviderItem] {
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

    private func changes(
        _ enumerator: NSFileProviderEnumerator,
        from anchor: NSFileProviderSyncAnchor
    ) async -> (updated: [FileProviderItem], deleted: [NSFileProviderItemIdentifier], nextAnchor: NSFileProviderSyncAnchor?, error: Error?) {
        await withCheckedContinuation { continuation in
            enumerator.enumerateChanges!(for: CollectingChangeObserver(continuation: continuation), from: anchor)
        }
    }
}
