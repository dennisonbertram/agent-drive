import FileProvider
import Foundation

public enum ProviderEnumerationState {
    public static let initialSyncAnchor = Data("initial".utf8)
    public static let defaultMaxPages = 4_096

    public static func cursor(for page: NSFileProviderPage) throws -> String? {
        if page == (NSFileProviderPage.initialPageSortedByName as NSFileProviderPage) ||
            page == (NSFileProviderPage.initialPageSortedByDate as NSFileProviderPage) {
            return nil
        }
        guard let cursor = String(data: page.rawValue, encoding: .utf8),
              !cursor.isEmpty, cursor.utf8.count <= 4_096
        else { throw BridgeClientError.invalidPath }
        return cursor
    }

    public static func page(after cursor: String?) -> NSFileProviderPage? {
        cursor.map { NSFileProviderPage(rawValue: Data($0.utf8)) }
    }

    public static func isCurrent(_ received: NSFileProviderSyncAnchor, expected: Data) -> Bool {
        received.rawValue == expected
    }
}

private struct UncheckedSendableBox<Value>: @unchecked Sendable {
    let value: Value
}

private struct PendingEnumerationPass {
    var items: [String: FileProviderItem] = [:]
    var seenCursors: Set<String> = []
    var expectedCursor: String?
    var pageCount: Int = 0
}

/// The last published snapshot and anchor per folder, shared by every enumerator the extension
/// creates for it. macOS recreates enumerators often; without this each new one would start at
/// `initial` and expire the anchor macOS holds, forcing a full rescan every time.
public final class EnumerationStateCache: @unchecked Sendable {
    private let lock = NSLock()
    // ponytail: unbounded per enumerated folder for the extension's lifetime; add LRU if it grows.
    private var states: [String: (snapshot: [String: FileProviderItem], anchor: Data)] = [:]

    public init() {}

    func state(for key: String) -> (snapshot: [String: FileProviderItem], anchor: Data)? {
        lock.withLock { states[key] }
    }

    func publish(_ key: String, snapshot: [String: FileProviderItem], anchor: Data) {
        lock.withLock { states[key] = (snapshot, anchor) }
    }
}

public final class ProviderDirectoryEnumerator: NSObject, NSFileProviderEnumerator, @unchecked Sendable {
    private let path: String?
    private let connectionState: ProviderConnectionState
    private let identityStore: ItemIdentityStore
    private let maxPages: Int
    /// Enumerates Finder's Trash (soft-deleted files) instead of a directory.
    private let listsTrash: Bool
    private let onFilesRemoved: @Sendable () -> Void
    private let stateCache: EnumerationStateCache?
    private static let workingSetKey = "\u{0}working-set"
    private static let trashKey = "\u{0}trash"
    /// This enumerator's entry in the shared state cache.
    private var cacheKey: String { listsTrash ? Self.trashKey : (path ?? Self.workingSetKey) }
    private let lock = NSLock()
    private var publishedSnapshot: [String: FileProviderItem] = [:]
    private var publishedAnchor: Data = ProviderEnumerationState.initialSyncAnchor
    private var pendingPass: PendingEnumerationPass?
    private var activeTasks: [UUID: Task<Void, Never>] = [:]
    private var isInvalidated = false

    public init(
        path: String?,
        connectionState: ProviderConnectionState,
        identityStore: ItemIdentityStore,
        maxPages: Int = ProviderEnumerationState.defaultMaxPages,
        listsTrash: Bool = false,
        onFilesRemoved: @escaping @Sendable () -> Void = {},
        stateCache: EnumerationStateCache? = nil
    ) {
        self.onFilesRemoved = onFilesRemoved
        self.path = path
        self.connectionState = connectionState
        self.identityStore = identityStore
        self.maxPages = max(1, maxPages)
        self.listsTrash = listsTrash
        self.stateCache = stateCache
        if let cached = stateCache?.state(for: listsTrash ? Self.trashKey : (path ?? Self.workingSetKey)) {
            publishedSnapshot = cached.snapshot
            publishedAnchor = cached.anchor
        }
    }

