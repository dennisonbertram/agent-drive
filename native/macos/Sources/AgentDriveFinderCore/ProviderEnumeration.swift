import CryptoKit
import FileProvider
import Foundation

public enum ProviderEnumerationState {
    /// The first anchor of builds before 0.4.1; it now always expires.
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
}

private struct UncheckedSendableBox<Value>: @unchecked Sendable {
    let value: Value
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

/// An order-independent digest of a folder listing: the item count and the wrapping sum of a
/// SHA-256 of what Finder shows for each item. Equal listings give equal digests, it is built
/// page by page in O(1) memory, and it is all a folder's state needs to keep.
///
/// The modification time is left out on purpose: the bridge stamps a file still being written
/// with the current time on every listing, which would make every listing differ and bring the
/// expiry loop back. A committed change always comes with a new content version or size.
struct ListingDigest: Equatable, Sendable {
    private(set) var count: UInt64 = 0
    private var lanes: (UInt64, UInt64, UInt64, UInt64) = (0, 0, 0, 0)

    mutating func add(_ items: [FileProviderItem]) {
        for item in items {
            var hasher = SHA256()
            for field in [
                Data(item.itemIdentifier.rawValue.utf8),
                Data(item.filename.utf8),
                Data("\(item.documentSize?.int64Value ?? -1)".utf8),
                item.itemVersion.contentVersion,
                Data("\(item.contentPolicy.rawValue):\(item.capabilities.rawValue):\(item.isInTrash)".utf8),
            ] {
                hasher.update(data: Data("\(field.count):".utf8))
                hasher.update(data: field)
            }
            let bytes = Array(hasher.finalize())
            func lane(_ index: Int) -> UInt64 {
                bytes[(index * 8)..<(index * 8 + 8)].reduce(0) { $0 << 8 | UInt64($1) }
            }
            count &+= 1
            lanes = (lanes.0 &+ lane(0), lanes.1 &+ lane(1), lanes.2 &+ lane(2), lanes.3 &+ lane(3))
        }
    }

    static func == (lhs: ListingDigest, rhs: ListingDigest) -> Bool {
        lhs.count == rhs.count && lhs.lanes == rhs.lanes
    }
}

/// Change tracking for folders and the Trash, shared by every enumerator of a domain.
///
/// The protocol is "expire on change": a change scan never reports an update or a deletion.
/// Per folder the extension keeps only a generation and the digest of the last complete listing
/// (one that started at page 1 and reached the last page, on any enumerators). A scan from the
/// current generation fetches a fresh listing: if it equals the digest, there is nothing to report
/// and the anchor stays; if it differs, the generation moves on and the scan answers
/// `syncAnchorExpired`, so Finder lists the folder again and reconciles additions and deletions
/// itself. Finder reads the anchor before that listing, so its next scan finds no change.
///
/// The extension therefore never tells Finder an item is gone; only Finder's own full re-list
/// removes items. An anchor from another process, another folder entry, an evicted entry or an
/// older generation expires, with no bridge call.
public final class EnumerationStateCache: @unchecked Sendable {
    enum ScanResult: Equatable {
        /// The folder matches the last complete listing: finish with the same anchor.
        case unchanged
        /// The folder changed, or the anchor no longer holds: expire the anchor.
        case expired
    }

    private struct Folder {
        let id: UInt64
        var generation: UInt64 = 0
        /// The digest of the last complete listing; nil until one completes.
        var listed: ListingDigest?
    }

    private struct PendingListing {
        let key: Data
        var nextStep = 0
        var digest = ListingDigest()
    }

    static let trashKey = Data("\u{0}trash".utf8)
    private static let anchorPrefix = "ad3"
    /// Unique to this cache, so no anchor from an earlier process (or cache) is ever accepted.
    private let instance = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    private let maxFolders: Int
    private let maxPendingListings: Int
    private let lock = NSLock()
    /// Keyed by the folder's exact bytes: Swift `String ==` would match `é` with `e` + accent.
    private var folders: [Data: Folder] = [:]
    /// Least recently used first.
    private var order: [Data] = []
    private var nextId: UInt64 = 0
    /// Listings in progress, by the page table's listing id; oldest first.
    private var pending: [UUID: PendingListing] = [:]
    private var pendingOrder: [UUID] = []

