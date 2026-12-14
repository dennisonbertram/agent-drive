import Foundation

public enum BridgeClientError: Error, Equatable, Sendable {
    case invalidConnection
    case invalidPath
    case invalidRead
    case unavailable
    /// The CLI bridge refused this session's credentials (HTTP 401/403) or shared state.
    case rejected
    /// The mount's capabilities do not allow this change (read-only key, outside the write
    /// paths, the read-only root). Not a sign-in problem.
    case notPermitted
    case malformedResponse
    case remote(String)
    case remoteFailure(RPCFailure)

    public var confirmsNotSubmitted: Bool {
        guard case .remoteFailure(let failure) = self else { return false }
        return failure.mutationOutcome == "notSubmitted"
    }
}

public struct RPCFailure: Equatable, Error, Sendable {
    public let errno: String
    public let recoveryPath: String?
    public let currentVersionId: String?
    public let mutationOutcome: String?
    public let operationId: String?

    public init(
        errno: String,
        recoveryPath: String? = nil,
        currentVersionId: String? = nil,
        mutationOutcome: String? = nil,
        operationId: String? = nil
    ) {
        self.errno = errno
        self.recoveryPath = recoveryPath
        self.currentVersionId = currentVersionId
        self.mutationOutcome = mutationOutcome
        self.operationId = operationId
    }

    public var outcomeIsUnknown: Bool { mutationOutcome == "unknown" }
}

public struct MountConnection: CustomStringConvertible, Equatable, Sendable {
    public let driveId: String
    public let port: Int
    public let token: String

    public init(driveId: String, port: Int, token: String) throws {
        guard let uuid = UUID(uuidString: driveId), (1...65_535).contains(port),
              !token.isEmpty, token.utf8.count <= 512,
              token.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) })
        else { throw BridgeClientError.invalidConnection }
        self.driveId = uuid.uuidString.lowercased()
        self.port = port
        self.token = token
    }

    public var endpoint: URL {
        URL(string: "http://127.0.0.1:\(port)/rpc")!
    }

    public var description: String {
        "MountConnection(driveId: \(driveId), port: \(port), token: <redacted>)"
    }
}

public struct ItemPath: Equatable, Sendable {
    public let path: String
    public static let rootIdentifier = "root"

    public init(identifier: String) throws {
        if identifier == Self.rootIdentifier {
            path = "/"
            return
        }
        guard identifier.hasPrefix("p:"),
              let data = Data(base64URL: String(identifier.dropFirst(2))),
              let value = String(data: data, encoding: .utf8),
              Self.isCanonical(value), Self.identifier(for: value) == identifier
        else { throw BridgeClientError.invalidPath }
        path = value
    }

    public static func identifier(for path: String) -> String {
        "p:" + Data(path.utf8).base64URLString
    }

    public static func fileIdentifier(for fileId: String) -> String {
        "f:" + fileId.lowercased()
    }

    public static func directoryIdentifier(for path: String) -> String {
        "d:" + Data(path.utf8).base64URLString
    }

    /// `f:<driveId>:<fileId>`: a file inside one drive folder of the multi-drive domain.
    public static func fileIdentifier(for fileId: String, driveId: String) -> String {
        "f:\(driveId.lowercased()):\(fileId.lowercased())"
    }

    /// The file UUID of `f:<fileId>` or `f:<driveId>:<fileId>`.
    public static func stableFileId(from identifier: String) -> String? {
        guard identifier.hasPrefix("f:") else { return nil }
        let parts = identifier.dropFirst(2).split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 1 || (parts.count == 2 && isLowercaseUUID(String(parts[0]))),
              let raw = parts.last.map(String.init), isLowercaseUUID(raw)
        else { return nil }
        return raw
    }

    /// The drive of a drive-scoped file identifier; nil for legacy `f:<fileId>`.
    public static func fileDriveScope(from identifier: String) -> String? {
        guard stableFileId(from: identifier) != nil else { return nil }
        let parts = identifier.dropFirst(2).split(separator: ":")
        return parts.count == 2 ? String(parts[0]) : nil
    }

    /// A listed child's path. At the multi-drive root a drive folder's path is its id, not its name.
    public static func childPath(parent: String, entry: BridgeEntry) -> String {
        if parent == "/", let driveId = entry.driveId { return "/\(driveId)" }
        return parent == "/" ? "/\(entry.name)" : "\(parent)/\(entry.name)"
    }

    private static func isLowercaseUUID(_ value: String) -> Bool {
        UUID(uuidString: value)?.uuidString.lowercased() == value
    }

    public static func directoryPath(from identifier: String) -> String? {
        guard identifier.hasPrefix("d:"),
              let data = Data(base64URL: String(identifier.dropFirst(2))),
              let value = String(data: data, encoding: .utf8),
              Self.isCanonical(value), value != "/",
              Self.directoryIdentifier(for: value) == identifier
        else { return nil }
        return value
    }

    public static func isLegacyPathIdentifier(_ identifier: String) -> Bool {
        identifier.hasPrefix("p:")
    }

    public static func parentPath(for path: String) -> String {
        guard path != "/" else { return "/" }
        let parent = (path as NSString).deletingLastPathComponent
        return parent.isEmpty ? "/" : parent
    }

    public static func isCanonical(_ path: String) -> Bool {
        // 1,024 bytes inside a drive, plus the `/<driveId>` prefix of the multi-drive domain.
        guard path.utf8.count <= 1_024 + 37, path.hasPrefix("/"), !path.contains("\\"),
              !path.contains("\0"), !path.contains("//"),
              path == "/" || !path.hasSuffix("/")
        else { return false }
        return path.split(separator: "/", omittingEmptySubsequences: true)
            .allSatisfy { $0 != "." && $0 != ".." }
    }
}

