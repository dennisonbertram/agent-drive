import XCTest
@testable import AgentDriveMenuCore

final class QuickSearchQueryTests: XCTestCase {
    func testQueryIsOneArgumentThatCanNeverBeAFlag() throws {
        XCTAssertEqual(
            QuickSearch.arguments(query: "-rf", driveId: "drv_1"),
            ["search", "--drive", "drv_1", "--limit", "20", "--query=-rf"]
        )
        XCTAssertEqual(QuickSearch.arguments(query: "--drive evil", driveId: "drv_1")?.last, "--query=--drive evil")
        XCTAssertEqual(QuickSearch.arguments(query: "q3 report", driveId: "drv_1")?.count, 6)
        XCTAssertNil(QuickSearch.arguments(query: "x", driveId: "--all"), "an invalid drive ID never reaches the CLI")
    }

    func testQueryTextIsTrimmedFlattenedAndCapped() throws {
        XCTAssertNil(QuickSearch.query(from: ""))
        XCTAssertNil(QuickSearch.query(from: "  \n\t "))
        XCTAssertEqual(QuickSearch.query(from: "  plan\nnotes\r\n2026 "), "plan notes 2026")
        XCTAssertEqual(QuickSearch.query(from: "a\u{0}b\u{1B}c\u{202E}d"), "abcd")
        XCTAssertEqual(QuickSearch.query(from: "résumé 東京 📁"), "résumé 東京 📁")
        let long = try XCTUnwrap(QuickSearch.query(from: String(repeating: "é", count: 5_000)))
        XCTAssertEqual(long.utf16.count, QuickSearch.queryLimit)
        let emoji = try XCTUnwrap(QuickSearch.query(from: String(repeating: "📁", count: 100)))
        XCTAssertEqual(emoji.utf16.count, QuickSearch.queryLimit, "the cap never splits a character")
    }
}

final class QuickSearchResultTests: XCTestCase {
    let notes = MountedDrive(id: "a1", name: "Notes", path: "/Users/a/AgentDrive/Notes")
    let work = MountedDrive(id: "b2", name: "Work", path: "/Users/a/AgentDrive/Work")

