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

/// This enumerator's own listing of a folder: only a listing that started at page one here
/// collects items, and only it publishes a snapshot when its last page arrives.
private struct PendingEnumerationPass {
    let listingId: UUID
    var nextStep = 0
    var items: [String: FileProviderItem] = [:]
}

/// Finder's page tokens for paged listings, shared by every enumerator of a domain.
///
/// macOS does not ask for page 2 on the enumerator that served page 1: it recreates enumerators
/// and can start another listing meanwhile. Finder also keeps page tokens of at most 500 bytes
/// (NSFileProviderEnumerating.h), and a bridge cursor can be longer (the API cursor holds a full
/// path). So Finder gets a short random token, bound to one folder, that maps to the cursor; the
/// listing it belongs to keeps the page count and cursor history across enumerators.
public final class PageTokenTable: @unchecked Sendable {
    struct Page {
        let items: [FileProviderItem]
        let next: NSFileProviderPage?
    }

    struct Request {
        let token: String?
        let listingId: UUID
        let step: Int
        let cursor: String?
        /// The answer to an earlier request for this token: served again, never refetched.
        let replay: Page?
    }

    enum Outcome {
        case page(Page)
        case failed(NSError)
    }

    private struct Listing {
        let folder: Data
        var seen: Set<String> = []
        var nextStep = 0
        var tokens: [String] = []
    }

    private struct Entry {
        let listingId: UUID
        let folder: Data
        let step: Int
        let cursor: String
        var replay: Page?
    }

    private let maxTokens: Int
    private let maxListings: Int
    private let lock = NSLock()
    private var listings: [UUID: Listing] = [:]
    private var listingOrder: [UUID] = []
    private var tokens: [String: Entry] = [:]
    private var tokenOrder: [String] = []

    public init(maxTokens: Int = 1_024, maxListings: Int = 128) {
        self.maxTokens = max(1, maxTokens)
        self.maxListings = max(1, maxListings)
    }

    /// The number of tokens held, for tests.
    var tokenCount: Int { lock.withLock { tokens.count } }

    func start(folder: Data) -> Request {
        lock.withLock {
            let id = UUID()
            listings[id] = Listing(folder: folder)
            listingOrder.append(id)
            evict()
            return Request(token: nil, listingId: id, step: 0, cursor: nil, replay: nil)
        }
    }

    /// A later page, or nil when the token is unknown, released, evicted, or from another folder.
    /// Folders compare by their bytes: Swift `String ==` would match `é` with `e` + accent.
    func resume(_ token: String, folder: Data) -> Request? {
        lock.withLock {
            guard let entry = tokens[token], entry.folder == folder, listings[entry.listingId] != nil
            else { return nil }
            return Request(
                token: token, listingId: entry.listingId, step: entry.step,
                cursor: entry.cursor, replay: entry.replay
            )
        }
    }

    func complete(
        _ request: Request,
        items: [FileProviderItem],
        nextCursor: String?,
        maxPages: Int
    ) -> Outcome {
        lock.withLock {
            guard var listing = listings[request.listingId] else { return .failed(Self.pageExpired) }
            // Another request for this token answered first: give the same answer.
            if let token = request.token, let replay = tokens[token]?.replay { return .page(replay) }
            guard listing.nextStep == request.step else { return .failed(Self.pageExpired) }
            let step = request.step + 1
            guard let nextCursor else {
                end(request.listingId)
                return .page(Page(items: items, next: nil))
            }
            guard nextCursor != request.cursor, !listing.seen.contains(nextCursor), step < maxPages else {
                end(request.listingId)
                return .failed(providerError(BridgeClientError.malformedResponse))
            }
            let token = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
            listing.seen.insert(nextCursor)
            listing.nextStep = step
            listing.tokens.append(token)
            listings[request.listingId] = listing
            tokens[token] = Entry(listingId: request.listingId, folder: listing.folder, step: step, cursor: nextCursor)
            tokenOrder.append(token)
            let page = Page(items: items, next: NSFileProviderPage(rawValue: Data(token.utf8)))
            if let answered = request.token { tokens[answered]?.replay = page }
            evict()
            return .page(page)
        }
    }

