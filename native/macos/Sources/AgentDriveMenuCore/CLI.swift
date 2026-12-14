import Darwin
import Foundation

/// Where the CLI is, or why it can't be used.
public enum CLILocation: Equatable, Sendable {
    /// `pathDirectories` are the trusted directories for the child's PATH, the CLI's own first.
    case found(executable: String, pathDirectories: [String])
    /// Every candidate that exists failed the ownership/permission checks; this is the first one.
    case untrusted(String)
    case missing
}

/// Finds the installed `agent-drive` without a shell or the user's login PATH.
public enum CLILocator {
    public static let systemDirectories = ["/opt/homebrew/bin", "/usr/local/bin"]
    static let basePath = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]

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

    /// The first candidate whose CLI, its folder and the `node` it would run all pass `FileTrust`.
    public static func locate(
        home: String, systemDirectories: [String] = systemDirectories, fileManager: FileManager = .default
    ) -> CLILocation {
        let versions = (try? fileManager.contentsOfDirectory(atPath: "\(home)/.nvm/versions/node")) ?? []
        var firstUntrusted: String?
        for path in candidates(home: home, nvmVersions: versions, systemDirectories: systemDirectories) {
            var info = stat()
            guard lstat(path, &info) == 0 else { continue }
            let directory = (path as NSString).deletingLastPathComponent
            var pathDirectories: [String] = []
            for candidate in [directory] + systemDirectories + basePath
            where !pathDirectories.contains(candidate) && FileTrust.isTrustedDirectory(candidate) {
                pathDirectories.append(candidate)
            }
            // `#!/usr/bin/env node` runs the first node on PATH; it must be trusted too.
            let node: String? = pathDirectories.map { "\($0)/node" }.first(where: { (path: String) in
                access(path, X_OK) == 0
            })
            if pathDirectories.first == directory, FileTrust.isTrustedExecutable(path),
               let node, FileTrust.isTrustedExecutable(node) {
                return .found(executable: path, pathDirectories: pathDirectories)
            }
            if firstUntrusted == nil { firstUntrusted = path }
        }
        return firstUntrusted.map { .untrusted($0) } ?? .missing
    }
}

/// Ownership and permission checks for anything the app executes.
public enum FileTrust {
    static let adminGroup: gid_t = 80

