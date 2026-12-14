import XCTest
@testable import AgentDriveMenuCore

final class MountStatusTests: XCTestCase {
    func testParsesMountedStatus() throws {
        let json = #"{"installed":true,"state":"running","mounted":true,"driveId":"drv_123","driveName":"Research","mountpoint":"/Users/a/AgentDrive","log":"/Users/a/Library/Logs/agent-drive/mount.log"}"#
        let status = try XCTUnwrap(MountStatus.parse(Data(json.utf8)))
        XCTAssertEqual(status, MountStatus(
            installed: true, running: true, mounted: true,
            driveId: "drv_123", driveName: "Research", mountpoint: "/Users/a/AgentDrive", lastError: nil
        ))
    }

    func testRejectsOutputThatIsNotAStatusObject() {
        XCTAssertNil(MountStatus.parse(Data("Unknown option '--json'.".utf8)))
        XCTAssertNil(MountStatus.parse(Data(#"{"installed":"yes","state":"running","mounted":true}"#.utf8)))
        XCTAssertNil(MountStatus.parse(Data(#"{"installed":true,"state":"exploded","mounted":false}"#.utf8)))
        XCTAssertNil(MountStatus.parse(Data(#"[1,2]"#.utf8)))
    }

    func testDropsUnsafeFieldsInsteadOfTrustingThem() throws {
        let json = #"{"installed":true,"state":"running","mounted":true,"driveId":"../../etc","driveName":"Re\u0007search","mountpoint":"relative/path"}"#
        let status = try XCTUnwrap(MountStatus.parse(Data(json.utf8)))
        XCTAssertNil(status.driveId)
        XCTAssertNil(status.mountpoint)
        XCTAssertEqual(status.driveName, "Research")
    }
}

final class MenuStateTests: XCTestCase {
    private func status(
        installed: Bool = true, running: Bool = true, mounted: Bool = false, lastError: String? = nil
    ) -> MountStatus {
        MountStatus(
            installed: installed, running: running, mounted: mounted, driveId: "drv_1",
            driveName: "Research", mountpoint: "/Users/a/AgentDrive", lastError: lastError
        )
    }

    func testMapsEachStatusToOneState() {
        XCTAssertEqual(MenuState(status: status(mounted: true)),
                       .mounted(driveName: "Research", mountpoint: "/Users/a/AgentDrive"))
        XCTAssertEqual(MenuState(status: status(installed: false, running: false)), .stopped)
        XCTAssertEqual(MenuState(status: status(running: true)), .working(detail: nil))
        XCTAssertEqual(MenuState(status: status(running: false, lastError: "The drive key was revoked.")),
                       .needsAttention("The drive key was revoked."))
        XCTAssertEqual(MenuState(status: status(running: false)),
                       .needsAttention("The mount stopped. Choose Mount to start it again."))
    }

    func testFinderEnableStepIsShownAsTheOneThingToDo() {
        let waiting = status(running: true, lastError: CLIMessage.enablePromptFromCLI)
        XCTAssertEqual(MenuState(status: waiting), .needsAttention(CLIMessage.enableSentence))
    }

    func testTitlesAndIcons() {
        let mounted = MenuState.mounted(driveName: "Research", mountpoint: "/x")
        XCTAssertEqual(mounted.title, "Research is mounted")
        XCTAssertEqual(mounted.symbolName(uploading: false), "externaldrive.fill.badge.checkmark")
        XCTAssertEqual(mounted.symbolName(uploading: true), "externaldrive.badge.icloud")
        XCTAssertEqual(MenuState.stopped.title, "Not mounted")
        XCTAssertEqual(MenuState.stopped.symbolName(uploading: false), "externaldrive")
        XCTAssertEqual(MenuState.working(detail: nil).title, "Mounting…")
        XCTAssertEqual(MenuState.working(detail: nil).symbolName(uploading: false), "externaldrive.badge.icloud")
        XCTAssertEqual(MenuState.needsAttention("Log in first.").title, "Needs attention: Log in first.")
        XCTAssertEqual(MenuState.needsAttention("x").symbolName(uploading: false), "externaldrive.badge.exclamationmark")
        XCTAssertEqual(MenuState.cliMissing.symbolName(uploading: false), "externaldrive.badge.exclamationmark")
        XCTAssertEqual(MenuState.cliMissing.title, "Install the Agent Drive CLI to use this menu.")
        for state in [mounted, .stopped, .working(detail: nil), .needsAttention("x"), .cliMissing] {
            XCTAssertTrue(state.accessibilityLabel.hasPrefix("Agent Drive: "))
        }
    }
}

final class CLILocatorTests: XCTestCase {
    func testCandidatesCoverHomebrewVoltaAndNewestNvmFirst() {
        let candidates = CLILocator.candidates(home: "/Users/a", nvmVersions: ["v8.9.0", "v24.15.0", "v22.1.0", "notes"])
        XCTAssertEqual(Array(candidates.prefix(2)), ["/opt/homebrew/bin/agent-drive", "/usr/local/bin/agent-drive"])
        XCTAssertTrue(candidates.contains("/Users/a/.volta/bin/agent-drive"))
        let nvm = candidates.filter { $0.contains("/.nvm/") }
        XCTAssertEqual(nvm, [
            "/Users/a/.nvm/versions/node/v24.15.0/bin/agent-drive",
            "/Users/a/.nvm/versions/node/v22.1.0/bin/agent-drive",
            "/Users/a/.nvm/versions/node/v8.9.0/bin/agent-drive",
        ])
        XCTAssertTrue(candidates.allSatisfy { $0.hasPrefix("/") })
    }

    func testLocateReturnsFirstExecutableCandidate() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let bin = home.appendingPathComponent(".volta/bin")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true)
        let cli = bin.appendingPathComponent("agent-drive")
        try Data("#!/bin/sh\n".utf8).write(to: cli)
        XCTAssertNil(CLILocator.locate(home: home.path, systemDirectories: []))
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: cli.path)
        XCTAssertEqual(CLILocator.locate(home: home.path, systemDirectories: [])?.path, cli.path)
    }

    func testMinimalEnvironmentCarriesNoSecretsAndFindsNodeNextToTheCLI() {
        let env = CLIEnvironment.minimal(
            home: "/Users/a", user: "a", temporaryDirectory: "/tmp/x/",
            cliDirectory: "/Users/a/.nvm/versions/node/v24.15.0/bin"
        )
        XCTAssertEqual(Set(env.keys), ["HOME", "PATH", "USER", "LOGNAME", "TMPDIR", "LANG", "NO_COLOR"])
        XCTAssertTrue(env["PATH"]!.hasPrefix("/Users/a/.nvm/versions/node/v24.15.0/bin:"))
        XCTAssertFalse(env.keys.contains { $0.hasPrefix("AGENT_DRIVE") })
    }
}

final class CLICommandTests: XCTestCase {
    private let date = ISO8601DateFormatter().date(from: "2026-12-13T23:30:00Z")!
    private let utc = TimeZone(identifier: "UTC")!

    func testMountCommandsPassTheKnownDrive() {
        XCTAssertEqual(CLICommand.status, ["mount", "status", "--json"])
        XCTAssertEqual(CLICommand.mount(driveId: "drv_1"), ["mount", "--drive", "drv_1"])
        XCTAssertEqual(CLICommand.mount(driveId: nil), ["mount"])
        XCTAssertEqual(CLICommand.unmount, ["unmount"])
        XCTAssertEqual(CLICommand.recentFiles(driveId: "drv_1"),
                       ["ls", "--sort", "modified", "--limit", "10", "--drive", "drv_1"])
    }

    func testFileUploadGoesToTodaysUploadsFolderAsOneArgument() {
        let plan = CLICommand.upload(
            localPath: "/Users/a/My Report; $(rm -rf ~).pdf", isDirectory: false,
            date: date, timeZone: utc, driveId: "drv_1", attempt: 1
        )
        XCTAssertEqual(plan.remotePath, "/uploads/2026-12-13/My Report; $(rm -rf ~).pdf")
        XCTAssertEqual(plan.arguments, [
            "put", "/Users/a/My Report; $(rm -rf ~).pdf",
            "/uploads/2026-12-13/My Report; $(rm -rf ~).pdf", "--drive", "drv_1",
        ])
    }

    func testRetryAfterConflictPicksANumberedName() {
        let plan = CLICommand.upload(
            localPath: "/Users/a/notes.tar.gz", isDirectory: false,
            date: date, timeZone: utc, driveId: nil, attempt: 3
        )
        XCTAssertEqual(plan.remotePath, "/uploads/2026-12-13/notes 3.tar.gz")
        XCTAssertEqual(plan.arguments, ["put", "/Users/a/notes.tar.gz", "/uploads/2026-12-13/notes 3.tar.gz"])
        let dotfile = CLICommand.upload(
            localPath: "/Users/a/.env", isDirectory: false, date: date, timeZone: utc, driveId: nil, attempt: 2
        )
        XCTAssertEqual(dotfile.remotePath, "/uploads/2026-12-13/.env 2")
    }

    func testFolderUploadUsesBackupWithAPrefix() {
        let plan = CLICommand.upload(
            localPath: "/Users/a/Project\\X", isDirectory: true,
            date: date, timeZone: utc, driveId: "drv_1", attempt: 1
        )
        XCTAssertEqual(plan.remotePath, "/uploads/2026-12-13/Project_X")
        XCTAssertEqual(plan.arguments, [
            "backup", "/Users/a/Project\\X", "--prefix", "/uploads/2026-12-13/Project_X", "--drive", "drv_1",
        ])
    }

    func testUploadDateUsesTheLocalCalendarDay() {
        let plan = CLICommand.upload(
            localPath: "/a/b.txt", isDirectory: false, date: date,
            timeZone: TimeZone(identifier: "Asia/Tokyo")!, driveId: nil, attempt: 1
        )
        XCTAssertEqual(plan.remotePath, "/uploads/2026-12-14/b.txt")
    }

    func testInvalidDriveIdIsNeverPassed() {
        XCTAssertEqual(CLICommand.mount(driveId: "--key-file=/x"), ["mount"])
    }
}

final class RecentFilesTests: XCTestCase {
    func testParsesNewestFilesAndSkipsFoldersAndUnsafePaths() {
        let json = #"""
        {"items":[
          {"fileId":"f1","versionId":"v1","path":"/outputs/launch/video-final.mp4","createdAt":"2026-12-13T10:00:00.000Z"},
          {"kind":"folder","path":"/outputs","items":3,"createdAt":"2026-12-13T09:00:00.000Z"},
          {"fileId":"f2","versionId":"v2","path":"/../etc/passwd","createdAt":"2026-12-13T08:00:00.000Z"},
          {"fileId":"f3","versionId":"v3","path":"/notes.md","createdAt":"2026-12-12T08:00:00Z"}
        ],"nextCursor":null}
        """#
        let files = RecentFiles.parse(Data(json.utf8))
        XCTAssertEqual(files.map(\.path), ["/outputs/launch/video-final.mp4", "/notes.md"])
        XCTAssertEqual(files.map(\.name), ["video-final.mp4", "notes.md"])
        XCTAssertNotNil(files.first?.modified)
    }

    func testCapsTheList() {
        let items = (0..<30).map { #"{"path":"/f\#($0).txt","createdAt":"2026-12-13T10:00:00Z"}"# }
        let json = #"{"items":[\#(items.joined(separator: ","))]}"#
        XCTAssertEqual(RecentFiles.parse(Data(json.utf8)).count, 10)
        XCTAssertEqual(RecentFiles.parse(Data("not json".utf8)), [])
    }

    func testLocalURLStaysInsideTheMount() {
        XCTAssertEqual(RecentFiles.localURL(for: "/a/b c.txt", mountpoint: "/Users/a/AgentDrive")?.path,
                       "/Users/a/AgentDrive/a/b c.txt")
        XCTAssertNil(RecentFiles.localURL(for: "/a/../../x", mountpoint: "/Users/a/AgentDrive"))
        XCTAssertNil(RecentFiles.localURL(for: "relative", mountpoint: "/Users/a/AgentDrive"))
        XCTAssertNil(RecentFiles.localURL(for: "/a//b", mountpoint: "/Users/a/AgentDrive"))
    }
}

final class CLIMessageTests: XCTestCase {
    func testTakesOneCleanSentenceFromStderr() {
        let stderr = "\u{1B}[31mThe drive key was revoked.\u{1B}[0m\nHint: run agent-drive login\n"
        XCTAssertEqual(CLIMessage.sentence(from: stderr, fallback: "x"), "The drive key was revoked.")
        XCTAssertEqual(CLIMessage.sentence(from: "  \n\n", fallback: "Upload failed."), "Upload failed.")
    }

    func testRedactsAnythingThatLooksLikeASecret() {
        let line = "Failed with key adk_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd and https://x.y/s/1#k=secretpart"
        let sentence = CLIMessage.sentence(from: line, fallback: "x")
        XCTAssertFalse(sentence.contains("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"))
        XCTAssertFalse(sentence.contains("secretpart"))
    }

    func testCapsLength() {
        let long = String(repeating: "word ", count: 100)
        XCTAssertLessThanOrEqual(CLIMessage.sentence(from: long, fallback: "x").count, 160)
    }

    func testMapsKnownCLIOutcomes() {
        XCTAssertEqual(CLIMessage.sentence(from: "Agent Drive will mount by itself once you choose Enable.\n", fallback: "x"),
                       CLIMessage.enableSentence)
        XCTAssertEqual(CLIMessage.sentence(from: "Unknown option '--json'. To specify ...", fallback: "x"),
                       CLIMessage.updateSentence)
        XCTAssertTrue(CLIMessage.isConflict("A live file now exists at this path.\nCurrent version: v_1."))
        XCTAssertTrue(CLIMessage.isConflict("The resource already exists."))
        XCTAssertFalse(CLIMessage.isConflict("Network error."))
    }
}

final class CLIRunnerTests: XCTestCase {
    func testPassesArgumentsWithoutAShellAndOnlyTheGivenEnvironment() async throws {
        setenv("AGENT_DRIVE_KEY", "should-not-leak", 1)
        defer { unsetenv("AGENT_DRIVE_KEY") }
        let echo = try await CLIRunner.run(
            executable: URL(fileURLWithPath: "/bin/echo"), arguments: ["a b; $(whoami)", "*"],
            environment: ["PATH": "/usr/bin:/bin"]
        )
        XCTAssertEqual(String(decoding: echo.stdout, as: UTF8.self), "a b; $(whoami) *\n")
        let env = try await CLIRunner.run(
            executable: URL(fileURLWithPath: "/usr/bin/env"), arguments: [], environment: ["HOME": "/h"]
        )
        XCTAssertEqual(String(decoding: env.stdout, as: UTF8.self), "HOME=/h\n")
    }

    func testCapsOutputAndReportsExitCode() async throws {
        let result = try await CLIRunner.run(
            executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", "head -c 100000 /dev/zero; echo err >&2; exit 3"],
            environment: [:], outputLimit: 1_000
        )
        XCTAssertEqual(result.stdout.count, 1_000)
        XCTAssertEqual(String(decoding: result.stderr, as: UTF8.self), "err\n")
        XCTAssertEqual(result.exitCode, 3)
    }

    func testTerminalModeGivesTheChildATerminalStdout() async throws {
        let piped = try await CLIRunner.run(
            executable: URL(fileURLWithPath: "/bin/test"), arguments: ["-t", "1"], environment: [:]
        )
        XCTAssertNotEqual(piped.exitCode, 0)
        let tty = try await CLIRunner.run(
            executable: URL(fileURLWithPath: "/bin/test"), arguments: ["-t", "1"], environment: [:],
            useTerminal: true
        )
        XCTAssertEqual(tty.exitCode, 0)
    }

    func testTimeoutStopsTheChild() async throws {
        let start = Date()
        let result = try await CLIRunner.run(
            executable: URL(fileURLWithPath: "/bin/sleep"), arguments: ["10"], environment: [:], timeout: 0.3
        )
        XCTAssertTrue(result.timedOut)
        XCTAssertLessThan(Date().timeIntervalSince(start), 5)
    }
}