public struct BridgeEntry: Decodable, Equatable, Sendable {
    public let name: String
    public let kind: String
    public let size: Int64
    public let mtimeMs: Int64
    public let versionId: String?
    public let readOnly: Bool?
    public let fileId: String?
    /// Set only on the drive folders listed at the multi-drive root.
    public let driveId: String?

    public init(
        name: String,
        kind: String,
        size: Int64,
        mtimeMs: Int64,
        versionId: String?,
        readOnly: Bool? = nil,
        fileId: String? = nil,
        driveId: String? = nil
    ) {
        self.name = name
        self.kind = kind
        self.size = size
        self.mtimeMs = mtimeMs
        self.versionId = versionId
        self.readOnly = readOnly
        self.fileId = fileId
        self.driveId = driveId
    }

    public var isDirectory: Bool { kind == "directory" }

    public var stableFileId: String? {
        guard let fileId, let uuid = UUID(uuidString: fileId) else { return nil }
        return uuid.uuidString.lowercased()
    }

    public func validate() throws {
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"),
              !name.contains("\\"), !name.contains("\0"), size >= 0,
              kind == "file" || kind == "directory",
              (kind == "directory" || (versionId?.isEmpty == false)),
              fileId.map({ UUID(uuidString: $0) != nil }) ?? true,
              driveId.map({ kind == "directory" && UUID(uuidString: $0)?.uuidString.lowercased() == $0 }) ?? true
        else { throw BridgeClientError.malformedResponse }
    }
}

public struct BridgePage: Decodable, Equatable, Sendable {
    public let entries: [BridgeEntry]
    public let nextCursor: String?

    public func validate() throws {
        for entry in entries { try entry.validate() }
        if let nextCursor, nextCursor.utf8.count > 4_096 {
            throw BridgeClientError.malformedResponse
        }
    }
}

/// An aligned, bounded remote byte range and its offset in the full file.
public struct AlignedByteRange: Equatable, Sendable {
    public let offset: Int64
    public let length: Int64

    public init(offset: Int64, length: Int64) {
        self.offset = offset
        self.length = length
    }

    public static func covering(
        offset: Int64,
        length: Int64,
        alignment: Int,
        fileSize: Int64
    ) throws -> AlignedByteRange {
        guard offset >= 0, length > 0, fileSize >= 0, alignment > 0, offset <= fileSize
        else { throw BridgeClientError.invalidRead }

        let unit = Int64(alignment)
        let start = (offset / unit) * unit
        // macOS requests whole pages, so the range often runs past the end of the file;
        // clamp it there. min() also keeps offset + length from overflowing.
        let requestedEnd = offset + min(length, fileSize - offset)
        let remainder = requestedEnd % unit
        let alignedEnd: Int64
        if remainder == 0 || requestedEnd == fileSize {
            alignedEnd = requestedEnd
        } else {
            let padding = unit - remainder
            alignedEnd = padding > fileSize - requestedEnd ? fileSize : requestedEnd + padding
        }
        return AlignedByteRange(offset: start, length: alignedEnd - start)
    }
}

public struct MountCapabilities: Decodable, Equatable, Sendable {
    public let readOnly: Bool
    public let write: Bool
    public let delete: Bool
    public let writePaths: [String]
    public let maxReadBytes: Int
    public let maxWriteBytes: Int
    public let ops: Set<String>
    /// The CLI allows Finder's Trash (list soft-deleted files and put them back). Absent from
    /// older CLIs, which fails closed.
    public var trash: Bool? = nil
    /// Multi-drive domain only: each drive folder's own capabilities, keyed by drive id. The
    /// top-level values then describe the root, which is read-only.
    public var drives: [String: MountCapabilities]? = nil
    /// Set by the extension, never decoded: a per-drive domain registered by Agent Drive.app
    /// 0.3.1 keeps that release's `p:<path>` item identifiers, so macOS never has to replace
    /// the items it already knows (see docs/plans/single-mount.md, Migration from 0.3.1).
    public var pathIdentity = false

    /// Digest of the offline list (`agent-drive offline`); older CLIs omit it. When present the
    /// list is fetched with the separate `offline` call.
    public var offlineRevision: String? = nil
    /// Paths kept downloaded, filled from the `offline` call and never decoded from capabilities:
    /// `/<driveId>/<drive path>` in the multi-drive domain, drive paths in a per-drive domain.
    public var offlinePaths: [String]? = nil

    public var isMultiDrive: Bool { drives != nil }

    private enum CodingKeys: String, CodingKey {
        case readOnly, write, delete, writePaths, maxReadBytes, maxWriteBytes, ops, trash, drives
        /// Compact form for many drives: one shared capability object and the drive ids.
        case driveIds, driveCapabilities
        /// Compact form: drives whose server cannot restore a pinned version keep Trash off.
        case trashOffDriveIds
        /// Digest of the offline list; the list itself comes from the `offline` call.
        case offlineRevision
    }

