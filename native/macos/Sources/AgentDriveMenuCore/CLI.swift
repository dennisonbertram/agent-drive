import Darwin
import Foundation

/// Finds the installed `agent-drive` without a shell or the user's login PATH.
public enum CLILocator {
    public static let systemDirectories = ["/opt/homebrew/bin", "/usr/local/bin"]

    public static func candidates(
        home: String, nvmVersions: [String], systemDirectories: [String] = systemDirectories
    ) -> [String] {
        let nvm = nvmVersions
            .compactMap { name -> (String, [Int])? in
                let parts = name.dropFirst().split(separator: ".").compactMap { Int($0) }
                return name.hasPrefix("v") && parts.count == 3 ? (name, parts) : nil
            }
            .sorted { $1.1.lexicographicallyPrecedes($0.1) }
            .map { "\(home)/.nvm/versions/node/\($0.0)/bin" }
        let directories = systemDirectories + ["\(home)/.volta/bin"] + nvm + [
            "\(home)/.npm-global/bin", "\(home)/Library/pnpm", "\(home)/.local/bin", "\(home)/.bun/bin",
        ]
        return directories.map { "\($0)/agent-drive" }
    }

    public static func locate(
        home: String, systemDirectories: [String] = systemDirectories, fileManager: FileManager = .default
    ) -> URL? {
        let versions = (try? fileManager.contentsOfDirectory(atPath: "\(home)/.nvm/versions/node")) ?? []
        return candidates(home: home, nvmVersions: versions, systemDirectories: systemDirectories)
            .first { fileManager.isExecutableFile(atPath: $0) }
            .map { URL(fileURLWithPath: $0) }
    }
}

public enum CLIEnvironment {
    /// The whole environment a CLI child gets: no inherited variables, so no `AGENT_DRIVE_*` keys.
    /// The CLI's own folder comes first so `#!/usr/bin/env node` finds the node it was installed with.
    public static func minimal(
        home: String, user: String, temporaryDirectory: String, cliDirectory: String
    ) -> [String: String] {
        [
            "HOME": home,
            "USER": user,
            "LOGNAME": user,
            "TMPDIR": temporaryDirectory,
            "PATH": ([cliDirectory] + CLILocator.systemDirectories + ["/usr/bin", "/bin", "/usr/sbin", "/sbin"])
                .joined(separator: ":"),
            "LANG": "en_US.UTF-8",
            "NO_COLOR": "1",
        ]
    }
}

/// Argument arrays for each CLI call. They are passed to the executable directly, never to a shell.
public enum CLICommand {
    public static let status = ["mount", "status", "--json"]
    public static let unmount = ["unmount"]

    public static func mount(driveId: String?) -> [String] { ["mount"] + drive(driveId) }

    public static func recentFiles(driveId: String?) -> [String] {
        ["ls", "--sort", "modified", "--limit", "10"] + drive(driveId)
    }

    public struct UploadPlan: Equatable, Sendable {
        public let arguments: [String]
        public let remotePath: String
    }

    /// Files go to `/uploads/<local date>/<name>` with `put` (create-only; `attempt` > 1 numbers the
    /// name after a conflict). Folders go to the same place with `backup --prefix`.
    public static func upload(
        localPath: String, isDirectory: Bool, date: Date, timeZone: TimeZone = .current,
        driveId: String?, attempt: Int
    ) -> UploadPlan {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        var name = String(String.UnicodeScalarView((localPath as NSString).lastPathComponent.unicodeScalars.map {
            $0 == "\\" || $0.properties.generalCategory == .control ? "_" : $0
        }))
        if name.isEmpty || name == "." || name == ".." { name = "upload" }
        if attempt > 1 {
            if let dot = name.dropFirst().firstIndex(of: ".") {
                name = "\(name[..<dot]) \(attempt)\(name[dot...])"
            } else {
                name = "\(name) \(attempt)"
            }
        }
        let remote = "/uploads/\(formatter.string(from: date))/\(name)"
        let arguments = isDirectory
            ? ["backup", localPath, "--prefix", remote]
            : ["put", localPath, remote]
        return UploadPlan(arguments: arguments + drive(driveId), remotePath: remote)
    }

