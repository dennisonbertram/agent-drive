import Darwin
import Foundation

public struct MountDescriptor: Codable, Equatable, CustomStringConvertible, Sendable {
    public let driveId: String
    public let endpoint: String
    public let token: String
    public let sessionId: String

    public init(connection: MountConnection, sessionId: String) throws {
        guard let session = UUID(uuidString: sessionId) else {
            throw BridgeClientError.invalidConnection
        }
        driveId = connection.driveId
        endpoint = connection.endpoint.absoluteString
        token = connection.token
        self.sessionId = session.uuidString.lowercased()
    }

    public var connection: MountConnection? {
        guard let url = URL(string: endpoint), url.scheme == "http", url.host == "127.0.0.1",
              url.path == "/rpc", url.query == nil, url.fragment == nil,
              let port = url.port
        else { return nil }
        return try? MountConnection(driveId: driveId, port: port, token: token)
    }

    public var description: String {
        "MountDescriptor(driveId: \(driveId), endpoint: \(endpoint), sessionId: \(sessionId), token: <redacted>)"
    }
}

/// Stores only the loopback endpoint and short-lived bearer shared with the File Provider process.
public struct ConnectionStore: Sendable {
    public let directory: URL

    public init(directory: URL) throws {
        self.directory = directory
        var info = stat()
        if lstat(directory.path, &info) == 0 {
            guard (info.st_mode & S_IFMT) == S_IFDIR else {
                throw BridgeClientError.rejected
            }
        } else if errno == ENOENT {
            try FileManager.default.createDirectory(
                at: directory,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
        } else {
            throw BridgeClientError.rejected
        }
        guard chmod(directory.path, 0o700) == 0 else { throw BridgeClientError.rejected }
    }

    public func startSession(_ descriptor: MountDescriptor) throws -> MountSession {
        guard descriptor.connection != nil else { throw BridgeClientError.invalidConnection }
        let lockURL = lockURL(descriptor.driveId)
        let lockFD = open(lockURL.path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        guard lockFD >= 0 else { throw BridgeClientError.rejected }
        guard flock(lockFD, LOCK_EX | LOCK_NB) == 0 else {
            _ = close(lockFD)
            throw BridgeClientError.rejected
        }
        do {
            // This session holds the drive's lock, so no other process is writing this drive's
            // descriptor: any leftover temporary file is from a write that died before its
            // rename and still holds the bearer token. Remove it.
            removeStaleTemporaryDescriptors(driveId: descriptor.driveId)
            try writeDescriptor(descriptor)
            return MountSession(store: self, descriptor: descriptor, lockFD: lockFD)
        } catch {
            _ = flock(lockFD, LOCK_UN)
            _ = close(lockFD)
            throw error
        }
    }

    /// Whether a running mount holds this drive's lock (an older per-drive mount, for example).
    /// Fails closed: anything but "no lock file" or "lock acquired" counts as locked.
    public func isLocked(driveId: String) -> Bool {
        guard let uuid = UUID(uuidString: driveId) else { return true }
        let fd = open(lockURL(uuid.uuidString.lowercased()).path, O_RDWR | O_NOFOLLOW)
        guard fd >= 0 else { return errno != ENOENT }
        defer { _ = close(fd) }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { return true }
        _ = flock(fd, LOCK_UN)
        return false
    }

    /// Runs `body` while holding the drive's lock, so no per-drive mount can start meanwhile.
    /// Returns nil without running it when the lock is held or cannot be taken.
    public func withDriveLock<T>(driveId: String, _ body: () async throws -> T) async rethrows -> T? {
        guard let uuid = UUID(uuidString: driveId) else { return nil }
        let fd = open(lockURL(uuid.uuidString.lowercased()).path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return nil }
        defer { _ = close(fd) }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { return nil }
        defer { _ = flock(fd, LOCK_UN) }
        return try await body()
    }

    public func load(driveId: String) throws -> MountDescriptor {
        guard let uuid = UUID(uuidString: driveId) else { throw BridgeClientError.invalidConnection }
        let data = try readDescriptorData(driveId: uuid.uuidString.lowercased())
        guard let descriptor = try? JSONDecoder().decode(MountDescriptor.self, from: data),
              descriptor.driveId == uuid.uuidString.lowercased(), descriptor.connection != nil
        else { throw BridgeClientError.unavailable }
        return descriptor
    }

    /// Removes `.connection-<driveId>.<sessionId>.tmp` files left by writes that died before
    /// their rename. Only safe while this drive's lock is held, which `startSession` does.
    private func removeStaleTemporaryDescriptors(driveId: String) {
        guard let uuid = UUID(uuidString: driveId) else { return }
        let prefix = ".connection-\(uuid.uuidString.lowercased())."
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else {
            return
        }
        for name in names where name.hasPrefix(prefix) && name.hasSuffix(".tmp") {
            _ = unlink(directory.appendingPathComponent(name).path)
        }
    }

    fileprivate func writeDescriptor(_ descriptor: MountDescriptor) throws {
        let bytes = try JSONEncoder().encode(descriptor)
        let target = descriptorURL(descriptor.driveId)
        let temporary = directory.appendingPathComponent(
            ".\(descriptor.driveId).\(descriptor.sessionId).tmp"
        )
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw BridgeClientError.rejected }
        var isOpen = true
        do {
            try writeAll(bytes, to: fd)
            let syncResult = fsync(fd)
            isOpen = false
            let closeResult = close(fd)
            guard syncResult == 0, closeResult == 0 else { throw BridgeClientError.rejected }
            guard rename(temporary.path, target.path) == 0 else { throw BridgeClientError.rejected }
        } catch {
            if isOpen { _ = close(fd) }
            _ = unlink(temporary.path)
            throw error
        }
    }

    fileprivate func removeIfOwned(_ descriptor: MountDescriptor) throws {
        let target = descriptorURL(descriptor.driveId)
        guard let data = try? readDescriptorData(driveId: descriptor.driveId) else { return }
        guard let current = try? JSONDecoder().decode(MountDescriptor.self, from: data),
              current.sessionId == descriptor.sessionId else { return }
        guard unlink(target.path) == 0 || errno == ENOENT else { throw BridgeClientError.rejected }
    }

    fileprivate func owns(_ descriptor: MountDescriptor) -> Bool {
        guard let data = try? readDescriptorData(driveId: descriptor.driveId),
              let current = try? JSONDecoder().decode(MountDescriptor.self, from: data)
        else { return false }
        return current.driveId == descriptor.driveId && current.sessionId == descriptor.sessionId
    }

    private func readDescriptorData(driveId: String) throws -> Data {
        let fd = open(descriptorURL(driveId).path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { throw BridgeClientError.unavailable }
        defer { _ = close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              (info.st_mode & 0o777) == 0o600, info.st_size >= 0, info.st_size <= 4_096
        else { throw BridgeClientError.unavailable }
        var data = Data(count: Int(info.st_size))
        let count = data.withUnsafeMutableBytes { bytes -> Int in
            guard let base = bytes.baseAddress else { return 0 }
            return Darwin.read(fd, base, bytes.count)
        }
        guard count == data.count else { throw BridgeClientError.unavailable }
        return data
    }

    private func descriptorURL(_ driveId: String) -> URL {
        directory.appendingPathComponent("connection-\(driveId).json", isDirectory: false)
    }

    private func lockURL(_ driveId: String) -> URL {
        directory.appendingPathComponent("lock-\(driveId)", isDirectory: false)
    }

    private func writeAll(_ data: Data, to fd: Int32) throws {
        try data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var written = 0
            while written < raw.count {
                let count = Darwin.write(fd, base.advanced(by: written), raw.count - written)
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { throw BridgeClientError.rejected }
                written += count
            }
        }
    }
}

/// Retains the exclusive per-drive lock for the helper lifetime. A crashed helper
/// releases the kernel lock, allowing the next session to replace its stale descriptor.
public final class MountSession: @unchecked Sendable {
    private let store: ConnectionStore
    private let descriptor: MountDescriptor
    private let lockFD: Int32
    private let stateLock = NSLock()
    private var isClosed = false

    fileprivate init(store: ConnectionStore, descriptor: MountDescriptor, lockFD: Int32) {
        self.store = store
        self.descriptor = descriptor
        self.lockFD = lockFD
    }

    public var isCurrentOwner: Bool { store.owns(descriptor) }

    public func close() throws {
        let shouldClose = stateLock.withLock {
            guard !isClosed else { return false }
            isClosed = true
            return true
        }
        guard shouldClose else { return }
        defer {
            _ = flock(lockFD, LOCK_UN)
            _ = Darwin.close(lockFD)
        }
        try store.removeIfOwned(descriptor)
    }

    deinit { try? close() }
}