    public init(maxFolders: Int = 16_384, maxPendingListings: Int = 128) {
        self.maxFolders = max(1, maxFolders)
        self.maxPendingListings = max(1, maxPendingListings)
    }

    /// The state key of a folder path: its exact bytes.
    static func key(folder path: String) -> Data { Data(path.utf8) }

    /// The anchor for the folder's current generation (an entry is created if missing).
    /// Reading it never changes anything.
    func currentAnchor(for key: Data) -> Data {
        lock.withLock { anchor(touch(key)) }
    }

    /// The generation an anchor names, when it is this process's anchor for the folder's
    /// current entry and current generation; nil means it expires.
    func currentGeneration(for key: Data, anchor: Data) -> UInt64? {
        lock.withLock {
            guard let folder = folders[key], let parsed = Self.parse(anchor),
                  parsed.instance == instance, parsed.id == folder.id,
                  parsed.generation == folder.generation
            else { return nil }
            _ = touch(key)
            return folder.generation
        }
    }

    /// Records a listing page sent to Finder. A listing that started at page 1 and reaches its
    /// last page replaces the folder's digest; if that digest differs from a previous one, the
    /// generation moves on (an anchor read before the listing expires once). A repeated page
    /// changes nothing. A page of a listing this cache lost track of (evicted) clears the
    /// digest, so the next scan expires once instead of trusting a digest Finder may not match.
    func recordPage(_ items: [FileProviderItem], listing: UUID, step: Int, isLast: Bool, in key: Data) {
        lock.withLock {
            if step == 0, pending[listing] == nil {
                pending[listing] = PendingListing(key: key)
                pendingOrder.append(listing)
                while pending.count > maxPendingListings, !pendingOrder.isEmpty {
                    pending[pendingOrder.removeFirst()] = nil
                }
            }
            guard var pass = pending[listing], pass.key == key, pass.nextStep == step else {
                if pending[listing].map({ step > $0.nextStep }) ?? true, var folder = folders[key] {
                    folder.listed = nil
                    folders[key] = folder
                }
                return
            }
            pass.digest.add(items)
            pass.nextStep = step + 1
            guard isLast else {
                pending[listing] = pass
                return
            }
            pending[listing] = nil
            pendingOrder.removeAll { $0 == listing }
            var folder = touch(key)
            if let listed = folder.listed, listed != pass.digest { folder.generation &+= 1 }
            folder.listed = pass.digest
            folders[key] = folder
        }
    }

    /// The outcome of a scan from `generation` whose fresh listing has `digest`. Compare and
    /// update happen in one step: a changed folder gets the new digest and the next generation.
    func finishScan(_ digest: ListingDigest, generation: UInt64, for key: Data, anchor: Data) -> ScanResult {
        lock.withLock {
            guard var folder = folders[key], let parsed = Self.parse(anchor), parsed.id == folder.id,
                  folder.generation == generation
            else { return .expired }
            if folder.listed == digest { return .unchanged }
            folder.listed = digest
            folder.generation &+= 1
            folders[key] = folder
            return .expired
        }
    }

    /// The current generation of a folder entry, for tests.
    func generation(for key: Data) -> UInt64? {
        lock.withLock { folders[key]?.generation }
    }

    private func anchor(_ folder: Folder) -> Data {
        Data("\(Self.anchorPrefix).\(instance).\(folder.id).\(folder.generation)".utf8)
    }

    private static func parse(_ anchor: Data) -> (instance: Substring, id: UInt64, generation: UInt64)? {
        guard anchor.count <= 128, let text = String(data: anchor, encoding: .utf8) else { return nil }
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4, parts[0] == anchorPrefix,
              let id = UInt64(parts[2]), let generation = UInt64(parts[3])
        else { return nil }
        return (parts[1], id, generation)
    }