    private static func drive(_ id: String?) -> [String] {
        id.flatMap(validDriveId).map { ["--drive", $0] } ?? []
    }
}

public struct CLIResult: Sendable {
    public let exitCode: Int32
    public let stdout: Data
    public let stderr: Data
    public let timedOut: Bool
    public var stderrText: String { String(decoding: stderr, as: UTF8.self) }
}

/// Runs one CLI process: absolute executable, argument array, explicit environment, capped output.
public enum CLIRunner {
    public static func run(
        executable: URL, arguments: [String], environment: [String: String],
        timeout: TimeInterval? = 60, outputLimit: Int = 256 * 1024, useTerminal: Bool = false
    ) async throws -> CLIResult {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(with: Result {
                    try runBlocking(executable, arguments, environment, timeout, outputLimit, useTerminal)
                })
            }
        }
    }

    private static func runBlocking(
        _ executable: URL, _ arguments: [String], _ environment: [String: String],
        _ timeout: TimeInterval?, _ limit: Int, _ useTerminal: Bool
    ) throws -> CLIResult {
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments
        process.environment = environment
        process.currentDirectoryURL = URL(fileURLWithPath: "/")
        process.standardInput = FileHandle.nullDevice
        let errorPipe = Pipe()
        process.standardError = errorPipe

        // `agent-drive mount` hands the mount to its login item only when stdout is a terminal.
        let outputRead: Int32
        let childOutput: FileHandle
        if useTerminal {
            var primary: Int32 = -1
            var secondary: Int32 = -1
            guard openpty(&primary, &secondary, nil, nil, nil) == 0 else { throw POSIXError(.EIO) }
            outputRead = primary
            childOutput = FileHandle(fileDescriptor: secondary, closeOnDealloc: true)
        } else {
            let pipe = Pipe()
            outputRead = dup(pipe.fileHandleForReading.fileDescriptor)
            childOutput = pipe.fileHandleForWriting
        }
        process.standardOutput = childOutput

        let stdout = CappedBuffer(limit: limit)
        let stderr = CappedBuffer(limit: limit)
        do {
            try process.run()
        } catch {
            close(outputRead)
            throw error
        }
        try? childOutput.close()
        try? errorPipe.fileHandleForWriting.close()

        let readers = DispatchGroup()
        let errorRead = errorPipe.fileHandleForReading.fileDescriptor
        for (fd, buffer, owned) in [(outputRead, stdout, true), (errorRead, stderr, false)] {
            readers.enter()
            DispatchQueue.global(qos: .utility).async {
                buffer.drain(fd)
                if owned { close(fd) }
                readers.leave()
            }
        }

        let timedOut = TimeoutFlag()
        if let timeout {
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                guard process.isRunning else { return }
                timedOut.set()
                process.terminate()
                DispatchQueue.global().asyncAfter(deadline: .now() + 3) {
                    if process.isRunning { kill(process.processIdentifier, SIGKILL) }
                }
            }
        }
        process.waitUntilExit()
        // ponytail: a grandchild that keeps our pipes open would block EOF; give up after 2 s.
        _ = readers.wait(timeout: .now() + 2)
        var output = stdout.data
        if useTerminal { output.removeAll { $0 == 0x0d } }
        return CLIResult(
            exitCode: process.terminationStatus, stdout: output, stderr: stderr.data, timedOut: timedOut.value
        )
    }
}

private final class CappedBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var storage = Data()
    private let limit: Int

    init(limit: Int) { self.limit = limit }

    var data: Data { lock.withLock { storage } }

    /// Reads to EOF (or EIO once a terminal's child side closes), keeping at most `limit` bytes.
    func drain(_ fd: Int32) {
        var chunk = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            let count = read(fd, &chunk, chunk.count)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { return }
            lock.withLock {
                let room = max(0, limit - storage.count)
                storage.append(contentsOf: chunk.prefix(min(room, count)))
            }
        }
    }
}

private final class TimeoutFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var flag = false
    var value: Bool { lock.withLock { flag } }
    func set() { lock.withLock { flag = true } }
}
