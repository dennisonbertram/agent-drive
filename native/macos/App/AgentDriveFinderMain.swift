import AppKit
import Darwin
import Dispatch
import FileProvider
import Foundation
import Security

@main
enum AgentDriveFinder {
    static func main() async {
        // Opened from Finder or Spotlight: show the menu bar item and exit.
        if CommandLine.arguments.count == 1 {
            await openMenuBarApp(launchedByMount: false)
            exit(0)
        }
        let arguments = Array(CommandLine.arguments.dropFirst())
        if arguments.first == "signal" {
            await signalWorkingSet(arguments: arguments)
        }
        do {
            let command = CommandLine.arguments.dropFirst().first
            if command == "tidy" {
                try await tidyLegacyDomains()
                return
            }
            // `connect-drives`: one `Agent Drive` domain with a folder per drive.
            let multiDrive = command == "connect-drives"
            guard multiDrive || command == "connect" else {
                throw BootstrapError.invalidCommand
            }
            let input = try readOneLine(limit: 4_096)
            let request = multiDrive
                ? try JSONDecoder().decode(ConnectDrivesInput.self, from: input).request
                : try JSONDecoder().decode(ConnectInput.self, from: input)
            let connection = try MountConnection(
                driveId: request.driveId,
                port: request.port,
                token: request.token
            )
            let sessionId = UUID().uuidString.lowercased()
            let descriptor = try MountDescriptor(connection: connection, sessionId: sessionId)
            let store = try ConnectionStore(directory: appGroupDirectory())
            let session = try store.startSession(descriptor)

            var registration: DomainRegistration?
            do {
                let registered = try await registerDomain(
                    identifier: multiDrive
                        ? MultiDrive.domainIdentifier
                        : "agent-drive-\(connection.driveId)",
                    displayName: multiDrive
                        ? MultiDrive.displayName
                        : "Agent Drive \(connection.driveId.prefix(8))",
                    temporaryDomain: request.temporaryDomain == true,
                    session: session
                )
                registration = registered
                // The offline list may have changed while the drive was not mounted.
                try? await registered.manager.signalEnumerator(for: .workingSet)
                let root = try await userVisibleURL(manager: registered.manager)
                guard root.path.utf8.count <= 4_096 else { throw BootstrapError.invalidMountPath }
                let output = try JSONEncoder().encode(
                    ConnectOutput(path: root.path, protocolVersion: 2)
                )
                // The sandboxed app cannot reach the CLI over loopback, so the CLI tells it on
                // stdin (`refresh`) when the drive list changed, and Finder is asked to look again.
                let manager = registered.manager
                var onLine: (@Sendable (String) -> Void)?
                if multiDrive {
                    onLine = { line in
                        guard line == "refresh" else { return }
                        Task {
                            try? await manager.signalEnumerator(for: .rootContainer)
                            try? await manager.signalEnumerator(for: .workingSet)
                        }
                    }
                }
                await waitForTermination(onLine: onLine) {
                    FileHandle.standardOutput.write(output)
                    FileHandle.standardOutput.write(Data([0x0a]))
                    // Each real mount (including the login-time one) brings up the menu bar item.
                    if request.temporaryDomain != true { Task { await openMenuBarApp(launchedByMount: true) } }
                }
                try await finishDomain(registered, temporaryDomain: request.temporaryDomain, session: session)
                registration = nil
                try? session.close()
            } catch {
                if let registration {
                    await finishDomainBestEffort(
                        registration, temporaryDomain: request.temporaryDomain, session: session
                    )
                }
                try? session.close()
                throw error
            }
        } catch {
            FileHandle.standardError.write(Data("Agent Drive Finder could not connect (\(safeErrorDiagnostic(error))).\n".utf8))
            exit(1)
        }
    }