    public func validate() throws {
        guard offlineRevision.map({ !$0.isEmpty && $0.utf8.count <= 64 }) ?? true,
              (1...1_048_576).contains(maxReadBytes),
              (0...1_048_576).contains(maxWriteBytes),
              writePaths.count <= 16, writePaths.allSatisfy(ItemPath.isCanonical),
              ops.count <= 64,
              ops.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 64 &&
                  $0.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) })
        else { throw BridgeClientError.malformedResponse }
        if let drives {
            guard drives.count <= MultiDrive.maxDrives else { throw BridgeClientError.malformedResponse }
            for (driveId, capabilities) in drives {
                guard MultiDrive.isDriveId(driveId), capabilities.drives == nil else {
                    throw BridgeClientError.malformedResponse
                }
                try capabilities.validate()
            }
        }
    }

    /// In the multi-drive domain: the drive's capabilities and the path inside it. A path
    /// outside any known drive (the root, or a drive not yet refreshed) gets read-only rules.
    private func routed(_ path: String) -> (capabilities: MountCapabilities, path: String)? {
        guard let drives else { return nil }
        guard let split = MultiDrive.split(path), let capabilities = drives[split.driveId] else {
            return (MountCapabilities.readOnlyRoot(ops: ops, maxReadBytes: maxReadBytes), path)
        }
        return (capabilities, split.path)
    }

    private static func readOnlyRoot(ops: Set<String>, maxReadBytes: Int) -> MountCapabilities {
        MountCapabilities(
            readOnly: true, write: false, delete: false, writePaths: [],
            maxReadBytes: maxReadBytes, maxWriteBytes: 0, ops: ops.intersection(["list", "stat", "read"])
        )
    }

    public func allowsWrite(_ path: String) -> Bool {
        if let route = routed(path) { return route.path != "/" && route.capabilities.allowsWrite(route.path) }
        guard !readOnly, write, maxWriteBytes > 0,
              ["openWrite", "write", "truncate", "finalizeWrite", "flushStatus", "closeWrite"].allSatisfy(ops.contains),
              ItemPath.isCanonical(path)
        else { return false }
        return writePaths.isEmpty || writePaths.contains(where: { contains($0, path: path) })
    }

    public var supportsIncompleteWrite: Bool { ops.contains("finalizeWrite") }

    public func allowsDelete(_ path: String) -> Bool {
        if let route = routed(path) { return route.path != "/" && route.capabilities.allowsDelete(route.path) }
        guard !readOnly, delete, ops.contains("unlink"), ops.contains("rmdir"), ItemPath.isCanonical(path) else {
            return false
        }
        return writePaths.isEmpty || writePaths.contains(where: { contains($0, path: path) })
    }

    /// A 0.3.1 (path-identity) domain never shows the Trash: a trashed file's `p:<path>` id
    /// could collide with a live file at the same path.
    public var supportsTrash: Bool {
        !pathIdentity && trash == true && ops.contains("trash") && ops.contains("restore")
    }

    /// Finder's "Move to Trash": a soft delete the file can later be put back from. In the
    /// multi-drive domain the drive's own capabilities decide (Trash can be off for one drive).
    public func allowsTrashing(_ path: String) -> Bool {
        if let route = routed(path) {
            return supportsTrash && route.path != "/" && route.capabilities.allowsTrashing(route.path)
        }
        return supportsTrash && allowsDelete(path)
    }

    /// Finder's "Put Back": restores a soft-deleted file at its path.
    public func allowsRestoring(_ path: String) -> Bool {
        if let route = routed(path) {
            return supportsTrash && route.path != "/" && route.capabilities.allowsRestoring(route.path)
        }
        return supportsTrash && allowsWrite(path)
    }

    public func allowsRename(from path: String, to destination: String) -> Bool {
        if isMultiDrive {
            guard let source = MultiDrive.split(path), let target = MultiDrive.split(destination),
                  source.driveId == target.driveId, let capabilities = drives?[source.driveId],
                  source.path != "/", target.path != "/"
            else { return false }
            return capabilities.allowsRename(from: source.path, to: target.path)
        }
        guard allowsWrite(path), allowsWrite(destination), ops.contains("rename") else { return false }
        return true
    }

    public func allowsRenaming(_ path: String) -> Bool {
        if let route = routed(path) { return route.path != "/" && route.capabilities.allowsRenaming(route.path) }
        return !readOnly && write && ops.contains("rename") && ItemPath.isCanonical(path) &&
            (writePaths.isEmpty || writePaths.contains(where: { contains($0, path: path) }))
    }

    public func allowsCreatingChildren(of path: String) -> Bool {
        if let route = routed(path) { return route.capabilities.allowsCreatingChildren(of: route.path) }
        guard !readOnly, write, ops.contains("mkdir"), ItemPath.isCanonical(path) else { return false }
        return writePaths.isEmpty || writePaths.contains(where: { root in
            contains(root, path: path) || contains(path, path: root)
        })
    }

    public func allowsCreating(_ target: String, under parent: String) -> Bool {
        if isMultiDrive {
            guard parent != "/", let source = MultiDrive.split(parent), let child = MultiDrive.split(target),
                  source.driveId == child.driveId, let capabilities = drives?[source.driveId]
            else { return false }
            return capabilities.allowsCreating(child.path, under: source.path)
        }
        guard allowsCreatingChildren(of: parent), ItemPath.isCanonical(target), target != "/",
              (target as NSString).deletingLastPathComponent == parent
        else { return false }
        return writePaths.isEmpty || writePaths.contains(where: { contains($0, path: target) })
    }

    public func allowsListing(_ path: String) -> Bool {
        if let route = routed(path) { return route.capabilities.allowsListing(route.path) }
        return ops.contains("list") && ops.contains("stat") && ItemPath.isCanonical(path)
    }

    public func allowsReading(_ path: String) -> Bool {
        if let route = routed(path) { return route.capabilities.allowsReading(route.path) }
        return ops.contains("read") && ops.contains("stat") && ItemPath.isCanonical(path)
    }

    private func contains(_ root: String, path: String) -> Bool {
        root == "/" || path == root || path.hasPrefix(root + "/")
    }
}

