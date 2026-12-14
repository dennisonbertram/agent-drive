import XCTest
@testable import AgentDriveMenuCore

/// A fresh temporary folder per test.
class TemporaryFolderTestCase: XCTestCase {
    var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: root.path)
        try? FileManager.default.removeItem(at: root)
    }

    func makeExecutable(_ url: URL, mode: Int = 0o755) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("#!/bin/sh\n".utf8).write(to: url)
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }
}

final class CLITrustTests: TemporaryFolderTestCase {
    func testFindsATrustedCLIWithItsNode() throws {
        let bin = root.appendingPathComponent(".volta/bin")
        XCTAssertEqual(CLILocator.locate(home: root.path, systemDirectories: []), .missing)
        try makeExecutable(bin.appendingPathComponent("agent-drive"))
        try makeExecutable(bin.appendingPathComponent("node"))
        guard case let .found(executable, directories) = CLILocator.locate(home: root.path, systemDirectories: [])
        else { return XCTFail("expected a trusted CLI") }
        XCTAssertEqual(executable, bin.appendingPathComponent("agent-drive").path)
        XCTAssertEqual(directories.first, bin.path)
        XCTAssertTrue(directories.contains("/usr/bin"))
    }

    func testRefusesAWorldWritableFolderAndNamesThePath() throws {
        let bin = root.appendingPathComponent(".volta/bin")
        try makeExecutable(bin.appendingPathComponent("agent-drive"))
        try makeExecutable(bin.appendingPathComponent("node"))
        try FileManager.default.setAttributes([.posixPermissions: 0o777], ofItemAtPath: bin.path)
        XCTAssertEqual(CLILocator.locate(home: root.path, systemDirectories: []),
                       .untrusted(bin.appendingPathComponent("agent-drive").path))
    }

    func testRefusesAGroupWritableFolderOutsideTheAdminGroup() throws {
        let bin = root.appendingPathComponent(".volta/bin")
        try makeExecutable(bin.appendingPathComponent("agent-drive"))
        try makeExecutable(bin.appendingPathComponent("node"))
        try FileManager.default.setAttributes([.posixPermissions: 0o775], ofItemAtPath: bin.path)
        var info = stat()
        XCTAssertEqual(lstat(bin.path, &info), 0)
        try XCTSkipIf(info.st_gid == 80, "temporary folder belongs to the admin group")
        XCTAssertEqual(CLILocator.locate(home: root.path, systemDirectories: []),
                       .untrusted(bin.appendingPathComponent("agent-drive").path))
    }

    func testRefusesAWritableOrNonExecutableCLI() throws {
        let bin = root.appendingPathComponent(".volta/bin")
        let cli = bin.appendingPathComponent("agent-drive")
        try makeExecutable(cli, mode: 0o757)
        try makeExecutable(bin.appendingPathComponent("node"))
        XCTAssertEqual(CLILocator.locate(home: root.path, systemDirectories: []), .untrusted(cli.path))
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: cli.path)
        XCTAssertEqual(CLILocator.locate(home: root.path, systemDirectories: []), .untrusted(cli.path))
    }

    func testRefusesACLIWithoutATrustedNode() throws {
        let bin = root.appendingPathComponent(".volta/bin")
        let cli = bin.appendingPathComponent("agent-drive")
        try makeExecutable(cli)
        XCTAssertEqual(CLILocator.locate(home: root.path, systemDirectories: []), .untrusted(cli.path))
        try makeExecutable(bin.appendingPathComponent("node"), mode: 0o777)
        XCTAssertEqual(CLILocator.locate(home: root.path, systemDirectories: []), .untrusted(cli.path))
    }

    func testChecksTheRealFileBehindALink() throws {
        let real = root.appendingPathComponent("shared/cli.js")
        try makeExecutable(real)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o777], ofItemAtPath: real.deletingLastPathComponent().path
        )
        let bin = root.appendingPathComponent(".volta/bin")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true)
        let link = bin.appendingPathComponent("agent-drive")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        try makeExecutable(bin.appendingPathComponent("node"))
        XCTAssertFalse(FileTrust.isTrustedExecutable(link.path))
        XCTAssertEqual(CLILocator.locate(home: root.path, systemDirectories: []), .untrusted(link.path))
    }

    func testUntrustedSystemFoldersStayOffThePath() throws {
        let bin = root.appendingPathComponent(".volta/bin")
        try makeExecutable(bin.appendingPathComponent("agent-drive"))
        try makeExecutable(bin.appendingPathComponent("node"))
        let shared = root.appendingPathComponent("shared-bin")
        try FileManager.default.createDirectory(at: shared, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o777], ofItemAtPath: shared.path)
        guard case let .found(_, directories) = CLILocator.locate(home: root.path, systemDirectories: [shared.path])
        else { return XCTFail("expected a trusted CLI") }
        XCTAssertFalse(directories.contains(shared.path))
    }
}

final class FileIdentityTests: TemporaryFolderTestCase {
    func testAcceptsFilesAndFoldersAndRejectsLinksAndSpecialFiles() throws {
        let file = root.appendingPathComponent("a.txt")
        try Data("hi".utf8).write(to: file)
        XCTAssertEqual(try FileIdentity.capture(file.path).get().isDirectory, false)
        XCTAssertEqual(try FileIdentity.capture(root.path).get().isDirectory, true)

        let link = root.appendingPathComponent("link.txt")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
        XCTAssertEqual(FileIdentity.capture(link.path),
                       .failure(.init(sentence: "link.txt is a link; drop the original instead.")))

        let fifo = root.appendingPathComponent("pipe")
        XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
        XCTAssertEqual(FileIdentity.capture(fifo.path), .failure(.init(sentence: "pipe is not a file or folder.")))
        XCTAssertEqual(FileIdentity.capture(root.appendingPathComponent("gone").path),
                       .failure(.init(sentence: "gone no longer exists.")))
    }