    /// A regular executable file (after resolving links) that only its owner can change, in a
    /// folder chain only their owners can change. Owners must be this user or root.
    public static func isTrustedExecutable(_ path: String, uid: uid_t = getuid()) -> Bool {
        guard let real = realPath(path) else { return false }
        var info = stat()
        guard lstat(real, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o111 != 0,
              safeOwnerAndMode(info, uid: uid)
        else { return false }
        return ancestorsTrusted((real as NSString).deletingLastPathComponent, uid: uid)
    }

    public static func isTrustedDirectory(_ path: String, uid: uid_t = getuid()) -> Bool {
        guard let real = realPath(path) else { return false }
        return ancestorsTrusted(real, uid: uid)
    }

    static func realPath(_ path: String) -> String? {
        guard let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    private static func ancestorsTrusted(_ directory: String, uid: uid_t) -> Bool {
        var current = directory
        while true {
            var info = stat()
            guard lstat(current, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, safeOwnerAndMode(info, uid: uid)
            else { return false }
            if current == "/" { return true }
            current = (current as NSString).deletingLastPathComponent
        }
    }

    /// Never world-writable. Group-writable only for the `admin` group: Homebrew's default
    /// `/opt/homebrew/bin` is `admin`-writable, and admins can already change anything with sudo.
    private static func safeOwnerAndMode(_ info: stat, uid: uid_t) -> Bool {
        guard info.st_uid == uid || info.st_uid == 0, info.st_mode & 0o002 == 0 else { return false }
        return info.st_mode & 0o020 == 0 || info.st_gid == adminGroup
    }
}

public enum CLIEnvironment {
    /// The whole environment a CLI child gets: no inherited variables, so no `AGENT_DRIVE_*` keys.
    public static func minimal(
        home: String, user: String, temporaryDirectory: String, pathDirectories: [String]
    ) -> [String: String] {
        [
            "HOME": home,
            "USER": user,
            "LOGNAME": user,
            "TMPDIR": temporaryDirectory,
            "PATH": pathDirectories.joined(separator: ":"),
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

    /// Lists the immediate children of a folder, to pick a free name for a folder upload.
    public static func listFolder(_ folder: String, driveId: String) -> [String]? {
        guard let id = validDriveId(driveId) else { return nil }
        return ["ls", "--folder", folder, "--all", "--drive", id]
    }

    /// `/uploads/<local date>`.
    public static func uploadFolder(date: Date, timeZone: TimeZone = .current) -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        return "/uploads/\(formatter.string(from: date))"
    }

    /// The remote name for a local item; `attempt` > 1 numbers it ("notes 2.tar.gz").
    public static func uploadName(localPath: String, attempt: Int) -> String {
        var name = String(String.UnicodeScalarView((localPath as NSString).lastPathComponent.unicodeScalars.map {
            $0 == "\\" || $0.properties.generalCategory == .control ? "_" : $0
        }))
        if name.isEmpty || name == "." || name == ".." { name = "upload" }
        guard attempt > 1 else { return name }
        if let dot = name.dropFirst().firstIndex(of: ".") { return "\(name[..<dot]) \(attempt)\(name[dot...])" }
        return "\(name) \(attempt)"
    }

    /// Files use `put` (create-only); folders use `backup --prefix`. Nil without a valid drive ID,
    /// so the CLI never falls back to its default drive.
    public static func upload(
        localPath: String, isDirectory: Bool, remotePath: String, driveId: String
    ) -> [String]? {
        guard let id = validDriveId(driveId) else { return nil }
        let command = isDirectory ? ["backup", localPath, "--prefix", remotePath] : ["put", localPath, remotePath]
        return command + ["--drive", id]
    }

    /// The first numbered name not already in the folder or reserved by an earlier upload.
    public static func freeFolderName(localPath: String, existing: Set<String>, reserved: Set<String>) -> String {
        var attempt = 1
        while true {
            let name = uploadName(localPath: localPath, attempt: attempt)
            if !existing.contains(name) && !reserved.contains(name) { return name }
            attempt += 1
        }
    }

    /// Names in an `ls --folder` listing; nil if the output is not a listing.
    public static func names(inListing data: Data) -> Set<String>? {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let items = object["items"] as? [[String: Any]]
        else { return nil }
        return Set(items.compactMap { ($0["path"] as? String).map { ($0 as NSString).lastPathComponent } })
    }

    private static func drive(_ id: String?) -> [String] {
        id.flatMap(validDriveId).map { ["--drive", $0] } ?? []
    }
}

/// How long one upload may run: 10 minutes plus one second per 128 KiB; folders get 4 hours.
public enum UploadTimeout {
    public static func seconds(bytes: Int64, isDirectory: Bool) -> TimeInterval {
        isDirectory ? 4 * 3600 : 600 + TimeInterval(max(0, bytes)) / (128 * 1024)
    }
}

public struct CLIResult: Sendable {
    public let exitCode: Int32
    public let stdout: Data
    public let stderr: Data
    public let timedOut: Bool
    public let cancelled: Bool
    public var stderrText: String { String(decoding: stderr, as: UTF8.self) }
}

/// Runs one CLI process with posix_spawn: absolute executable, argument array, explicit environment,
/// its own process group (so timeouts and Cancel stop its children too), no inherited descriptors,
/// and capped output. Cancelling the calling task stops the process group.
public enum CLIRunner {
    public static func run(
        executable: URL, arguments: [String], environment: [String: String],
        timeout: TimeInterval? = 60, outputLimit: Int = 256 * 1024, useTerminal: Bool = false
    ) async throws -> CLIResult {
        let child = ChildGroup()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                DispatchQueue.global(qos: .userInitiated).async {
                    continuation.resume(with: Result {
                        try runBlocking(executable, arguments, environment, timeout, outputLimit, useTerminal, child)
                    })
                }
            }
        } onCancel: {
            child.cancel()
        }
    }

    private static func runBlocking(
        _ executable: URL, _ arguments: [String], _ environment: [String: String],
        _ timeout: TimeInterval?, _ limit: Int, _ useTerminal: Bool, _ child: ChildGroup
    ) throws -> CLIResult {
        // `agent-drive mount` hands the mount to its login item only when stdout is a terminal.
        var output: [Int32] = [-1, -1]
        if useTerminal {
            var primary: Int32 = -1
            var secondary: Int32 = -1
            guard openpty(&primary, &secondary, nil, nil, nil) == 0 else { throw POSIXError(.EIO) }
            output = [primary, secondary]
        } else {
            guard pipe(&output) == 0 else { throw POSIXError(.EMFILE) }
        }
        var errors: [Int32] = [-1, -1]
        guard pipe(&errors) == 0 else {
            output.forEach { close($0) }
            throw POSIXError(.EMFILE)
        }

        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
        posix_spawn_file_actions_adddup2(&actions, output[1], 1)
        posix_spawn_file_actions_adddup2(&actions, errors[1], 2)
        posix_spawn_file_actions_addchdir_np(&actions, "/")

        var attributes: posix_spawnattr_t?
        posix_spawnattr_init(&attributes)
        defer { posix_spawnattr_destroy(&attributes) }
        var noSignals = sigset_t()
        var allSignals = sigset_t()
        sigemptyset(&noSignals)
        sigfillset(&allSignals)
        posix_spawnattr_setsigmask(&attributes, &noSignals)
        posix_spawnattr_setsigdefault(&attributes, &allSignals)
        posix_spawnattr_setpgroup(&attributes, 0)
        posix_spawnattr_setflags(&attributes, Int16(
            POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF
        ))

        let argv = ([executable.path] + arguments).map { strdup($0) } + [nil]
        let envp = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer { (argv + envp).forEach { free($0) } }

        var pid: pid_t = 0
        let spawned = posix_spawn(&pid, executable.path, &actions, &attributes, argv, envp)
        close(output[1])
        close(errors[1])
        guard spawned == 0 else {
            close(output[0])
            close(errors[0])
            throw POSIXError(POSIXErrorCode(rawValue: spawned) ?? .ENOEXEC)
        }
        child.started(pid)

        let stdout = CappedBuffer(limit: limit)
        let stderr = CappedBuffer(limit: limit)
        let stop = Flag()
        let readers = DispatchGroup()
        for (fd, buffer) in [(output[0], stdout), (errors[0], stderr)] {
            readers.enter()
            DispatchQueue.global(qos: .utility).async {
                buffer.drain(fd, stop: stop)
                readers.leave()
            }
        }

        let timedOut = Flag()
        if let timeout {
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                if child.isRunning {
                    timedOut.set()
                    child.terminate()
                }
            }
        }
        var status: Int32 = 0
        while waitpid(pid, &status, 0) < 0 && errno == EINTR {}
        child.exited()

        // A grandchild that still holds our pipes would block EOF forever: after 2 s, stop the
        // process group, stop the readers, and close everything.
        if readers.wait(timeout: .now() + 2) == .timedOut {
            killpg(pid, SIGKILL)
            stop.set()
            readers.wait()
        }
        close(output[0])
        close(errors[0])

        var text = stdout.data
        if useTerminal { text.removeAll { $0 == 0x0d } }
        let signal = status & 0x7f
        return CLIResult(
            exitCode: signal == 0 ? (status >> 8) & 0xff : 128 + signal,
            stdout: text, stderr: stderr.data, timedOut: timedOut.value, cancelled: child.wasCancelled
        )
    }
}

/// The spawned process group: SIGTERM, then SIGKILL after 3 s if it is still running.
private final class ChildGroup: @unchecked Sendable {
    private let lock = NSLock()
    private var pid: pid_t = 0
    private var running = false
    private var cancelled = false