    private static var pageExpired: NSError {
        NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.pageExpired.rawValue)
    }

    /// A finished or failed listing releases every token it handed out.
    private func end(_ id: UUID) {
        guard let listing = listings.removeValue(forKey: id) else { return }
        for token in listing.tokens { tokens[token] = nil }
    }

    /// Answered tokens go first (they only serve repeats), then whole listings, oldest first, so
    /// a live listing keeps its next page for as long as possible.
    private func evict() {
        while listings.count > maxListings, !listingOrder.isEmpty {
            end(listingOrder.removeFirst())
        }
        if tokens.count > maxTokens {
            tokenOrder.removeAll { tokens[$0] == nil }
            for token in tokenOrder where tokens.count > maxTokens && tokens[token]?.replay != nil {
                tokens[token] = nil
            }
        }
        while tokens.count > maxTokens, !listingOrder.isEmpty {
            end(listingOrder.removeFirst())
        }
        listingOrder.removeAll { listings[$0] == nil }
        tokenOrder.removeAll { tokens[$0] == nil }
    }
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
    private let pageTokens: PageTokenTable
    private static let workingSetKey = "\u{0}working-set"
    private static let trashKey = "\u{0}trash"
    /// This enumerator's entry in the shared state cache.
    private var cacheKey: String { listsTrash ? Self.trashKey : (path ?? Self.workingSetKey) }
    private let rootDisplayName: String
    private let offlineSnapshots: OfflineSnapshotStore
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
        stateCache: EnumerationStateCache? = nil,
        pageTokens: PageTokenTable = PageTokenTable(),
        rootDisplayName: String = "Agent Drive",
        offlineSnapshots: OfflineSnapshotStore = OfflineSnapshotStore()
    ) {
        self.pageTokens = pageTokens
        self.onFilesRemoved = onFilesRemoved
        self.path = path
        self.connectionState = connectionState
        self.identityStore = identityStore
        self.maxPages = max(1, maxPages)
        self.rootDisplayName = rootDisplayName
        self.offlineSnapshots = offlineSnapshots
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
            // The working set holds the offline items, so the system applies their policy.
            let observerBox = UncheckedSendableBox(value: observer)
            runWorkingSetTask { [self] in
                let observer = observerBox.value
                do {
                    let session = try await connectionState.refreshedSession()
                    let pinned = Set(session.capabilities.offlinePaths ?? [])
                    // Paths unpinned since the last snapshot are listed too, with their new policy.
                    let previous = await offlineSnapshots.current.entries.keys
                    var items: [FileProviderItem] = []
                    var entries: [String: OfflineSnapshotEntry] = [:]
                    for path in pinned.union(previous).sorted() {
                        guard let item = try await offlineItem(at: path, session: session) else { continue }
                        items.append(item)
                        if pinned.contains(path) { entries[path] = OfflineSnapshotEntry(item: item) }
                    }
                    // Persisted before reporting: currentSyncAnchor then names this snapshot.
                    await offlineSnapshots.replace(entries)
                    observer.didEnumerate(items)
                    observer.finishEnumerating(upTo: nil)
                } catch {
                    observer.finishEnumeratingWithError(providerError(error))
                }
            }
            return
        }
        let pageExpired = NSError(
            domain: NSFileProviderErrorDomain,
            code: NSFileProviderError.pageExpired.rawValue
        )
        let cancelled = NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
        // A later page is a token from the shared table, whichever enumerator issued it. A token
        // that is malformed, unknown, released or from another folder expires the page with no
        // bridge call, so Finder starts over at page one.
        let folder = Data(cacheKey.utf8)
        let token: String?
        do {
            token = try ProviderEnumerationState.cursor(for: page)
        } catch {
            observer.finishEnumeratingWithError(pageExpired)
            return
        }
        let request: PageTokenTable.Request
        if let token {
            guard let resumed = pageTokens.resume(token, folder: folder) else {
                observer.finishEnumeratingWithError(pageExpired)
                return
            }
            request = resumed
        } else {
            request = pageTokens.start(folder: folder)
        }
        let started: Bool = lock.withLock {
            guard !isInvalidated else { return false }
            if token == nil { pendingPass = PendingEnumerationPass(listingId: request.listingId) }
            return true
        }
        guard started else {
            observer.finishEnumeratingWithError(cancelled)
            return
        }
        if let replay = request.replay {
            deliver(replay, for: request, to: observer)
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
                    try await self.fetchPage(session, cursor: request.cursor)
                }
                try Task.checkCancellation()

                if self.listsTrash {
                    await self.identityStore.recordTrashedBatch(result.batch)
                } else {
                    await self.identityStore.recordBatch(result.batch)
                }
                switch self.pageTokens.complete(
                    request, items: result.items, nextCursor: result.nextCursor, maxPages: self.maxPages
                ) {
                case .failed(let error):
                    observer.finishEnumeratingWithError(error)
                case .page(let page):
                    self.deliver(page, for: request, to: observer)
                }
            } catch {
                // A failed page leaves its listing as it was, so Finder can ask for it again.
                // A later page whose cursor the bridge no longer knows (an expired Trash
                // cursor, a stale API cursor) expires so Finder starts over at page one.
                if request.cursor != nil, Self.isStaleCursor(error) {
                    observer.finishEnumeratingWithError(pageExpired)
                } else {
                    observer.finishEnumeratingWithError(providerError(error))
                }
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

    /// Sends a page to Finder. Only this enumerator's own listing, at the step it expects,
    /// collects the items; its last page publishes the snapshot and a new anchor. A page of a
    /// listing that started elsewhere is only served: it never publishes and never deletes.
    private func deliver(
        _ page: PageTokenTable.Page,
        for request: PageTokenTable.Request,
        to observer: NSFileProviderEnumerationObserver
    ) {
        let delivered: Bool = lock.withLock {
            guard !isInvalidated else { return false }
            guard var pass = pendingPass, pass.listingId == request.listingId,
                  pass.nextStep == request.step
            else { return true }
            for item in page.items {
                pass.items[item.itemIdentifier.rawValue] = item
            }
            guard page.next == nil else {
                pass.nextStep = request.step + 1
                pendingPass = pass
                return true
            }
            // Final page of this enumerator's own listing: publish snapshot + new anchor.
            publishedSnapshot = pass.items
            publishedAnchor = Data(UUID().uuidString.utf8)
            stateCache?.publish(cacheKey, snapshot: pass.items, anchor: publishedAnchor)
            pendingPass = nil
            return true
        }
        guard delivered else {
            observer.finishEnumeratingWithError(NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError))
            return
        }
        observer.didEnumerate(page.items)
        observer.finishEnumerating(upTo: page.next)
    }

    private static func isStaleCursor(_ error: Error) -> Bool {
        switch error as? BridgeClientError {
        case .remote("ESTALE"), .remote("EINVAL"): return true
        case .remoteFailure(let failure): return failure.errno == "ESTALE" || failure.errno == "EINVAL"
        default: return false
        }
    }

    public func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        guard path != nil || listsTrash else {
            let handler = UncheckedSendableBox(value: completionHandler)
            runWorkingSetTask { [self] in
                let revision = await offlineSnapshots.current.revision
                handler.value(NSFileProviderSyncAnchor(rawValue: OfflinePolicy.anchor(revision: revision)))
            }
            return
        }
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
        guard path != nil || listsTrash else {
            enumerateOfflineChanges(for: observer, from: anchor)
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

    // MARK: Working set: offline folders

    /// Diffs the persisted snapshot against the current list and items; the CLI signals the
    /// working set after `agent-drive offline add|remove`. Any error other than a confirmed
    /// "not found" fails the pass without touching the snapshot, so the system retries from the
    /// same anchor.
    private func enumerateOfflineChanges(
        for observer: NSFileProviderChangeObserver,
        from anchor: NSFileProviderSyncAnchor
    ) {
        let observerBox = UncheckedSendableBox(value: observer)
        runWorkingSetTask { [self] in
            let observer = observerBox.value
            let snapshot = await offlineSnapshots.current
            guard OfflinePolicy.revision(fromAnchor: anchor.rawValue) == snapshot.revision else {
                observer.finishEnumeratingWithError(
                    NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.syncAnchorExpired.rawValue)
                )
                return
            }
            do {
                let session = try await connectionState.refreshedSession()
                let pinned = Set(session.capabilities.offlinePaths ?? [])
                var updates: [FileProviderItem] = []
                var deletions: [NSFileProviderItemIdentifier] = []
                var entries: [String: OfflineSnapshotEntry] = [:]
                for path in pinned.union(snapshot.entries.keys).sorted() {
                    let old = snapshot.entries[path]
                    guard let item = try await offlineItem(at: path, session: session) else {
                        // Confirmed gone: retire what the system was told about this path.
                        if let old { deletions.append(NSFileProviderItemIdentifier(old.identifier)) }
                        continue
                    }
                    let fresh = OfflineSnapshotEntry(item: item)
                    if pinned.contains(path) { entries[path] = fresh }
                    guard old != fresh else { continue }
                    // Deleted and replaced under the same name: the old item is gone.
                    if let old, old.identifier != fresh.identifier {
                        deletions.append(NSFileProviderItemIdentifier(old.identifier))
                    }
                    updates.append(item)
                }
                var revision = snapshot.revision
                if entries != snapshot.entries || !updates.isEmpty || !deletions.isEmpty {
                    revision = await offlineSnapshots.replace(entries).revision
                }
                if !updates.isEmpty { observer.didUpdate(updates) }
                if !deletions.isEmpty { observer.didDeleteItems(withIdentifiers: deletions) }
                observer.finishEnumeratingChanges(
                    upTo: NSFileProviderSyncAnchor(rawValue: OfflinePolicy.anchor(revision: revision)),
                    moreComing: false
                )
            } catch {
                observer.finishEnumeratingWithError(providerError(error))
            }
        }
    }

    /// The current item at `path`, or nil only when the bridge confirms it does not exist.
    private func offlineItem(at path: String, session: ActiveProviderSession) async throws -> FileProviderItem? {
        try Task.checkCancellation()
        guard ItemPath.isCanonical(path) else { return nil }
        if path == "/" {
            return FileProviderItem.root(displayName: rootDisplayName, capabilities: session.capabilities)
        }
        do {
            let entry = try await session.bridge.stat(path: path)
            await identityStore.record(path: path, entry: entry)
            return FileProviderItem(path: path, entry: entry, capabilities: session.capabilities)
        } catch {
            if Self.isConfirmedNotFound(error) { return nil }
            throw error
        }
    }

    static func isConfirmedNotFound(_ error: Error) -> Bool {
        switch error as? BridgeClientError {
        case .remote(let errno): return errno == "ENOENT" || errno == "ENOTDIR"
        case .remoteFailure(let failure): return failure.errno == "ENOENT" || failure.errno == "ENOTDIR"
        default: return false
        }
    }

    private func runWorkingSetTask(_ body: @escaping @Sendable () async -> Void) {
        let taskId = UUID()
        let task = Task { [weak self] in
            defer { self?.lock.withLock { _ = self?.activeTasks.removeValue(forKey: taskId) } }
            await body()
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