    /// Opens the embedded menu bar app without activating it, only if it is signed for this
    /// helper's own team with the menu app's bundle ID. Best effort: the mount never depends on it.
    /// A mount-triggered launch says so, so the menu app can stay quiet when Open at Login is off.
    private static func openMenuBarApp(launchedByMount: Bool) async {
        let menuApp = Bundle.main.bundleURL
            .appendingPathComponent(MenuAppRequirement.relativePath, isDirectory: true)
        guard FileManager.default.fileExists(atPath: menuApp.path), menuAppIsGenuine(menuApp) else { return }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.addsToRecentItems = false
        if launchedByMount { configuration.arguments = ["--launched-by-mount"] }
        _ = try? await NSWorkspace.shared.openApplication(at: menuApp, configuration: configuration)
    }

    private static func menuAppIsGenuine(_ url: URL) -> Bool {
        var me: SecCode?
        var myStatic: SecStaticCode?
        var info: CFDictionary?
        guard SecCodeCopySelf([], &me) == errSecSuccess, let me,
              SecCodeCopyStaticCode(me, [], &myStatic) == errSecSuccess, let myStatic,
              SecCodeCopySigningInformation(myStatic, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
                == errSecSuccess,
              let team = (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String,
              let text = MenuAppRequirement.requirement(teamIdentifier: team)
        else { return false }
        var requirement: SecRequirement?
        var code: SecStaticCode?
        guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess,
              let requirement,
              SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code
        else { return false }
        let flags = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSStrictValidate | kSecCSCheckNestedCode)
        return SecStaticCodeCheckValidity(code, flags, requirement) == errSecSuccess
    }

    /// `tidy`: removes the older per-drive domains (`agent-drive-<uuid>`). A domain whose drive
    /// still has pending CLI uploads, or that an older mount is using, is kept. macOS moves any
    /// edits it has not synced yet to a preserved location, which is reported.
    private static func tidyLegacyDomains() async throws {
        let input = try readOneLine(limit: 64 * 1_024)
        let request = try JSONDecoder().decode(TidyInput.self, from: input)
        let store = try ConnectionStore(directory: appGroupDirectory())
        let domains = try await availableDomains()
        let plan = ProviderDomainCleanupPolicy.legacyCleanupPlan(
            domainIdentifiers: domains.map(\.identifier.rawValue),
            pendingDriveIds: Set(request.pendingDriveIds),
            keepAll: request.keepAll == true,
            isLocked: { store.isLocked(driveId: $0) }
        )
        // One JSON line per outcome, written at once: a preserved location is never lost to a
        // later removal that stalls.
        await ProviderDomainCleanupPolicy.runLegacyCleanup(
            plan: plan,
            store: store,
            remove: { identifier in
                guard let domain = domains.first(where: { $0.identifier.rawValue == identifier }) else {
                    return nil
                }
                return try await NSFileProviderManager.remove(
                    domain, mode: ProviderDomainCleanupPolicy.legacyRemovalMode
                )
            },
            emit: { event in
                let line: TidyLine
                switch event {
                case .kept(let driveId): line = TidyLine(event: "kept", driveId: driveId, preservedPath: nil)
                case .removed(let driveId, let path):
                    line = TidyLine(event: "removed", driveId: driveId, preservedPath: path)
                case .busy(let driveId): line = TidyLine(event: "busy", driveId: driveId, preservedPath: nil)
                case .failed(let driveId): line = TidyLine(event: "failed", driveId: driveId, preservedPath: nil)
                }
                if let data = try? JSONEncoder().encode(line) {
                    FileHandle.standardOutput.write(data + Data([0x0a]))
                }
            }
        )
        FileHandle.standardOutput.write(Data("{\"event\":\"done\"}\n".utf8))
    }

    /// `signal DRIVE_ID`: `agent-drive offline add|remove` asks the extension to re-read the
    /// offline list from the running mount: the one `Agent Drive` domain and, for a mount of
    /// one drive with an older layout, that drive's own domain. Exits 0 once macOS accepted it.
    private static func signalWorkingSet(arguments: [String]) async -> Never {
        do {
            guard arguments.count == 2, let uuid = UUID(uuidString: arguments[1]) else {
                throw BootstrapError.invalidInput
            }
            let identifiers: Set<String> = [
                MultiDrive.domainIdentifier, "agent-drive-\(uuid.uuidString.lowercased())",
            ]
            let managers = try await availableDomains()
                .filter { identifiers.contains($0.identifier.rawValue) }
                .compactMap { NSFileProviderManager(for: $0) }
            guard !managers.isEmpty else { throw BootstrapError.domainUnavailable }
            for manager in managers { try await manager.signalEnumerator(for: .workingSet) }
            exit(0)
        } catch {
            FileHandle.standardError.write(Data("Agent Drive Finder could not signal (\(safeErrorDiagnostic(error))).\n".utf8))
            exit(1)
        }
    }

    private static func registerDomain(
        identifier rawIdentifier: String,
        displayName: String,
        temporaryDomain: Bool,
        session: MountSession
    ) async throws -> DomainRegistration {
        let identifier = NSFileProviderDomainIdentifier(rawIdentifier)
        let proposed = NSFileProviderDomain(identifier: identifier, displayName: displayName)
        // Show soft-deleted files in Finder's Trash with Put Back. The extension only offers
        // Move to Trash and Put Back when the CLI's capabilities allow them.
        proposed.supportsSyncingTrash = true
        let domains = try await availableDomains()
        let selected: NSFileProviderDomain
        let createdByCurrentSession: Bool
        if let existing = domains.first(where: { $0.identifier == identifier }) {
            guard !temporaryDomain else { throw BootstrapError.temporaryDomainAlreadyExists }
            guard existing.userEnabled else { throw BootstrapError.domainDisabled }
            if existing.isDisconnected {
                guard let existingManager = NSFileProviderManager(for: existing) else {
                    throw BootstrapError.domainUnavailable
                }
                try await existingManager.reconnect()
                selected = existing
                createdByCurrentSession = false
            } else {
                selected = existing
                createdByCurrentSession = false
            }
        } else {
            try await NSFileProviderManager.add(proposed)
            selected = proposed
            createdByCurrentSession = true
        }
        guard let manager = NSFileProviderManager(for: selected) else {
            if temporaryDomain && createdByCurrentSession && session.isCurrentOwner {
                _ = try await NSFileProviderManager.remove(
                    selected, mode: .preserveDirtyUserData
                )
            }
            throw BootstrapError.domainUnavailable
        }
        return DomainRegistration(domain: selected, manager: manager, createdByCurrentSession: createdByCurrentSession)
    }

    private static func finishDomain(
        _ registration: DomainRegistration,
        temporaryDomain: Bool?,
        session: MountSession
    ) async throws {
        if temporaryDomain == true {
            guard ProviderDomainCleanupPolicy.shouldRemove(
                temporaryDomain: temporaryDomain,
                createdByCurrentSession: registration.createdByCurrentSession,
                ownsSession: session.isCurrentOwner
            ) else { return }
            _ = try await NSFileProviderManager.remove(
                registration.domain, mode: .preserveDirtyUserData
            )
        } else if let manager = NSFileProviderManager(for: registration.domain) {
            try? await manager.disconnect(reason: "Agent Drive mount stopped.", options: [])
        }
    }

    private static func finishDomainBestEffort(
        _ registration: DomainRegistration,
        temporaryDomain: Bool?,
        session: MountSession
    ) async {
        do {
            try await finishDomain(registration, temporaryDomain: temporaryDomain, session: session)
        } catch {
            // The diagnostic is intentionally limited to an allow-listed category.
            FileHandle.standardError.write(Data(
                "Agent Drive Finder domain cleanup failed (\(safeErrorDiagnostic(error))).\n".utf8
            ))
        }
    }

    private static func availableDomains() async throws -> [NSFileProviderDomain] {
        try await withCheckedThrowingContinuation { continuation in
            NSFileProviderManager.getDomainsWithCompletionHandler { domains, error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume(returning: domains ?? []) }
            }
        }
    }