    private func page(_ paths: [String]) -> Data {
        let items = paths.map { #"{"id":"v","path":"\#($0)","wrappedKey":"secret","createdAt":"2026-01-01T00:00:00Z"}"# }
        return Data(#"{"items":[\#(items.joined(separator: ","))],"nextCursor":null}"#.utf8)
    }

    func testParsesASearchPageAndDropsUnsafePaths() throws {
        let hits = try XCTUnwrap(QuickSearch.parse(page(["/docs/a.md", "../etc/passwd", "/x/../y", "/docs/a.md", "/b.txt"]), drive: notes))
        XCTAssertEqual(hits.map(\.path), ["/docs/a.md", "/b.txt"], "unsafe paths are dropped and versions of one file collapse")
        XCTAssertEqual(hits.first?.drive, notes)
        XCTAssertEqual(hits.first?.name, "a.md")
        XCTAssertNil(QuickSearch.parse(Data("Unknown command".utf8), drive: notes))
        XCTAssertNil(QuickSearch.parse(Data(#"{"nope":1}"#.utf8), drive: notes))
    }

    func testMergeInterleavesDrivesAndCapsTheList() {
        let a = (0..<35).map { SearchHit(drive: notes, path: "/a\($0)") }
        let b = (0..<3).map { SearchHit(drive: work, path: "/b\($0)") }
        let merged = QuickSearch.merge([a, b])
        XCTAssertEqual(merged.count, QuickSearch.resultLimit)
        XCTAssertEqual(merged.prefix(4).map(\.path), ["/a0", "/b0", "/a1", "/b1"])
        XCTAssertEqual(merged.filter { $0.drive == work }.count, 3, "a smaller drive is never crowded out")
        XCTAssertEqual(QuickSearch.merge([[], []]), [])
    }

    func testOutcomeStates() {
        let hit = SearchHit(drive: notes, path: "/a")
        XCTAssertEqual(QuickSearch.outcome([.hits([]), .hits([])]), .message("No matches"))
        XCTAssertEqual(QuickSearch.outcome([.hits([hit]), .failed("boom")]), .results([hit]))
        XCTAssertEqual(QuickSearch.outcome([.failed("Unknown option '--query'")]), .message(CLIMessage.updateSentence))
        XCTAssertEqual(
            QuickSearch.outcome([.failed("Error: drive key ad_live_0123456789_abcdefghij_KLMNOPQRST is revoked")]),
            .message("Error: drive key … is revoked")
        )
        XCTAssertEqual(QuickSearch.outcome([.failed("")]), .message("Search did not work. Try again."))
    }

    func testDrivesToSearchAndUnavailableStates() {
        var status = MountStatus(
            installed: true, running: true, mounted: true, driveId: "a1", driveName: "Notes",
            mountpoint: "/Users/a/AgentDrive", lastError: nil, drives: [notes, work]
        )
        XCTAssertEqual(QuickSearch.drives(in: status), [notes, work])
        status.drives = []
        XCTAssertEqual(QuickSearch.drives(in: status), [MountedDrive(id: "a1", name: "Notes", path: "/Users/a/AgentDrive")],
                       "an older status without drives falls back to the single drive")
        status.mounted = false
        XCTAssertEqual(QuickSearch.drives(in: status), [])
        XCTAssertEqual(QuickSearch.drives(in: nil), [])

        XCTAssertEqual(QuickSearch.unavailableSentence(state: .stopped, status: status),
                       "Agent Drive is not mounted. Mount it from the menu.")
        XCTAssertEqual(QuickSearch.unavailableSentence(state: .cliMissing, status: nil),
                       "Install the Agent Drive CLI: npm install -g @dennisonbertram/agent-drive")
        status.mounted = true
        XCTAssertNil(QuickSearch.unavailableSentence(state: .mounted(driveName: "Notes", mountpoint: "/x"), status: status))
    }

    func testRowsAreSanitizedAndNameTheDriveOnlyWhenSeveral() {
        let hit = SearchHit(drive: notes, path: "/plans/2026/q1\u{1B}[31m.md")
        XCTAssertEqual(QuickSearch.row(hit, showDrive: false).title, "q1.md")
        XCTAssertEqual(QuickSearch.row(hit, showDrive: false).detail, "/plans/2026")
        XCTAssertEqual(QuickSearch.row(hit, showDrive: true).detail, "Notes · /plans/2026")
        let secret = SearchHit(drive: notes, path: "/keys/ad_live_0123456789_abcdefghij_KLMNOPQRST.txt")
        XCTAssertFalse(QuickSearch.row(secret, showDrive: false).title.contains("0123456789_abcdefghij"))
        let long = SearchHit(drive: notes, path: "/" + String(repeating: "n", count: 400))
        XCTAssertLessThanOrEqual(QuickSearch.row(long, showDrive: false).title.count, 80)
        XCTAssertEqual(QuickSearch.row(SearchHit(drive: notes, path: "/top.md"), showDrive: false).detail, "/")
    }
}

final class SearchSessionTests: XCTestCase {
    func testEveryChangeStartsANewGenerationAndOldResultsAreDropped() {
        var session = SearchSession()
        guard case let .search(first, generation: one) = session.edit("rep") else { return XCTFail() }
        XCTAssertEqual(first, "rep")
        XCTAssertEqual(session.edit("rep "), .unchanged, "trailing space does not restart a search")
        guard case let .search(_, generation: two) = session.edit("report") else { return XCTFail() }
        XCTAssertFalse(session.isCurrent(one), "results for 'rep' arriving late are ignored")
        XCTAssertTrue(session.isCurrent(two))
        XCTAssertEqual(session.edit("   "), .clear)
        XCTAssertFalse(session.isCurrent(two), "clearing the field drops the running search")
        XCTAssertEqual(session.edit(""), .unchanged)
        guard case .search = session.edit("report") else { return XCTFail("the same text searches again after a clear") }
        session.reset()
        guard case .search = session.edit("report") else { return XCTFail("reopening the panel searches again") }
    }
}

final class QuickSearchTargetTests: TemporaryFolderTestCase {
    func testOpensOnlyInsideTheMountedFolder() throws {
        let home = root!
        let storage = home.appendingPathComponent("Library/CloudStorage/AgentDrive-x")
        let drive = storage.appendingPathComponent("Notes")
        let manager = FileManager.default
        try manager.createDirectory(at: drive.appendingPathComponent("docs/Tool.app"), withIntermediateDirectories: true)
        try Data().write(to: drive.appendingPathComponent("docs/a.txt"))
        try manager.createSymbolicLink(at: drive.appendingPathComponent("escape"), withDestinationURL: URL(fileURLWithPath: "/etc"))
        let real = try XCTUnwrap(FileTrust.realPath(drive.path))
        let notes = MountedDrive(id: "a1", name: "Notes", path: drive.path)
        func target(_ path: String) -> FinderTarget? {
            QuickSearch.target(for: SearchHit(drive: notes, path: path), home: home.path)
        }

        XCTAssertEqual(target("/docs/a.txt"), .reveal("\(real)/docs/a.txt"))
        XCTAssertEqual(target("/docs"), .open("\(real)/docs"))
        XCTAssertEqual(target("/docs/Tool.app"), .reveal("\(real)/docs/Tool.app"),
                       "an app bundle is only ever selected in Finder, never launched")
        XCTAssertEqual(target("/docs/not-downloaded.txt"), .open("\(real)/docs"),
                       "a file Finder has not listed yet opens its folder")
        XCTAssertEqual(target("/escape/passwd"), .open(real),
                       "a link out of the drive is never followed")
        XCTAssertNil(QuickSearch.target(
            for: SearchHit(drive: MountedDrive(id: "a1", name: "N", path: "/etc"), path: "/passwd"), home: home.path
        ))
    }
}