    func testNoticesAChangeBeforeUpload() throws {
        let file = root.appendingPathComponent("a.txt")
        try Data("hi".utf8).write(to: file)
        let identity = try FileIdentity.capture(file.path).get()
        XCTAssertNil(identity.changeSentence(at: file.path))
        try Data("changed".utf8).write(to: file)
        XCTAssertEqual(identity.changeSentence(at: file.path), "a.txt changed after it was dropped; drop it again.")
        try FileManager.default.removeItem(at: file)
        try FileManager.default.createSymbolicLink(at: file, withDestinationURL: root)
        XCTAssertEqual(identity.changeSentence(at: file.path), "a.txt is a link; drop the original instead.")
    }
}

final class FinderLocationTests: TemporaryFolderTestCase {
    func testOnlyOpensARealFolderInsideHome() throws {
        let home = root!
        let storage = home.appendingPathComponent("Library/CloudStorage/AgentDrive-x")
        try FileManager.default.createDirectory(at: storage.appendingPathComponent("docs"), withIntermediateDirectories: true)
        try Data().write(to: storage.appendingPathComponent("docs/a.txt"))
        let link = home.appendingPathComponent("AgentDrive")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: storage)
        let app = home.appendingPathComponent("Evil.app")
        try FileManager.default.createDirectory(at: app, withIntermediateDirectories: true)

        let real = try XCTUnwrap(FileTrust.realPath(storage.path))
        XCTAssertEqual(FinderLocation.driveFolder(mountpoint: link.path, home: home.path)?.path, real)
        XCTAssertNil(FinderLocation.driveFolder(mountpoint: app.path, home: home.path))
        XCTAssertNil(FinderLocation.driveFolder(mountpoint: "/Applications", home: home.path))
        XCTAssertNil(FinderLocation.driveFolder(
            mountpoint: storage.appendingPathComponent("docs/a.txt").path, home: home.path
        ))
        XCTAssertNil(FinderLocation.driveFolder(mountpoint: home.appendingPathComponent("missing").path, home: home.path))

        XCTAssertEqual(FinderLocation.file(path: "/docs/a.txt", mountpoint: link.path, home: home.path)?.path,
                       "\(real)/docs/a.txt")
        try FileManager.default.createSymbolicLink(
            at: storage.appendingPathComponent("escape"), withDestinationURL: URL(fileURLWithPath: "/etc")
        )
        XCTAssertNil(FinderLocation.file(path: "/escape", mountpoint: link.path, home: home.path))
    }
}

final class DisplayRedactionTests: XCTestCase {
    func testFileNamesAndHyphenatedTokensAreRedacted() {
        let shown = CLIMessage.display("report#k=AbCdEf-secret.pdf")
        XCTAssertFalse(shown.contains("AbCdEf-secret"))
        let token = "ad-live-0123456789-abcdefghij-KLMNOPQRST"
        XCTAssertFalse(CLIMessage.display("key \(token) leaked").contains(token))
        XCTAssertFalse(CLIMessage.display("key ad_live_0123456789_abcdefghij_KLMNOPQRST").contains("0123456789_abcdefghij"))
        XCTAssertEqual(CLIMessage.display("notes.md"), "notes.md")
        XCTAssertEqual(CLIMessage.display("a\u{1B}[2Kb\nc"), "abc")
    }
}

final class CLIRunnerCleanupTests: XCTestCase {
    func testAGrandchildHoldingThePipeIsStoppedAndDoesNotHang() async throws {
        let start = Date()
        let result = try await CLIRunner.run(
            executable: URL(fileURLWithPath: "/bin/sh"), arguments: ["-c", "sleep 30 & echo $!"], environment: [:]
        )
        XCTAssertLessThan(Date().timeIntervalSince(start), 6)
        let pid = try XCTUnwrap(pid_t(String(decoding: result.stdout, as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)))
        var gone = false
        for _ in 0..<40 where !gone {
            gone = kill(pid, 0) != 0
            if !gone { try await Task.sleep(nanoseconds: 50_000_000) }
        }
        XCTAssertTrue(gone, "the grandchild still runs")
    }

    func testCancellingTheTaskStopsTheProcessGroup() async throws {
        let start = Date()
        let task = Task {
            try await CLIRunner.run(
                executable: URL(fileURLWithPath: "/bin/sh"), arguments: ["-c", "sleep 30; echo late"],
                environment: [:], timeout: nil
            )
        }
        try await Task.sleep(nanoseconds: 300_000_000)
        task.cancel()
        let result = try await task.value
        XCTAssertTrue(result.cancelled)
        XCTAssertTrue(result.stdout.isEmpty)
        XCTAssertLessThan(Date().timeIntervalSince(start), 6)
    }

    func testAMissingExecutableThrows() async {
        do {
            _ = try await CLIRunner.run(
                executable: URL(fileURLWithPath: "/nonexistent/agent-drive"), arguments: [], environment: [:]
            )
            XCTFail("expected an error")
        } catch {}
    }
}