    private static func userVisibleURL(manager: NSFileProviderManager) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            manager.getUserVisibleURL(for: .rootContainer) { url, error in
                if let error { continuation.resume(throwing: error) }
                else if let url { continuation.resume(returning: url) }
                else { continuation.resume(throwing: BootstrapError.domainUnavailable) }
            }
        }
    }

    private static func appGroupDirectory() throws -> URL {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "AgentDriveAppGroup") as? String,
              !group.contains("$("),
              let base = FileManager.default.containerURL(
                forSecurityApplicationGroupIdentifier: group
              )
        else { throw BootstrapError.appGroupUnavailable }
        return base.appendingPathComponent("AgentDriveFinder", isDirectory: true)
    }

    private static func readOneLine(limit: Int) throws -> Data {
        var result = Data()
        while result.count < limit {
            let byte = try FileHandle.standardInput.read(upToCount: 1) ?? Data()
            guard let value = byte.first else { break }
            if value == 0x0a { return result }
            result.append(value)
        }
        guard result.count < limit else { throw BootstrapError.invalidInput }
        throw BootstrapError.invalidInput
    }

    private static func waitForTermination(
        onLine: (@Sendable (String) -> Void)? = nil,
        reportReady: () -> Void
    ) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let waiter = SignalWaiter(continuation, onLine: onLine)
            // The signal sources retain their handler for the lifetime of the
            // wait; the handler retains the waiter until it resumes this task.
            waiter.start(reportReady: reportReady)
        }
    }
}