extension MountCapabilities {
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        readOnly = try container.decode(Bool.self, forKey: .readOnly)
        write = try container.decode(Bool.self, forKey: .write)
        delete = try container.decode(Bool.self, forKey: .delete)
        writePaths = try container.decode([String].self, forKey: .writePaths)
        maxReadBytes = try container.decode(Int.self, forKey: .maxReadBytes)
        maxWriteBytes = try container.decode(Int.self, forKey: .maxWriteBytes)
        ops = try container.decode(Set<String>.self, forKey: .ops)
        trash = try container.decodeIfPresent(Bool.self, forKey: .trash)
        drives = try container.decodeIfPresent([String: MountCapabilities].self, forKey: .drives)
        offlineRevision = try container.decodeIfPresent(String.self, forKey: .offlineRevision)
        if drives == nil, let ids = try container.decodeIfPresent([String].self, forKey: .driveIds) {
            let shared = try container.decode(MountCapabilities.self, forKey: .driveCapabilities)
            let trashOff = Set(try container.decodeIfPresent([String].self, forKey: .trashOffDriveIds) ?? [])
            guard ids.count <= MultiDrive.maxDrives, trashOff.count <= MultiDrive.maxDrives else {
                throw BridgeClientError.malformedResponse
            }
            var noTrash = shared
            noTrash.trash = false
            drives = Dictionary(
                ids.map { ($0, trashOff.contains($0) ? noTrash : shared) },
                uniquingKeysWith: { first, _ in first }
            )
        }
    }
}

private final class LoopbackRedirectRefusalDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

public struct DriveBridge: Sendable {
    private let connection: MountConnection
    internal let session: URLSession

