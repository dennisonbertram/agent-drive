import Foundation

public struct ActiveProviderSession: Sendable {
    public let descriptor: MountDescriptor
    public let connection: MountConnection
    public let bridge: DriveBridge
    public let capabilities: MountCapabilities

    public init(
        descriptor: MountDescriptor,
        connection: MountConnection,
        bridge: DriveBridge,
        capabilities: MountCapabilities
    ) {
        self.descriptor = descriptor
        self.connection = connection
        self.bridge = bridge
        self.capabilities = capabilities
    }
}

/// Serialized owner of the active `MountDescriptor`, `DriveBridge`, cached `MountCapabilities`,
/// and in-flight extension tasks. Reloads descriptors across helper restarts and prevents stale
/// or invalidated callbacks from publishing state.
public actor ProviderConnectionState {
    private let loadDescriptor: @Sendable () throws -> MountDescriptor
    private let ownedSession: URLSession?
    private let makeBridge: @Sendable (MountConnection) -> DriveBridge
    /// The multi-drive domain refetches capabilities so added or removed drives take effect.
    private let capabilityLifetime: TimeInterval?
    private let now: @Sendable () -> Date
    private var capabilitiesFetchedAt: Date?
    private let pathIdentity: Bool

    private var invalidated = false
    private var activeDescriptor: MountDescriptor?
    private var cachedCapabilities: MountCapabilities?
    private var capabilityGeneration: UInt64 = 0
    private var inFlightCapability: (generation: UInt64, sessionId: String, task: Task<MountCapabilities, Error>)?
    private var ownedTasks: [UUID: Task<Void, Never>] = [:]

    public init(
        loadDescriptor: @escaping @Sendable () throws -> MountDescriptor,
        session: URLSession? = nil,
        capabilityLifetime: TimeInterval? = nil,
        now: @escaping @Sendable () -> Date = { Date() },
        pathIdentity: Bool = false
    ) {
        self.loadDescriptor = loadDescriptor
        self.pathIdentity = pathIdentity
        self.capabilityLifetime = capabilityLifetime
        self.now = now
        if let session {
            self.ownedSession = nil
            self.makeBridge = { connection in DriveBridge(connection: connection, session: session) }
        } else {
            let ephemeral = DriveBridge.makeOwnedSession()
            self.ownedSession = ephemeral
            self.makeBridge = { connection in DriveBridge(connection: connection, session: ephemeral) }
        }
    }

    public init(
        store: ConnectionStore,
        driveId: String,
        session: URLSession? = nil,
        capabilityLifetime: TimeInterval? = nil
    ) {
        self.init(
            loadDescriptor: { try store.load(driveId: driveId) },
            session: session,
            capabilityLifetime: capabilityLifetime
        )
    }

    public var isInvalidated: Bool { invalidated }

    public var currentCachedCapabilities: MountCapabilities? { cachedCapabilities }

    public var currentDescriptor: MountDescriptor? { activeDescriptor }

    /// Resolves the current descriptor and capabilities, reloading from `ConnectionStore` whenever
    /// the descriptor is missing, changed, or previously failed.
    public func activeSession() async throws -> ActiveProviderSession {
        guard !invalidated else { throw BridgeClientError.unavailable }
        try Task.checkCancellation()

        let descriptor = try loadDescriptor()
        guard let connection = descriptor.connection else {
            clearActiveState()
            throw BridgeClientError.unavailable
        }

        if activeDescriptor != descriptor {
            transition(to: descriptor)
        }

        let bridge = makeBridge(connection)
        if let fetchedAt = capabilitiesFetchedAt, let capabilityLifetime,
           now().timeIntervalSince(fetchedAt) >= capabilityLifetime {
            cachedCapabilities = nil
        }
        if let cachedCapabilities, activeDescriptor == descriptor {
            return ActiveProviderSession(
                descriptor: descriptor,
                connection: connection,
                bridge: bridge,
                capabilities: cachedCapabilities
            )
        }

        let capabilities = try await fetchCapabilities(for: descriptor, bridge: bridge)
        guard !invalidated else { throw BridgeClientError.unavailable }
        return ActiveProviderSession(
            descriptor: descriptor,
            connection: connection,
            bridge: bridge,
            capabilities: capabilities
        )
    }

    /// Like `activeSession()`, but fetches capabilities again (the offline list can change while
    /// the mount runs); later operations then use the refreshed capabilities.
    public func refreshedSession() async throws -> ActiveProviderSession {
        // Never join a request that started before the caller's signal: drop the cache and any
        // in-flight fetch (left running for its own awaiters) so a new request starts now.
        capabilityGeneration &+= 1
        inFlightCapability = nil
        cachedCapabilities = nil
        return try await activeSession()
    }

    /// Runs an idempotent operation against the active bridge. If the call fails with
    /// `.unavailable` or `.rejected`, invalidates the cached session and retries once if
    /// `ConnectionStore` now holds a newer descriptor (e.g. after a helper restart).
    public func withSession<T: Sendable>(
        retryOnSessionChange: Bool = true,
        _ operation: @Sendable (ActiveProviderSession) async throws -> T
    ) async throws -> T {
        let session = try await activeSession()
        do {
            return try await operation(session)
        } catch {
            if error is CancellationError { throw error }
            if let bridgeError = error as? BridgeClientError,
               bridgeError == .unavailable || bridgeError == .rejected {
                noteFailure(bridgeError, forSessionId: session.descriptor.sessionId)
                if retryOnSessionChange, !invalidated {
                    try Task.checkCancellation()
                    if let reloaded = try? loadDescriptor(), reloaded != session.descriptor {
                        let refreshed = try await activeSession()
                        return try await operation(refreshed)
                    }
                }
            }
            throw error
        }
    }

    /// Evicts cached descriptor/capabilities for a session that returned `.unavailable` or `.rejected`.
    public func noteFailure(_ error: BridgeClientError, forSessionId sessionId: String) {
        guard error == .unavailable || error == .rejected else { return }
        guard activeDescriptor?.sessionId == sessionId else { return }
        clearActiveState()
    }

    /// Registers a task owned by this extension so `invalidate()` cancels it.
    public func registerTask(_ task: Task<Void, Never>) -> UUID {
        let id = UUID()
        if invalidated {
            task.cancel()
        } else {
            ownedTasks[id] = task
        }
        return id
    }

    public func unregisterTask(_ id: UUID) {
        ownedTasks.removeValue(forKey: id)
    }

    /// Cancels all owned tasks and in-flight capability fetches, clears cached state,
    /// and prevents any late callback from publishing results.
    public func invalidate() {
        guard !invalidated else { return }
        invalidated = true
        clearActiveState()
        let tasks = ownedTasks.values
        ownedTasks.removeAll()
        for task in tasks {
            task.cancel()
        }
        ownedSession?.invalidateAndCancel()
    }

    private func transition(to descriptor: MountDescriptor) {
        capabilityGeneration &+= 1
        inFlightCapability?.task.cancel()
        inFlightCapability = nil
        cachedCapabilities = nil
        activeDescriptor = descriptor
    }

    private func clearActiveState() {
        capabilityGeneration &+= 1
        inFlightCapability?.task.cancel()
        inFlightCapability = nil
        cachedCapabilities = nil
        activeDescriptor = nil
    }

    private func fetchCapabilities(
        for descriptor: MountDescriptor,
        bridge: DriveBridge
    ) async throws -> MountCapabilities {
        if let inFlight = inFlightCapability, inFlight.sessionId == descriptor.sessionId {
            return try await awaitCapabilityTask(
                inFlight.task,
                generation: inFlight.generation,
                sessionId: descriptor.sessionId
            )
        }

        capabilityGeneration &+= 1
        let generation = capabilityGeneration
        let sessionId = descriptor.sessionId
        let pathIdentity = self.pathIdentity
        let task = Task<MountCapabilities, Error> {
            var capabilities = try await bridge.capabilities()
            capabilities.pathIdentity = pathIdentity
            // A failed list fetch fails the session rather than reading as "nothing pinned".
            if capabilities.offlineRevision != nil {
                capabilities.offlinePaths = try await bridge.offlinePaths()
            }
            return capabilities
        }
        inFlightCapability = (generation, sessionId, task)
        return try await awaitCapabilityTask(task, generation: generation, sessionId: sessionId)
    }

    private func awaitCapabilityTask(
        _ task: Task<MountCapabilities, Error>,
        generation: UInt64,
        sessionId: String
    ) async throws -> MountCapabilities {
        do {
            let capabilities = try await task.value
            if !invalidated,
               capabilityGeneration == generation,
               activeDescriptor?.sessionId == sessionId {
                cachedCapabilities = capabilities
                capabilitiesFetchedAt = now()
                inFlightCapability = nil
            } else if inFlightCapability?.generation == generation {
                inFlightCapability = nil
            }
            if invalidated {
                throw BridgeClientError.unavailable
            }
            return capabilities
        } catch {
            if inFlightCapability?.generation == generation {
                inFlightCapability = nil
            }
            if let bridgeError = error as? BridgeClientError,
               bridgeError == .unavailable || bridgeError == .rejected,
               activeDescriptor?.sessionId == sessionId {
                clearActiveState()
            }
            throw error
        }
    }
}