private func safeErrorDiagnostic(_ error: Error) -> String {
    if let error = error as? BootstrapError {
        switch error {
        case .invalidCommand: return "unsupported-command [bootstrap:1]"
        case .invalidInput: return "invalid-startup-input [bootstrap:2]"
        case .invalidMountPath: return "invalid-mount-path [bootstrap:3]"
        case .appGroupUnavailable: return "shared-container-unavailable [bootstrap:4]"
        case .domainDisabled: return "file-provider-domain-disabled-in-system-settings [bootstrap:5]"
        case .domainUnavailable: return "file-provider-registration-failed [bootstrap:6]"
        case .temporaryDomainAlreadyExists: return "temporary-domain-already-exists [bootstrap:7]"
        }
    }
    if let error = error as? BridgeClientError {
        switch error {
        case .rejected: return "drive-already-mounted-or-shared-state-rejected [bridge:rejected]"
        case .notPermitted: return "operation-not-permitted [bridge:not-permitted]"
        case .invalidConnection: return "invalid-startup-connection [bridge:invalid-connection]"
        case .invalidPath: return "invalid-mount-path [bridge:invalid-path]"
        case .unavailable: return "file-provider-service-unavailable [bridge:unavailable]"
        case .invalidRead: return "connection-failed [bridge:invalid-read]"
        case .malformedResponse: return "connection-failed [bridge:malformed-response]"
        case .remote: return "connection-failed [bridge:remote-error]"
        case .remoteFailure: return "connection-failed [bridge:remote-error]"
        }
    }
    let system = error as NSError
    let domain: String
    switch system.domain {
    case NSFileProviderErrorDomain: domain = "FileProviderErrorDomain"
    case NSCocoaErrorDomain: domain = "CocoaErrorDomain"
    case NSPOSIXErrorDomain: domain = "POSIXErrorDomain"
    case NSOSStatusErrorDomain: domain = "OSStatusErrorDomain"
    default: domain = "SystemErrorDomain"
    }
    if system.domain == NSFileProviderErrorDomain {
        switch system.code {
        case -1000: return "file-provider-not-authenticated [\(domain):\(system.code)]"
        case -1004: return "file-provider-server-unreachable [\(domain):\(system.code)]"
        case -2001, -2002, -2003, -2004, -2014:
            return "file-provider-extension-unavailable [\(domain):\(system.code)]"
        default: return "file-provider-registration-failed [\(domain):\(system.code)]"
        }
    }
    return "file-provider-registration-failed [\(domain):\(system.code)]"
}