    public static func makeEphemeralSessionConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.httpAdditionalHeaders = nil
        configuration.waitsForConnectivity = false
        return configuration
    }

    public static func makeOwnedSession(
        configuration: URLSessionConfiguration = makeEphemeralSessionConfiguration()
    ) -> URLSession {
        URLSession(
            configuration: configuration,
            delegate: LoopbackRedirectRefusalDelegate(),
            delegateQueue: nil
        )
    }

    public static let defaultSession: URLSession = makeOwnedSession()

    public init(connection: MountConnection, session: URLSession? = nil) {
        self.connection = connection
        self.session = session ?? Self.defaultSession
    }

    public func list(path: String, cursor: String? = nil) async throws -> BridgePage {
        guard ItemPath.isCanonical(path), cursor.map({ $0.utf8.count <= 4_096 }) ?? true else {
            throw BridgeClientError.invalidPath
        }
        let payload = try await request(op: "list", path: path, cursor: cursor)
        let decoded = try JSONDecoder().decode(BridgePage.self, from: payload)
        // One entry Finder cannot show (a name with a backslash, say) is skipped, never the page.
        let page = BridgePage(
            entries: decoded.entries.filter { (try? $0.validate()) != nil },
            nextCursor: decoded.nextCursor
        )
        try page.validate()
        return page
    }

    public func stat(path: String) async throws -> BridgeEntry {
        guard ItemPath.isCanonical(path) else { throw BridgeClientError.invalidPath }
        let payload = try await request(op: "stat", path: path)
        let response = try JSONDecoder().decode(EntryResponse.self, from: payload)
        try response.entry.validate()
        return response.entry
    }

    public func stat(path: String, versionId: String) async throws -> BridgeEntry {
        guard ItemPath.isCanonical(path), UUID(uuidString: versionId) != nil else {
            throw BridgeClientError.invalidPath
        }
        let payload = try await request(op: "stat", path: path, versionId: versionId)
        let response = try JSONDecoder().decode(EntryResponse.self, from: payload)
        try response.entry.validate()
        guard let returnedVersionId = response.entry.versionId,
              UUID(uuidString: returnedVersionId) == UUID(uuidString: versionId)
        else { throw BridgeClientError.malformedResponse }
        return response.entry
    }

    public func read(path: String, versionId: String, offset: Int64, size: Int) async throws -> Data {
        guard ItemPath.isCanonical(path), !versionId.isEmpty,
              offset >= 0, (0...1_048_576).contains(size)
        else { throw BridgeClientError.invalidRead }
        let payload = try await request(
            op: "read", path: path, versionId: versionId, offset: offset, size: Int64(size)
        )
        let response = try JSONDecoder().decode(DataResponse.self, from: payload)
        guard let data = Data(base64Encoded: response.data), data.count <= size else {
            throw BridgeClientError.malformedResponse
        }
        return data
    }

    public func capabilities() async throws -> MountCapabilities {
        let payload = try await request(op: "capabilities")
        let response = try JSONDecoder().decode(CapabilitiesResponse.self, from: payload)
        try response.capabilities.validate()
        return response.capabilities
    }

    /// The offline list: at most 256 canonical paths, merged over every mounted drive and
    /// prefixed `/<driveId>` in the multi-drive domain (the CLI enforces the same bounds).
    public func offlinePaths() async throws -> [String] {
        let payload = try await request(op: "offline")
        let paths = try JSONDecoder().decode(OfflineResponse.self, from: payload).offlinePaths
        guard paths.count <= 256, paths.allSatisfy(ItemPath.isCanonical) else {
            throw BridgeClientError.malformedResponse
        }
        return paths
    }

    public func openWrite(
        path: String,
        baseVersionId: String?,
        size: Int64? = nil,
        truncateOnOpen: Bool = false,
        incomplete: Bool = false
    ) async throws -> OpenWriteResult {
        guard ItemPath.isCanonical(path), size.map({ $0 >= 0 }) ?? true,
              !(truncateOnOpen && (size ?? 0) > 0),
              baseVersionId.map({ !$0.isEmpty && $0.utf8.count <= 512 }) ?? true
        else { throw BridgeClientError.invalidPath }
        let payload = try await request(
            op: "openWrite", path: path, size: size, baseVersionId: baseVersionId,
            explicitBaseVersion: true, truncateOnOpen: truncateOnOpen, incomplete: incomplete
        )
        return try JSONDecoder().decode(OpenWriteResult.self, from: payload).validated()
    }

    public func write(handleId: String, offset: Int64, data: Data) async throws -> Int {
        guard validHandle(handleId), offset >= 0, !data.isEmpty, data.count <= 1_048_576 else {
            throw BridgeClientError.invalidRead
        }
        let payload = try await request(
            op: "write", offset: offset, handleId: handleId, data: data.base64EncodedString()
        )
        let response = try JSONDecoder().decode(WriteResponse.self, from: payload)
        guard response.bytesWritten == data.count else { throw BridgeClientError.malformedResponse }
        return response.bytesWritten
    }

    public func truncate(handleId: String, size: Int64) async throws {
        guard validHandle(handleId), size >= 0 else { throw BridgeClientError.invalidRead }
        let payload = try await request(op: "truncate", size: size, handleId: handleId)
        let response = try JSONDecoder().decode(SizeResponse.self, from: payload)
        guard response.size == size else { throw BridgeClientError.malformedResponse }
    }

    public func completeWrite(handleId: String) async throws {
        guard validHandle(handleId) else { throw BridgeClientError.invalidRead }
        _ = try await request(op: "completeWrite", handleId: handleId)
    }

    public func readStaged(handleId: String, offset: Int64, size: Int) async throws -> (Data, Bool) {
        guard validHandle(handleId), offset >= 0, (0...1_048_576).contains(size) else {
            throw BridgeClientError.invalidRead
        }
        let payload = try await request(op: "readStaged", offset: offset, size: Int64(size), handleId: handleId)
        let response = try JSONDecoder().decode(StagedDataResponse.self, from: payload)
        guard let data = Data(base64Encoded: response.data), data.count <= size else {
            throw BridgeClientError.malformedResponse
        }
        return (data, response.eof)
    }

    public func finalizeWrite(handleId: String, operationId: String? = nil) async throws -> FlushResult {
        guard validHandle(handleId) else { throw BridgeClientError.invalidRead }
        let requestedOperationId: String
        if let operationId {
            guard let uuid = UUID(uuidString: operationId) else {
                throw BridgeClientError.invalidRead
            }
            requestedOperationId = uuid.uuidString.lowercased()
        } else {
            requestedOperationId = UUID().uuidString.lowercased()
        }
        try Task.checkCancellation()
        let deadline = Date().addingTimeInterval(12 * 60)
        let admissionDeadline = Date().addingTimeInterval(60)
        var payload: Data
        var admissionDelay: UInt64 = 50_000_000
        var retriedUncertainStart = false
        while true {
            do {
                payload = try await request(
                    op: "finalizeWrite", handleId: handleId, operationId: requestedOperationId
                )
                break
            } catch {
                if error is CancellationError {
                    throw BridgeClientError.remoteFailure(RPCFailure(
                        errno: "ECANCELED",
                        mutationOutcome: "unknown",
                        operationId: requestedOperationId
                    ))
                }
                if case BridgeClientError.remoteFailure(let failure) = error,
                   failure.errno == "EBUSY", failure.mutationOutcome == "notSubmitted" {
                    let confirmedNotSubmitted = BridgeClientError.remoteFailure(RPCFailure(
                        errno: failure.errno,
                        recoveryPath: failure.recoveryPath,
                        currentVersionId: failure.currentVersionId,
                        mutationOutcome: "notSubmitted",
                        operationId: requestedOperationId
                    ))
                    guard Date() < admissionDeadline else { throw confirmedNotSubmitted }
                    do {
                        try await Task.sleep(nanoseconds: admissionDelay)
                    } catch {
                        throw BridgeClientError.remoteFailure(RPCFailure(
                            errno: "ECANCELED",
                            recoveryPath: failure.recoveryPath,
                            currentVersionId: failure.currentVersionId,
                            mutationOutcome: "notSubmitted",
                            operationId: requestedOperationId
                        ))
                    }
                    if Task.isCancelled {
                        throw BridgeClientError.remoteFailure(RPCFailure(
                            errno: "ECANCELED",
                            recoveryPath: failure.recoveryPath,
                            currentVersionId: failure.currentVersionId,
                            mutationOutcome: "notSubmitted",
                            operationId: requestedOperationId
                        ))
                    }
                    admissionDelay = min(admissionDelay * 2, 2_000_000_000)
                    continue
                }
                guard !retriedUncertainStart, !Task.isCancelled,
                      let bridgeError = error as? BridgeClientError,
                      bridgeError == .unavailable || bridgeError == .malformedResponse
                    else { throw uncertainFlush(error, operationId: requestedOperationId) }
                retriedUncertainStart = true
            }
        }
        let response: FlushResponse
        do {
            response = try JSONDecoder().decode(FlushResponse.self, from: payload)
        } catch {
            throw uncertainFlush(error, operationId: requestedOperationId)
        }
        if response.pending == true {
            guard let operationId = response.operationId, UUID(uuidString: operationId) != nil else {
                throw uncertainFlush(BridgeClientError.malformedResponse, operationId: requestedOperationId)
            }
            return try await pollFlushStatus(
                handleId: handleId,
                operationId: operationId,
                deadline: deadline
            )
        }
        return try validateFlushResponse(response, fallbackOperationId: requestedOperationId)
    }

    public func flushStatus(handleId: String, operationId: String) async throws -> FlushResult {
        guard validHandle(handleId), let uuid = UUID(uuidString: operationId) else {
            throw BridgeClientError.invalidRead
        }
        let normalizedId = uuid.uuidString.lowercased()
        try Task.checkCancellation()
        return try await pollFlushStatus(
            handleId: handleId,
            operationId: normalizedId,
            deadline: Date().addingTimeInterval(12 * 60)
        )
    }

    private func pollFlushStatus(
        handleId: String,
        operationId: String,
        deadline: Date
    ) async throws -> FlushResult {
        var delay: UInt64 = 50_000_000
        var lastResponse: FlushResponse?
        while Date() < deadline {
            if Task.isCancelled {
                throw BridgeClientError.remoteFailure(RPCFailure(
                    errno: "ECANCELED", mutationOutcome: "unknown", operationId: operationId
                ))
            }
            let payload: Data
            do {
                payload = try await request(
                    op: "flushStatus", handleId: handleId, operationId: operationId
                )
            } catch {
                if error is CancellationError {
                    throw BridgeClientError.remoteFailure(RPCFailure(
                        errno: "ECANCELED", mutationOutcome: "unknown", operationId: operationId
                    ))
                }
                if let bridgeError = error as? BridgeClientError,
                   bridgeError == .unavailable || bridgeError == .malformedResponse {
                    do {
                        try await Task.sleep(nanoseconds: delay)
                    } catch {
                        throw BridgeClientError.remoteFailure(RPCFailure(
                            errno: "ECANCELED", mutationOutcome: "unknown", operationId: operationId
                        ))
                    }
                    delay = min(delay * 2, 5_000_000_000)
                    continue
                }
                throw uncertainFlush(error, operationId: operationId)
            }
            let response: FlushResponse
            do {
                response = try JSONDecoder().decode(FlushResponse.self, from: payload)
            } catch {
                throw uncertainFlush(error, operationId: operationId)
            }
            lastResponse = response
            if response.pending != true {
                return try validateFlushResponse(response, fallbackOperationId: operationId)
            }
            do {
                try await Task.sleep(nanoseconds: delay)
            } catch {
                throw BridgeClientError.remoteFailure(RPCFailure(
                    errno: "ECANCELED", mutationOutcome: "unknown", operationId: operationId
                ))
            }
            delay = min(delay * 2, 5_000_000_000)
        }
        throw BridgeClientError.remoteFailure(RPCFailure(
            errno: "ETIMEDOUT",
            mutationOutcome: "unknown",
            operationId: lastResponse?.operationId ?? operationId
        ))
    }

    private func validateFlushResponse(
        _ response: FlushResponse,
        fallbackOperationId: String
    ) throws -> FlushResult {
        guard let version = response.version else {
            throw uncertainFlush(
                BridgeClientError.malformedResponse,
                operationId: response.operationId ?? fallbackOperationId
            )
        }
        guard !version.id.isEmpty, version.id.utf8.count <= 512,
              version.id.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }),
              version.path.hasPrefix("/"), version.path.utf8.count <= 4_096,
              version.path.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) })
        else {
            throw uncertainFlush(
                BridgeClientError.malformedResponse,
                operationId: response.operationId ?? fallbackOperationId
            )
        }
        return try FlushResult(version: version.id, recoveryPath: response.recoveryPath).validated()
    }

    private func uncertainFlush(_ error: Error, operationId: String? = nil) -> Error {
        if let bridgeError = error as? BridgeClientError {
            switch bridgeError {
            case .remoteFailure(let failure):
                guard failure.mutationOutcome == "unknown" else { return bridgeError }
                if failure.operationId != nil { return error }
                return BridgeClientError.remoteFailure(RPCFailure(
                    errno: failure.errno,
                    recoveryPath: failure.recoveryPath,
                    currentVersionId: failure.currentVersionId,
                    mutationOutcome: "unknown",
                    operationId: operationId
                ))
            case .unavailable, .malformedResponse:
                break
            default:
                return bridgeError
            }
        } else if !(error is CancellationError) && !(error is DecodingError) {
            return error
        }
        return BridgeClientError.remoteFailure(RPCFailure(
            errno: "ETIMEDOUT", mutationOutcome: "unknown", operationId: operationId
        ))
    }

    public func release(handleId: String) async throws {
        guard validHandle(handleId) else { throw BridgeClientError.invalidRead }
        _ = try await request(op: "release", handleId: handleId)
    }

    @discardableResult
    public func closeWrite(handleId: String) async throws -> CloseWriteResult {
        guard validHandle(handleId) else { throw BridgeClientError.invalidRead }
        try Task.checkCancellation()
        let payload: Data
        do {
            payload = try await request(op: "closeWrite", handleId: handleId)
        } catch {
            if error is CancellationError { throw error }
            guard let bridgeError = error as? BridgeClientError,
                  bridgeError == .unavailable || bridgeError == .malformedResponse
            else { throw error }
            try Task.checkCancellation()
            payload = try await request(op: "closeWrite", handleId: handleId)
        }
        return try JSONDecoder().decode(CloseWriteResult.self, from: payload).validated()
    }

    public func mkdir(path: String) async throws {
        guard ItemPath.isCanonical(path), path != "/" else { throw BridgeClientError.invalidPath }
        _ = try await request(op: "mkdir", path: path)
    }

    public func rmdir(path: String) async throws {
        guard ItemPath.isCanonical(path), path != "/" else { throw BridgeClientError.invalidPath }
        _ = try await request(op: "rmdir", path: path)
    }

    public func unlink(path: String, ifVersionId: String) async throws {
        guard ItemPath.isCanonical(path), path != "/", UUID(uuidString: ifVersionId) != nil else {
            throw BridgeClientError.invalidPath
        }
        _ = try await request(op: "unlink", path: path, ifVersionId: ifVersionId)
    }

    public func rename(
        path: String,
        destinationPath: String,
        ifSourceVersionId: String,
        ifDestinationVersionId: String? = nil,
        operationId: String? = nil
    ) async throws -> RenameResult {
        let resolvedOperationId = operationId ?? UUID().uuidString.lowercased()
        guard ItemPath.isCanonical(path), path != "/", ItemPath.isCanonical(destinationPath),
              destinationPath != "/", UUID(uuidString: ifSourceVersionId) != nil,
              ifDestinationVersionId.map({ UUID(uuidString: $0) != nil }) ?? true,
              UUID(uuidString: resolvedOperationId) != nil
        else { throw BridgeClientError.invalidPath }
        let payload = try await request(
            op: "rename", path: path, ifSourceVersionId: ifSourceVersionId,
            destinationPath: destinationPath, destinationVersionId: ifDestinationVersionId,
            operationId: resolvedOperationId, explicitDestinationVersion: true
        )
        return try JSONDecoder().decode(RenameResponse.self, from: payload).entry.validated()
    }

    /// One page of soft-deleted files the key could put back, each with the path it was deleted from.
    public func listTrash(cursor: String? = nil) async throws -> TrashPage {
        guard cursor.map({ $0.utf8.count <= 4_096 }) ?? true else { throw BridgeClientError.invalidPath }
        let payload = try await request(op: "trash", cursor: cursor)
        let page = try JSONDecoder().decode(BridgePage.self, from: payload)
        let paths = try JSONDecoder().decode(TrashPaths.self, from: payload)
        try page.validate()
        guard paths.entries.count == page.entries.count else { throw BridgeClientError.malformedResponse }
        let items = try zip(paths.entries, page.entries).map { located, entry in
            guard !entry.isDirectory, entry.stableFileId != nil,
                  entry.versionId.map({ UUID(uuidString: $0) != nil }) == true,
                  ItemPath.isCanonical(located.path), located.path != "/",
                  (located.path as NSString).lastPathComponent == entry.name
            else { throw BridgeClientError.malformedResponse }
            return TrashedEntry(path: located.path, entry: entry)
        }
        return TrashPage(items: items, nextCursor: page.nextCursor)
    }

    /// Undeletes a trashed file at its path, pinned to the version Finder showed.
    public func restore(path: String, versionId: String) async throws -> RestoreResult {
        guard ItemPath.isCanonical(path), path != "/", UUID(uuidString: versionId) != nil else {
            throw BridgeClientError.invalidPath
        }
        let payload = try await request(op: "restore", path: path, versionId: versionId)
        let result = try JSONDecoder().decode(RestoreResponse.self, from: payload).entry
        guard ItemPath.isCanonical(result.path), UUID(uuidString: result.versionId) != nil else {
            throw BridgeClientError.malformedResponse
        }
        return result
    }

    private func request(
        op: String,
        path: String? = nil,
        cursor: String? = nil,
        versionId: String? = nil,
        offset: Int64? = nil,
        size: Int64? = nil,
        handleId: String? = nil,
        data: String? = nil,
        baseVersionId: String? = nil,
        explicitBaseVersion: Bool = false,
        ifVersionId: String? = nil,
        ifSourceVersionId: String? = nil,
        destinationPath: String? = nil,
        destinationVersionId: String? = nil,
        operationId: String? = nil,
        explicitDestinationVersion: Bool = false,
        truncateOnOpen: Bool = false,
        incomplete: Bool = false
    ) async throws -> Data {
        let id = UUID().uuidString.lowercased()
        var request = URLRequest(url: connection.endpoint)
        request.httpMethod = "POST"
        request.setValue("Bearer \(connection.token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(RPCRequest(
            id: id, op: op, path: path, cursor: cursor,
            versionId: versionId, offset: offset, size: size, handleId: handleId,
            data: data, baseVersionId: baseVersionId,
            explicitBaseVersion: explicitBaseVersion, destinationPath: destinationPath,
            destinationVersionId: destinationVersionId, operationId: operationId,
            ifVersionId: ifVersionId, ifSourceVersionId: ifSourceVersionId,
            explicitDestinationVersion: explicitDestinationVersion,
            truncateOnOpen: truncateOnOpen, incomplete: incomplete
        ))
        let requestLimit = op == "write" ? 1_500_000 : 64_000
        guard (request.httpBody?.count ?? Int.max) <= requestLimit else {
            throw BridgeClientError.invalidRead
        }
        let data: Data
        let response: URLResponse
        try Task.checkCancellation()
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            if error is CancellationError || Task.isCancelled {
                throw CancellationError()
            }
            if let urlError = error as? URLError, urlError.code == .cancelled {
                throw CancellationError()
            }
            throw BridgeClientError.unavailable
        }
        guard let http = response as? HTTPURLResponse else {
            throw BridgeClientError.malformedResponse
        }
        guard http.statusCode == 200 else {
            if (300...399).contains(http.statusCode) {
                throw BridgeClientError.rejected
            }
            throw http.statusCode == 401 || http.statusCode == 403
                ? BridgeClientError.rejected : BridgeClientError.unavailable
        }
        let responseLimit = (op == "read" || op == "readStaged") ? 1_500_000 : 64_000
        guard data.count <= responseLimit else { throw BridgeClientError.malformedResponse }
        let envelope: RPCEnvelope
        do { envelope = try JSONDecoder().decode(RPCEnvelope.self, from: data) }
        catch { throw BridgeClientError.malformedResponse }
        guard envelope.id == id else { throw BridgeClientError.malformedResponse }
        guard envelope.ok else {
            if let errno = envelope.errno {
                guard !errno.isEmpty, errno.utf8.count <= 32,
                      errno.unicodeScalars.allSatisfy({
                          (65...90).contains(Int($0.value)) || (48...57).contains(Int($0.value)) || $0.value == 95
                      }),
                      envelope.recoveryPath.map({
                          $0.hasPrefix("/") && $0.utf8.count <= 4_096 &&
                              $0.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) })
                      }) ?? true,
                      envelope.currentVersionId.map({ !$0.isEmpty && $0.utf8.count <= 512 &&
                          $0.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) })
                      }) ?? true,
                      envelope.mutationOutcome.map({ $0 == "unknown" || $0 == "notSubmitted" }) ?? true,
                      envelope.operationId.map({ UUID(uuidString: $0) != nil }) ?? true
                else { throw BridgeClientError.malformedResponse }
                throw BridgeClientError.remoteFailure(RPCFailure(
                    errno: errno,
                    recoveryPath: envelope.recoveryPath,
                    currentVersionId: envelope.currentVersionId,
                    mutationOutcome: envelope.mutationOutcome,
                    operationId: envelope.operationId
                ))
            }
            throw BridgeClientError.remote("EIO")
        }
        return data
    }

    private func validHandle(_ handleId: String) -> Bool {
        !handleId.isEmpty && handleId.utf8.count <= 256 &&
            handleId.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) })
    }

}