    /// One listing page as provider items. The Trash is empty when the key cannot use it.
    private func fetchPage(
        _ session: ActiveProviderSession,
        cursor: String?
    ) async throws -> (items: [FileProviderItem], batch: [(path: String, entry: BridgeEntry)], nextCursor: String?) {
        if listsTrash {
            guard session.capabilities.supportsTrash else { return ([], [], nil) }
            let page = try await session.bridge.listTrash(cursor: cursor)
            let items = page.items.map {
                FileProviderItem(path: $0.path, entry: $0.entry, capabilities: session.capabilities, trashed: true)
            }
            return (items, page.items.map { ($0.path, $0.entry) }, page.nextCursor)
        }
        guard let path else { return ([], [], nil) }
        let page = try await session.bridge.list(path: path, cursor: cursor)
        var batch: [(path: String, entry: BridgeEntry)] = []
        let items = page.entries.map { entry -> FileProviderItem in
            let childPath = ItemPath.childPath(parent: path, entry: entry)
            batch.append((childPath, entry))
            return FileProviderItem(path: childPath, entry: entry, capabilities: session.capabilities)
        }
        return (items, batch, page.nextCursor)
    }

    /// Exposed for regression tests verifying that partial/failed enumerations do not mutate published state.
    public var currentPublishedSnapshot: [String: FileProviderItem] {
        lock.withLock { publishedSnapshot }
    }

    public var currentPublishedAnchorData: Data {
        lock.withLock { publishedAnchor }
    }

    public func invalidate() {
        let tasksToCancel: [Task<Void, Never>] = lock.withLock {
            isInvalidated = true
            pendingPass = nil
            let tasks = Array(activeTasks.values)
            activeTasks.removeAll()
            return tasks
        }
        for task in tasksToCancel {
            task.cancel()
        }
    }

    public func enumerateItems(
        for observer: NSFileProviderEnumerationObserver,
        startingAt page: NSFileProviderPage
    ) {
        guard path != nil || listsTrash else {
            observer.didEnumerate([])
            observer.finishEnumerating(upTo: nil)
            return
        }
        let cursor: String?
        do {
            cursor = try ProviderEnumerationState.cursor(for: page)
        } catch {
            observer.finishEnumeratingWithError(
                NSError(
                    domain: NSFileProviderErrorDomain,
                    code: NSFileProviderError.pageExpired.rawValue
                )
            )
            return
        }

        let startError: NSError? = lock.withLock {
            if isInvalidated {
                return NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
            }
            if cursor == nil {
                pendingPass = PendingEnumerationPass()
                return nil
            }
            guard let pass = pendingPass, pass.expectedCursor == cursor else {
                pendingPass = nil
                return NSError(
                    domain: NSFileProviderErrorDomain,
                    code: NSFileProviderError.pageExpired.rawValue
                )
            }
            if pass.pageCount >= maxPages {
                pendingPass = nil
                return providerError(BridgeClientError.malformedResponse)
            }
            return nil
        }
        if let startError {
            observer.finishEnumeratingWithError(startError)
            return
        }

        let taskId = UUID()
        let observerBox = UncheckedSendableBox(value: observer)
        let task = Task { [weak self] in
            let observer = observerBox.value
            guard let self else { return }
            defer {
                self.lock.withLock { _ = self.activeTasks.removeValue(forKey: taskId) }
            }
            do {
                try Task.checkCancellation()
                let result = try await self.connectionState.withSession { session in
                    try await self.fetchPage(session, cursor: cursor)
                }
                try Task.checkCancellation()

                let items = result.items
                if self.listsTrash {
                    await self.identityStore.recordTrashedBatch(result.batch)
                } else {
                    await self.identityStore.recordBatch(result.batch)
                }

                enum PageOutcome {
                    case cancelled
                    case failed(NSError)
                    case continueNext(NSFileProviderPage)
                    case finished
                }

                let outcome: PageOutcome = self.lock.withLock {
                    guard !self.isInvalidated else { return .cancelled }
                    guard var pass = self.pendingPass else {
                        return .failed(NSError(
                            domain: NSFileProviderErrorDomain,
                            code: NSFileProviderError.pageExpired.rawValue
                        ))
                    }
                    pass.pageCount += 1
                    if pass.pageCount > self.maxPages {
                        self.pendingPass = nil
                        return .failed(providerError(BridgeClientError.malformedResponse))
                    }
                    for item in items {
                        pass.items[item.itemIdentifier.rawValue] = item
                    }
                    if let nextCursor = result.nextCursor {
                        if nextCursor == cursor || !pass.seenCursors.insert(nextCursor).inserted {
                            self.pendingPass = nil
                            return .failed(providerError(BridgeClientError.malformedResponse))
                        }
                        if pass.pageCount >= self.maxPages {
                            self.pendingPass = nil
                            return .failed(providerError(BridgeClientError.malformedResponse))
                        }
                        pass.expectedCursor = nextCursor
                        self.pendingPass = pass
                        return .continueNext(NSFileProviderPage(rawValue: Data(nextCursor.utf8)))
                    } else {
                        // Final page succeeded: atomically publish completed snapshot + new anchor.
                        self.publishedSnapshot = pass.items
                        self.publishedAnchor = Data(UUID().uuidString.utf8)
                        self.stateCache?.publish(
                            self.cacheKey, snapshot: pass.items, anchor: self.publishedAnchor
                        )
                        self.pendingPass = nil
                        return .finished
                    }
                }

                switch outcome {
                case .cancelled:
                    observer.finishEnumeratingWithError(
                        NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
                    )
                case .failed(let error):
                    observer.finishEnumeratingWithError(error)
                case .continueNext(let nextPage):
                    observer.didEnumerate(items)
                    observer.finishEnumerating(upTo: nextPage)
                case .finished:
                    observer.didEnumerate(items)
                    observer.finishEnumerating(upTo: nil)
                }
            } catch {
                self.lock.withLock { self.pendingPass = nil }
                observer.finishEnumeratingWithError(providerError(error))
            }
        }

        let shouldCancel: Bool = lock.withLock {
            if isInvalidated { return true }
            activeTasks[taskId] = task
            return false
        }
        if shouldCancel {
            task.cancel()
        }
    }