private struct ConnectInput: Decodable {
    let driveId: String
    let port: Int
    let token: String
    let temporaryDomain: Bool?
}

/// `connect-drives` takes no drive: the CLI routes `/<driveId>/...` paths itself.
private struct ConnectDrivesInput: Decodable {
    let port: Int
    let token: String

    var request: ConnectInput {
        ConnectInput(driveId: MultiDrive.connectionKey, port: port, token: token, temporaryDomain: nil)
    }
}

private struct TidyInput: Decodable {
    let pendingDriveIds: [String]
    /// The CLI found a pending journal it cannot attribute to a drive: keep every old domain.
    let keepAll: Bool?
}

private struct TidyLine: Encodable {
    let event: String
    let driveId: String
    let preservedPath: String?
}

private struct DomainRegistration {
    let domain: NSFileProviderDomain
    let manager: NSFileProviderManager
    let createdByCurrentSession: Bool
}

private struct ConnectOutput: Encodable {
    let path: String
    let protocolVersion: Int
}

private enum BootstrapError: Error {
    case invalidCommand
    case invalidInput
    case invalidMountPath
    case appGroupUnavailable
    case domainDisabled
    case domainUnavailable
    case temporaryDomainAlreadyExists
}

private final class SignalWaiter: @unchecked Sendable {
    private let continuation: CheckedContinuation<Void, Never>
    private let lock = NSLock()
    private var sources: [DispatchSourceSignal] = []
    private var inputSource: DispatchSourceRead?
    private var didStart = false
    private var didFinish = false
    /// With a line handler, stdin carries commands and only EOF stops; without one, any input stops.
    private let onLine: (@Sendable (String) -> Void)?
    private var pending = Data()

    init(_ continuation: CheckedContinuation<Void, Never>, onLine: (@Sendable (String) -> Void)? = nil) {
        self.continuation = continuation
        self.onLine = onLine
    }

    private func readInput() {
        guard let onLine else { return finish() }
        var buffer = [UInt8](repeating: 0, count: 1_024)
        let count = Darwin.read(STDIN_FILENO, &buffer, buffer.count)
        guard count > 0 else { return finish() }
        pending.append(contentsOf: buffer[0..<count])
        while let newline = pending.firstIndex(of: 0x0a) {
            let line = String(decoding: pending[pending.startIndex..<newline], as: UTF8.self)
            pending.removeSubrange(pending.startIndex...newline)
            onLine(line)
        }
        if pending.count > 4_096 { pending.removeAll() }
    }

    func start(reportReady: () -> Void) {
        lock.lock()
        guard !didStart, !didFinish else {
            lock.unlock()
            return
        }
        didStart = true
        for signalNumber in [SIGTERM, SIGINT] {
            Darwin.signal(signalNumber, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .main)
            source.setEventHandler { [self] in finish() }
            sources.append(source)
            source.resume()
        }
        let inputSource = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
        inputSource.setEventHandler { [self] in readInput() }
        self.inputSource = inputSource
        inputSource.resume()
        reportReady()
        lock.unlock()
    }

    private func finish() {
        lock.lock()
        guard !didFinish else {
            lock.unlock()
            return
        }
        didFinish = true
        let signalSources = sources
        let stdinSource = inputSource
        sources.removeAll()
        inputSource = nil
        lock.unlock()
        for source in signalSources { source.cancel() }
        stdinSource?.cancel()
        continuation.resume()
    }
}