private struct RPCRequest: Encodable {
    let id: String
    let op: String
    let path: String?
    let cursor: String?
    let versionId: String?
    let offset: Int64?
    let size: Int64?
    let handleId: String?
    let data: String?
    let baseVersionId: String?
    let explicitBaseVersion: Bool
    let destinationPath: String?
    let destinationVersionId: String?
    let operationId: String?
    let ifVersionId: String?
    let ifSourceVersionId: String?
    let explicitDestinationVersion: Bool
    let truncateOnOpen: Bool
    let incomplete: Bool

    enum CodingKeys: String, CodingKey {
        case id, op, path, cursor, versionId, offset, size, handleId, data
        case baseVersionId, destinationPath
        case destinationVersionId = "ifDestinationVersionId"
        case operationId, ifVersionId, ifSourceVersionId, truncateOnOpen, incomplete
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(op, forKey: .op)
        try container.encodeIfPresent(path, forKey: .path)
        try container.encodeIfPresent(cursor, forKey: .cursor)
        try container.encodeIfPresent(versionId, forKey: .versionId)
        try container.encodeIfPresent(offset, forKey: .offset)
        try container.encodeIfPresent(size, forKey: .size)
        try container.encodeIfPresent(handleId, forKey: .handleId)
        try container.encodeIfPresent(data, forKey: .data)
        if explicitBaseVersion { try container.encode(baseVersionId, forKey: .baseVersionId) }
        else { try container.encodeIfPresent(baseVersionId, forKey: .baseVersionId) }
        try container.encodeIfPresent(destinationPath, forKey: .destinationPath)
        if explicitDestinationVersion { try container.encode(destinationVersionId, forKey: .destinationVersionId) }
        else { try container.encodeIfPresent(destinationVersionId, forKey: .destinationVersionId) }
        try container.encodeIfPresent(operationId, forKey: .operationId)
        try container.encodeIfPresent(ifVersionId, forKey: .ifVersionId)
        try container.encodeIfPresent(ifSourceVersionId, forKey: .ifSourceVersionId)
        if truncateOnOpen { try container.encode(true, forKey: .truncateOnOpen) }
        if incomplete { try container.encode(true, forKey: .incomplete) }
    }
}