    var isRunning: Bool { lock.withLock { running } }
    var wasCancelled: Bool { lock.withLock { cancelled } }

    func started(_ pid: pid_t) {
        let cancelledEarly = lock.withLock {
            self.pid = pid
            running = true
            return cancelled
        }
        if cancelledEarly { terminate() }
    }

    func exited() { lock.withLock { running = false } }

    func cancel() {
        lock.withLock { cancelled = true }
        terminate()
    }

    func terminate() {
        let target = lock.withLock { running ? pid : 0 }
        guard target > 0 else { return }
        killpg(target, SIGTERM)
        DispatchQueue.global().asyncAfter(deadline: .now() + 3) { [self] in
            if isRunning { killpg(target, SIGKILL) }
        }
    }
}

private final class CappedBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var storage = Data()
    private let limit: Int

    init(limit: Int) { self.limit = limit }

    var data: Data { lock.withLock { storage } }

    /// Reads to EOF (or EIO once a terminal's child side closes), keeping at most `limit` bytes.
    /// Polls so `stop` can end it even when the other end never closes.
    func drain(_ fd: Int32, stop: Flag) {
        var chunk = [UInt8](repeating: 0, count: 16 * 1024)
        var waiting = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        while !stop.value {
            let ready = poll(&waiting, 1, 100)
            if ready < 0 && errno == EINTR { continue }
            guard ready >= 0 else { return }
            if ready == 0 { continue }
            let count = read(fd, &chunk, chunk.count)
            if count < 0 && (errno == EINTR || errno == EAGAIN) { continue }
            guard count > 0 else { return }
            lock.withLock {
                let room = max(0, limit - storage.count)
                storage.append(contentsOf: chunk.prefix(min(room, count)))
            }
        }
    }
}

final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var flag = false
    var value: Bool { lock.withLock { flag } }
    func set() { lock.withLock { flag = true } }
}
