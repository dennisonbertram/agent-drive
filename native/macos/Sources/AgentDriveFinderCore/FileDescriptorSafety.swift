import Darwin
import Foundation

public struct FileDescriptorOps: Sendable {
    public let fsync: @Sendable (Int32) -> Int32
    public let close: @Sendable (Int32) -> Int32

    public static let system = FileDescriptorOps(
        fsync: { Darwin.fsync($0) },
        close: { Darwin.close($0) }
    )

    public init(
        fsync: @escaping @Sendable (Int32) -> Int32,
        close: @escaping @Sendable (Int32) -> Int32
    ) {
        self.fsync = fsync
        self.close = close
    }
}

/// Guarantees that an opened POSIX file descriptor is closed at most once,
/// and that `close` is attempted independently even if `fsync` fails.
public final class ManagedFileDescriptor {
    public let descriptor: Int32
    private let ops: FileDescriptorOps
    private var isOpen = true

    public init(descriptor: Int32, ops: FileDescriptorOps = .system) {
        self.descriptor = descriptor
        self.ops = ops
    }

    public func syncAndClose() throws {
        guard isOpen else { return }
        let syncResult = ops.fsync(descriptor)
        isOpen = false
        let closeResult = ops.close(descriptor)
        guard syncResult == 0, closeResult == 0 else {
            throw BridgeClientError.unavailable
        }
    }

    public func closeIfOpen() {
        guard isOpen else { return }
        isOpen = false
        _ = ops.close(descriptor)
    }

    deinit {
        closeIfOpen()
    }
}

public enum FileDescriptorIO {
    public static func writeAll(_ data: Data, to descriptor: Int32) throws {
        try data.withUnsafeBytes { bytes in
            guard let base = bytes.baseAddress else { return }
            var offset = 0
            while offset < bytes.count {
                let count = Darwin.write(descriptor, base.advanced(by: offset), bytes.count - offset)
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { throw BridgeClientError.unavailable }
                offset += count
            }
        }
    }

    public static func writeAll(_ data: Data, to descriptor: Int32, at offset: Int64) throws {
        try data.withUnsafeBytes { bytes in
            guard let base = bytes.baseAddress else { return }
            var written = 0
            while written < bytes.count {
                let count = Darwin.pwrite(
                    descriptor,
                    base.advanced(by: written),
                    bytes.count - written,
                    off_t(offset + Int64(written))
                )
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { throw BridgeClientError.unavailable }
                written += count
            }
        }
    }
}