private struct RPCEnvelope: Decodable {
    let id: String
    let ok: Bool
    let errno: String?
    let recoveryPath: String?
    let currentVersionId: String?
    let mutationOutcome: String?
    let operationId: String?
}

private struct CapabilitiesResponse: Decodable { let capabilities: MountCapabilities }
private struct TrashPaths: Decodable {
    struct Located: Decodable { let path: String }
    let entries: [Located]
}
private struct RestoreResponse: Decodable { let entry: RestoreResult }

public struct TrashedEntry: Equatable, Sendable {
    /// The path the file was deleted from; Put Back restores it there.
    public let path: String
    public let entry: BridgeEntry
}

public struct TrashPage: Equatable, Sendable {
    public let items: [TrashedEntry]
    public let nextCursor: String?
}

public struct RestoreResult: Decodable, Equatable, Sendable {
    public let path: String
    public let versionId: String
}
private struct OfflineResponse: Decodable { let offlinePaths: [String] }
private struct EntryResponse: Decodable { let entry: BridgeEntry }
private struct RenameResponse: Decodable { let entry: RenameResult }
private struct DataResponse: Decodable { let data: String }
public struct OpenWriteResult: Decodable, Equatable, Sendable {
    public let handleId: String
    public let recoveryPath: String
    public let size: Int64
    fileprivate func validated() throws -> Self {
        guard !handleId.isEmpty, handleId.utf8.count <= 256,
              handleId.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }),
              recoveryPath.hasPrefix("/"), recoveryPath.utf8.count <= 4_096,
              recoveryPath.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }),
              size >= 0
        else { throw BridgeClientError.malformedResponse }
        return self
    }
}
private struct WriteResponse: Decodable { let bytesWritten: Int }
private struct SizeResponse: Decodable { let size: Int64 }
private struct StagedDataResponse: Decodable { let data: String; let eof: Bool }
private struct FlushResponse: Decodable {
    struct Version: Decodable { let id: String; let path: String }
    let version: Version?
    let recoveryPath: String?
    let pending: Bool?
    let operationId: String?
}
public struct CloseWriteResult: Decodable, Equatable, Sendable {
    public let recoveryPath: String?