    public func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        let value = lock.withLock { publishedAnchor }
        completionHandler(NSFileProviderSyncAnchor(rawValue: value))
    }

    public func enumerateChanges(
        for observer: NSFileProviderChangeObserver,
        from anchor: NSFileProviderSyncAnchor
    ) {
        let (invalidated, knownAnchor) = lock.withLock { (isInvalidated, publishedAnchor) }
        guard !invalidated else {
            observer.finishEnumeratingWithError(
                NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
            )
            return
        }
        guard ProviderEnumerationState.isCurrent(anchor, expected: knownAnchor) else {
            observer.finishEnumeratingWithError(
                NSError(
                    domain: NSFileProviderErrorDomain,
                    code: NSFileProviderError.syncAnchorExpired.rawValue
                )
            )
            return
        }
        guard path != nil || listsTrash else {
            let nextAnchor: Data = lock.withLock {
                let value = Data(UUID().uuidString.utf8)
                publishedAnchor = value
                stateCache?.publish(cacheKey, snapshot: [:], anchor: value)
                return value
            }
            observer.finishEnumeratingChanges(
                upTo: NSFileProviderSyncAnchor(rawValue: nextAnchor),
                moreComing: false
            )
            return
        }

        let taskId = UUID()
        let observerBox = UncheckedSendableBox(value: observer)
        let task = Task { [weak self] in
            let observer = observerBox.value
            guard let self else { return }
            defer {
                self.lock.withLock { _ = self.activeTasks.removeValue(forKey: taskId) }
            }
            do {
                try Task.checkCancellation()
                let previousSnapshot = self.lock.withLock { self.publishedSnapshot }
                let (candidate, batchToRecord, movedItems, confirmedRemoved) =
                    try await self.connectionState.withSession { session in
                        var cursor: String?
                        var seenCursors: Set<String> = []
                        var pageCount = 0
                        var items: [String: FileProviderItem] = [:]
                        var batch: [(path: String, entry: BridgeEntry)] = []

                        repeat {
                            try Task.checkCancellation()
                            pageCount += 1
                            guard pageCount <= self.maxPages else {
                                throw BridgeClientError.malformedResponse
                            }
                            let page = try await self.fetchPage(session, cursor: cursor)
                            batch.append(contentsOf: page.batch)
                            for item in page.items {
                                items[item.itemIdentifier.rawValue] = item
                            }
                            if let nextCursor = page.nextCursor {
                                guard nextCursor != cursor, seenCursors.insert(nextCursor).inserted else {
                                    throw BridgeClientError.malformedResponse
                                }
                                cursor = nextCursor
                            } else {
                                cursor = nil
                            }
                        } while cursor != nil

                        // Reconcile stable-ID items that disappeared from this directory using
                        // only the local identity cache (never trigger a full-drive BFS scan on
                        // deletions): if a file's cached path is now in another directory, confirm
                        // via a single stat and emit an update instead of deleting its global ID.
                        var relocated: [FileProviderItem] = []
                        var deletions: [NSFileProviderItemIdentifier] = []
                        for missingKey in previousSnapshot.keys where items[missingKey] == nil {
                            let missingIdentifier = NSFileProviderItemIdentifier(rawValue: missingKey)
                            guard let fileId = ItemPath.stableFileId(from: missingKey) else {
                                deletions.append(missingIdentifier)
                                continue
                            }
                            // A file that left the Trash was put back: look for it live, at its
                            // cached path or the path it was deleted from.
                            let candidatePath: String?
                            if self.listsTrash {
                                candidatePath = await self.identityStore.cachedPath(forFileId: fileId)
                                    ?? previousSnapshot[missingKey]?.canonicalPath
                            } else if let cachedPath = await self.identityStore.cachedPath(forFileId: fileId),
                                      ItemPath.parentPath(for: cachedPath) != self.path {
                                candidatePath = cachedPath
                            } else {
                                candidatePath = nil
                            }
                            if let cachedPath = candidatePath {
                                do {
                                    let relocatedEntry = try await session.bridge.stat(path: cachedPath)
                                    if !relocatedEntry.isDirectory, relocatedEntry.stableFileId == fileId {
                                        relocated.append(FileProviderItem(
                                            path: cachedPath,
                                            entry: relocatedEntry,
                                            capabilities: session.capabilities
                                        ))
                                        continue
                                    }
                                } catch {
                                    if error is CancellationError { throw error }
                                    if let bridgeError = error as? BridgeClientError,
                                       bridgeError == .unavailable || bridgeError == .rejected {
                                        throw bridgeError
                                    }
                                }
                            }
                            deletions.append(missingIdentifier)
                        }

                        return (items, batch, relocated, deletions)
                    }

                try Task.checkCancellation()
                if self.listsTrash {
                    await self.identityStore.replaceTrashed(batchToRecord)
                } else {
                    await self.identityStore.recordBatch(batchToRecord)
                }

                let published: (old: [String: FileProviderItem], newAnchor: Data)? = self.lock.withLock {
                    guard !self.isInvalidated else { return nil }
                    let previous = self.publishedSnapshot
                    let nextAnchor = Data(UUID().uuidString.utf8)
                    self.publishedSnapshot = candidate
                    self.publishedAnchor = nextAnchor
                    self.stateCache?.publish(self.cacheKey, snapshot: candidate, anchor: nextAnchor)
                    return (previous, nextAnchor)
                }

                guard let published else {
                    observer.finishEnumeratingWithError(
                        NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
                    )
                    return
                }

                var updates = candidate.compactMap { key, value in
                    published.old[key]?.itemVersion == value.itemVersion ? nil : value
                }
                updates.append(contentsOf: movedItems)
                if !updates.isEmpty { observer.didUpdate(updates) }
                if !confirmedRemoved.isEmpty { observer.didDeleteItems(withIdentifiers: confirmedRemoved) }
                if !self.listsTrash,
                   confirmedRemoved.contains(where: { ItemPath.stableFileId(from: $0.rawValue) != nil }) {
                    self.onFilesRemoved()
                }
                observer.finishEnumeratingChanges(
                    upTo: NSFileProviderSyncAnchor(rawValue: published.newAnchor),
                    moreComing: false
                )
            } catch {
                observer.finishEnumeratingWithError(providerError(error))
            }
        }

        let shouldCancel: Bool = lock.withLock {
            if isInvalidated { return true }
            activeTasks[taskId] = task
            return false
        }
        if shouldCancel {
            task.cancel()
        }
    }
}