    /// The folder's entry, created if missing, marked most recently used. Evicting the least
    /// recently used entry expires its anchors once; Finder then lists that folder again.
    private func touch(_ key: Data) -> Folder {
        if let folder = folders[key] {
            if order.last != key {
                order.removeAll { $0 == key }
                order.append(key)
            }
            return folder
        }
        nextId &+= 1
        let folder = Folder(id: nextId)
        folders[key] = folder
        order.append(key)
        while folders.count > maxFolders, !order.isEmpty {
            folders[order.removeFirst()] = nil
        }
        return folder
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
    private let stateCache: EnumerationStateCache
    private let pageTokens: PageTokenTable
    private static let workingSetKey = Data("\u{0}working-set".utf8)
    /// This enumerator's entry in the shared state cache and page table: the folder's exact bytes.
    private var cacheKey: Data {
        listsTrash ? EnumerationStateCache.trashKey : path.map(EnumerationStateCache.key(folder:)) ?? Self.workingSetKey
    }
    private let rootDisplayName: String
    private let offlineSnapshots: OfflineSnapshotStore
    private let lock = NSLock()
    private var activeTasks: [UUID: Task<Void, Never>] = [:]
    private var isInvalidated = false

    public init(
        path: String?,
        connectionState: ProviderConnectionState,
        identityStore: ItemIdentityStore,
        maxPages: Int = ProviderEnumerationState.defaultMaxPages,
        listsTrash: Bool = false,
        onFilesRemoved: @escaping @Sendable () -> Void = {},
        stateCache: EnumerationStateCache = EnumerationStateCache(),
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

    /// The folder's current anchor, as `currentSyncAnchor` returns it.
    public var currentPublishedAnchorData: Data {
        stateCache.currentAnchor(for: cacheKey)
    }

    public func invalidate() {
        let tasksToCancel: [Task<Void, Never>] = lock.withLock {
            isInvalidated = true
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
                    // Stored after the items are sent and before the listing finishes: if the
                    // extension stops in between, the old list stays and the next scan expires,
                    // so an unpinned item's new policy is never lost. The revision (the anchor)
                    // stays, so the anchor read before listing holds for the scan that follows.
                    observer.didEnumerate(items)
                    await offlineSnapshots.setEntries(entries)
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
        let folder = cacheKey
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
        guard !lock.withLock({ isInvalidated }) else {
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

    /// Sends a page to Finder, after recording it: a listing that started at page 1 and reaches
    /// its last page (on any enumerators) becomes the folder's listing digest.
    private func deliver(
        _ page: PageTokenTable.Page,
        for request: PageTokenTable.Request,
        to observer: NSFileProviderEnumerationObserver
    ) {
        guard !lock.withLock({ isInvalidated }) else {
            observer.finishEnumeratingWithError(NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError))
            return
        }
        stateCache.recordPage(
            page.items, listing: request.listingId, step: request.step, isLast: page.next == nil, in: cacheKey
        )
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
        completionHandler(NSFileProviderSyncAnchor(rawValue: stateCache.currentAnchor(for: cacheKey)))
    }

    /// Folders and the Trash: "expire on change" (see `EnumerationStateCache`). A scan never
    /// reports an update or a deletion: an unchanged folder finishes with the same anchor, a
    /// changed one expires the anchor so Finder lists it again and reconciles it itself. A failed
    /// listing fails the scan with a retryable error and changes nothing.
    public func enumerateChanges(
        for observer: NSFileProviderChangeObserver,
        from anchor: NSFileProviderSyncAnchor
    ) {
        guard !lock.withLock({ isInvalidated }) else {
            observer.finishEnumeratingWithError(
                NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
            )
            return
        }
        guard path != nil || listsTrash else {
            enumerateOfflineChanges(for: observer, from: anchor)
            return
        }
        let expired = NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.syncAnchorExpired.rawValue)
        let key = cacheKey
        // Not this process's anchor for the folder's current generation: expire, no bridge call.
        guard let generation = stateCache.currentGeneration(for: key, anchor: anchor.rawValue) else {
            observer.finishEnumeratingWithError(expired)
            return
        }

        let taskId = UUID()
        let observerBox = UncheckedSendableBox(value: observer)
        let task = Task { [weak self] () async -> Void in
            let observer = observerBox.value
            guard let self else { return }
            defer {
                self.lock.withLock { _ = self.activeTasks.removeValue(forKey: taskId) }
            }
            do {
                try Task.checkCancellation()
                let (digest, trashBatch) = try await self.connectionState.withSession { session in
                    var cursor: String?
                    var seenCursors: Set<String> = []
                    var pageCount = 0
                    var digest = ListingDigest()
                    // Only the Trash needs its whole listing at once; folders record page by page.
                    var trashBatch: [(path: String, entry: BridgeEntry)] = []
                    repeat {
                        try Task.checkCancellation()
                        pageCount += 1
                        guard pageCount <= self.maxPages else { throw BridgeClientError.malformedResponse }
                        let page = try await self.fetchPage(session, cursor: cursor)
                        if self.listsTrash {
                            trashBatch.append(contentsOf: page.batch)
                        } else {
                            await self.identityStore.recordBatch(page.batch)
                        }
                        digest.add(page.items)
                        if let nextCursor = page.nextCursor {
                            guard nextCursor != cursor, seenCursors.insert(nextCursor).inserted else {
                                throw BridgeClientError.malformedResponse
                            }
                            cursor = nextCursor
                        } else {
                            cursor = nil
                        }
                    } while cursor != nil
                    return (digest, trashBatch)
                }
                try Task.checkCancellation()
                if self.listsTrash { await self.identityStore.replaceTrashed(trashBatch) }
                // An invalidated enumerator changes nothing.
                guard !self.lock.withLock({ self.isInvalidated }) else { throw CancellationError() }
                switch self.stateCache.finishScan(digest, generation: generation, for: key, anchor: anchor.rawValue) {
                case .unchanged:
                    observer.finishEnumeratingChanges(upTo: anchor, moreComing: false)
                case .expired:
                    // A file that left a folder may be in the Trash now.
                    if !self.listsTrash { self.onFilesRemoved() }
                    observer.finishEnumeratingWithError(expired)
                }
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

    /// "Expire on change", like folders: compares the pinned items with what the last listing
    /// sent. Equal: finish with the same anchor. Different: move to the next revision and expire,
    /// so the system lists the working set again (pinned items, plus items just unpinned with
    /// their new policy). A scan never reports an update or a deletion. The CLI signals the
    /// working set after `agent-drive offline add|remove`. Any error other than a confirmed
    /// "not found" fails the pass and changes nothing.
    private func enumerateOfflineChanges(
        for observer: NSFileProviderChangeObserver,
        from anchor: NSFileProviderSyncAnchor
    ) {
        let observerBox = UncheckedSendableBox(value: observer)
        runWorkingSetTask { [self] in
            let observer = observerBox.value
            let expired = NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.syncAnchorExpired.rawValue)
            let snapshot = await offlineSnapshots.current
            guard OfflinePolicy.revision(fromAnchor: anchor.rawValue) == snapshot.revision else {
                observer.finishEnumeratingWithError(expired)
                return
            }
            do {
                let session = try await connectionState.refreshedSession()
                let pinned = Set(session.capabilities.offlinePaths ?? [])
                var entries: [String: OfflineSnapshotEntry] = [:]
                for path in pinned.sorted() {
                    guard let item = try await offlineItem(at: path, session: session) else { continue }
                    entries[path] = OfflineSnapshotEntry(item: item)
                }
                if entries == snapshot.entries {
                    observer.finishEnumeratingChanges(upTo: anchor, moreComing: false)
                } else {
                    // The new list goes with the new revision: the system's rescan after the
                    // expiry asks for each item (and its policy) itself, and may not list the
                    // working set again, so the next scan must already find no change.
                    await offlineSnapshots.advance(from: snapshot.revision, entries: entries)
                    observer.finishEnumeratingWithError(expired)
                }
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