    public init(recoveryPath: String? = nil) {
        self.recoveryPath = recoveryPath
    }

    fileprivate func validated() throws -> Self {
        guard recoveryPath.map({
            $0.hasPrefix("/") && $0.utf8.count <= 4_096 &&
                $0.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) })
        }) ?? true
        else { throw BridgeClientError.malformedResponse }
        return self
    }
}

public struct FlushResult: Decodable, Equatable, Sendable {
    public let version: String
    public let recoveryPath: String?
    fileprivate func validated() throws -> Self {
        guard !version.isEmpty, version.utf8.count <= 512,
              version.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }),
              recoveryPath.map({ $0.hasPrefix("/") && $0.utf8.count <= 4_096 &&
                  $0.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) })
              }) ?? true
        else { throw BridgeClientError.malformedResponse }
        return self
    }
}
public struct RenameResult: Decodable, Equatable, Sendable {
    public let id: String
    public let path: String
    public let versionId: String
    fileprivate func validated() throws -> Self {
        guard UUID(uuidString: id) != nil, ItemPath.isCanonical(path),
              !versionId.isEmpty, versionId.utf8.count <= 512
        else { throw BridgeClientError.malformedResponse }
        return self
    }
}

private extension Data {
    init?(base64URL value: String) {
        var encoded = value.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let padding = (4 - encoded.count % 4) % 4
        encoded += String(repeating: "=", count: padding)
        self.init(base64Encoded: encoded)
    }

    var base64URLString: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
