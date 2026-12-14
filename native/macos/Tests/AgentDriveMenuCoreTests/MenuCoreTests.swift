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

    func testTargetsTheOnlyMountedDriveFolderAndNoneWhenSeveralAreMounted() throws {
        let one = #"{"installed":true,"state":"running","mounted":true,"mountpoint":"/Users/a/AgentDrive","drives":[{"id":"aaaaaaaa-1111-4111-8111-111111111111","name":"Notes","path":"/Users/a/AgentDrive/Notes"}]}"#
        let single = try XCTUnwrap(MountStatus.parse(Data(one.utf8)))
        XCTAssertEqual(single.targetDrive, MountedDrive(
            id: "aaaaaaaa-1111-4111-8111-111111111111", name: "Notes", path: "/Users/a/AgentDrive/Notes"
        ))
        let two = #"{"installed":true,"state":"running","mounted":true,"drives":[{"id":"a1","name":"A","path":"/Users/a/AgentDrive/A"},{"id":"b2","name":"B","path":"/Users/a/AgentDrive/B"},{"id":"../x","name":"X","path":"/x"}]}"#
        let several = try XCTUnwrap(MountStatus.parse(Data(two.utf8)))
        XCTAssertEqual(several.drives.map(\.id), ["a1", "b2"])
        XCTAssertNil(several.targetDrive, "uploads never guess between drives")
        var named = several
        named.driveId = "b2"
        XCTAssertEqual(named.targetDrive?.path, "/Users/a/AgentDrive/B")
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
        XCTAssertEqual(mounted.accessibilityLabel(uploading: 0), "Agent Drive: Research is mounted")
        XCTAssertEqual(mounted.accessibilityLabel(uploading: 1), "Agent Drive: Research is mounted, uploading 1 file")
        XCTAssertEqual(mounted.accessibilityLabel(uploading: 2), "Agent Drive: Research is mounted, uploading 2 files")
        XCTAssertEqual(MenuState.needsAttention("Log in first.").accessibilityLabel(uploading: 3),
                       "Agent Drive: Needs attention: Log in first, uploading 3 files")
        XCTAssertEqual(MenuState.stopped.accessibilityLabel(uploading: 0), "Agent Drive: Not mounted")
    }

    func testAFailedActionStaysVisibleUntilItsGoalIsReached() {
        let mountFailed = ActionFailure(action: .mount, sentence: "The drive key was revoked.")
        let stopped = status(installed: false, running: false)
        XCTAssertEqual(MenuState.resolve(status: stopped, failure: mountFailed).0,
                       .needsAttention("The drive key was revoked."))
        XCTAssertEqual(MenuState.resolve(status: stopped, failure: mountFailed).1, mountFailed)
        XCTAssertEqual(MenuState.resolve(status: status(running: true), failure: mountFailed).0,
                       .needsAttention("The drive key was revoked."))
        let mounted = MenuState.resolve(status: status(mounted: true), failure: mountFailed)
        XCTAssertEqual(mounted.0, .mounted(driveName: "Research", mountpoint: "/Users/a/AgentDrive"))
        XCTAssertNil(mounted.1)

        let unmountFailed = ActionFailure(action: .unmount, sentence: "Another mount is running.")
        XCTAssertEqual(MenuState.resolve(status: status(mounted: true), failure: unmountFailed).0,
                       .needsAttention("Another mount is running."))
        XCTAssertNil(MenuState.resolve(status: stopped, failure: unmountFailed).1)
        XCTAssertEqual(MenuState.resolve(status: stopped, failure: nil).0, .stopped)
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

    func testMinimalEnvironmentCarriesNoSecretsAndUsesOnlyTheGivenDirectories() {
        let env = CLIEnvironment.minimal(
            home: "/Users/a", user: "a", temporaryDirectory: "/tmp/x/",
            pathDirectories: ["/Users/a/.nvm/versions/node/v24.15.0/bin", "/usr/bin", "/bin"]
        )
        XCTAssertEqual(Set(env.keys), ["HOME", "PATH", "USER", "LOGNAME", "TMPDIR", "LANG", "NO_COLOR"])
        XCTAssertEqual(env["PATH"], "/Users/a/.nvm/versions/node/v24.15.0/bin:/usr/bin:/bin")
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
        let folder = CLICommand.uploadFolder(date: date, timeZone: utc)
        XCTAssertEqual(folder, "/uploads/2026-12-13")
        let local = "/Users/a/My Report; $(rm -rf ~).pdf"
        let remote = "\(folder)/\(CLICommand.uploadName(localPath: local, attempt: 1))"
        XCTAssertEqual(remote, "/uploads/2026-12-13/My Report; $(rm -rf ~).pdf")
        XCTAssertEqual(CLICommand.upload(localPath: local, isDirectory: false, remotePath: remote, driveId: "drv_1"),
                       ["put", local, remote, "--drive", "drv_1"])
        XCTAssertEqual(CLICommand.listFolder(folder, driveId: "drv_1"),
                       ["ls", "--folder", "/uploads/2026-12-13", "--all", "--drive", "drv_1"])
    }

    func testNumberedNames() {
        XCTAssertEqual(CLICommand.uploadName(localPath: "/Users/a/notes.tar.gz", attempt: 3), "notes 3.tar.gz")
        XCTAssertEqual(CLICommand.uploadName(localPath: "/Users/a/.env", attempt: 2), ".env 2")
        XCTAssertEqual(CLICommand.uploadName(localPath: "/Users/a/Project\\X", attempt: 1), "Project_X")
    }

    func testFolderUploadUsesBackupWithItsOwnPrefix() {
        XCTAssertEqual(
            CLICommand.upload(localPath: "/Users/a/Project", isDirectory: true,
                              remotePath: "/uploads/2026-12-13/Project 2", driveId: "drv_1"),
            ["backup", "/Users/a/Project", "--prefix", "/uploads/2026-12-13/Project 2", "--drive", "drv_1"]
        )
        let listing = Data(#"{"items":[{"kind":"folder","path":"/uploads/d/Project","items":2},{"path":"/uploads/d/Project 2.txt"}],"nextCursor":null}"#.utf8)
        let existing = try! XCTUnwrap(CLICommand.names(inListing: listing))
        XCTAssertEqual(existing, ["Project", "Project 2.txt"])
        XCTAssertEqual(CLICommand.freeFolderName(localPath: "/a/Project", existing: existing, reserved: []), "Project 2")
        XCTAssertEqual(CLICommand.freeFolderName(localPath: "/a/Project", existing: existing, reserved: ["Project 2"]),
                       "Project 3")
        XCTAssertEqual(CLICommand.freeFolderName(localPath: "/a/New", existing: existing, reserved: []), "New")
        XCTAssertNil(CLICommand.names(inListing: Data("oops".utf8)))
    }

    func testUploadDateUsesTheLocalCalendarDay() {
        XCTAssertEqual(CLICommand.uploadFolder(date: date, timeZone: TimeZone(identifier: "Asia/Tokyo")!),
                       "/uploads/2026-12-14")
    }

    func testUploadsNeverRunWithoutAValidDrive() {
        XCTAssertEqual(CLICommand.mount(driveId: "--key-file=/x"), ["mount"])
        XCTAssertNil(CLICommand.upload(localPath: "/a", isDirectory: false, remotePath: "/uploads/d/a", driveId: ""))
        XCTAssertNil(CLICommand.upload(localPath: "/a", isDirectory: false, remotePath: "/uploads/d/a", driveId: "-x"))
        XCTAssertNil(CLICommand.listFolder("/uploads/d", driveId: "../x"))
    }

    func testTimeoutScalesWithSize() {
        XCTAssertEqual(UploadTimeout.seconds(bytes: 0, isDirectory: false), 600)
        XCTAssertEqual(UploadTimeout.seconds(bytes: 1024 * 1024 * 1024, isDirectory: false), 600 + 8192)
        XCTAssertEqual(UploadTimeout.seconds(bytes: 0, isDirectory: true), 4 * 3600)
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
