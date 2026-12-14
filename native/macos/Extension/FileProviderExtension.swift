import FileProvider
import Foundation
import UniformTypeIdentifiers

final class FileProviderExtension: NSObject, NSFileProviderReplicatedExtension, NSFileProviderPartialContentFetching {
    private let domain: NSFileProviderDomain
    private let core: ProviderCore?

    required init(domain: NSFileProviderDomain) {
        self.domain = domain
        let prefix = "agent-drive-"
        // The one `Agent Drive` domain with a folder per drive, or an older per-drive domain.
        let multiDrive = domain.identifier.rawValue == MultiDrive.domainIdentifier
        if multiDrive || domain.identifier.rawValue.hasPrefix(prefix),
           let group = Bundle.main.object(forInfoDictionaryKey: "AgentDriveAppGroup") as? String,
           !group.contains("$("),
           let container = FileManager.default.containerURL(
               forSecurityApplicationGroupIdentifier: group
           ) {
            let driveId = multiDrive
                ? MultiDrive.connectionKey
                : String(domain.identifier.rawValue.dropFirst(prefix.count))
            let stateDirectory = container.appendingPathComponent("AgentDriveFinder", isDirectory: true)
            let connectionState = ProviderConnectionState(
                loadDescriptor: {
                    let store = try ConnectionStore(directory: stateDirectory)
                    return try store.load(driveId: driveId)
                },
                capabilityLifetime: multiDrive ? 60 : nil,
                // A per-drive domain may hold items from Agent Drive.app 0.3.1: keep its ids.
                pathIdentity: !multiDrive
            )
            let signalReenumeration: @Sendable () -> Void = {
                guard let manager = NSFileProviderManager(for: domain) else { return }
                manager.signalEnumerator(for: .workingSet) { _ in }
                manager.signalEnumerator(for: .rootContainer) { _ in }
            }
            let signalConflictRefresh: @Sendable (NSFileProviderItemIdentifier) -> Void = { parentIdentifier in
                guard let manager = NSFileProviderManager(for: domain) else { return }
                manager.signalEnumerator(for: parentIdentifier) { _ in }
                manager.signalEnumerator(for: .workingSet) { _ in }
            }
            let indexURL = stateDirectory.appendingPathComponent("item-index-\(driveId.lowercased()).json")
            let identityStore = ItemIdentityStore(
                storageURL: indexURL,
                pathIdentity: !multiDrive,
                onLegacyIdentifierEncountered: signalReenumeration
            )
            self.core = ProviderCore(
                connectionState: connectionState,
                identityStore: identityStore,
                domainDisplayName: domain.displayName,
                temporaryDirectoryProvider: {
                    guard let manager = NSFileProviderManager(for: domain) else {
                        throw BridgeClientError.unavailable
                    }
                    return try manager.temporaryDirectoryURL()
                },
                onLegacyIdentifierEncountered: signalReenumeration,
                onConflictRefresh: signalConflictRefresh,
                offlineSnapshots: OfflineSnapshotStore(
                    storageURL: stateDirectory.appendingPathComponent("offline-snapshot-\(driveId.lowercased()).json")
                )
            )
        } else {
            self.core = nil
        }
        super.init()
    }

    func invalidate() {
        guard let core else { return }
        Task {
            await core.invalidate()
        }
    }

    func item(
        for identifier: NSFileProviderItemIdentifier,
        request: NSFileProviderRequest,
        completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void
    ) -> Progress {
        let progress = Progress(totalUnitCount: 1)
        guard let core else {
            completionHandler(nil, providerError(BridgeClientError.unavailable))
            return progress
        }
        let task = runTracked(core: core) {
            do {
                let resolved = try await core.item(for: identifier)
                completionHandler(resolved, nil)
            } catch {
                completionHandler(nil, providerError(error))
            }
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    func enumerator(
        for identifier: NSFileProviderItemIdentifier,
        request: NSFileProviderRequest
    ) throws -> NSFileProviderEnumerator {
        guard let core else { throw providerError(BridgeClientError.unavailable) }
        do {
            return try core.enumerator(for: identifier)
        } catch {
            throw providerError(error)
        }
    }

    func fetchContents(
        for identifier: NSFileProviderItemIdentifier,
        version requestedVersion: NSFileProviderItemVersion?,
        request: NSFileProviderRequest,
        completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void
    ) -> Progress {
        let progress = Progress(totalUnitCount: 0)
        guard let core else {
            completionHandler(nil, nil, providerError(BridgeClientError.unavailable, context: .fetch))
            return progress
        }
        let task = runTracked(core: core) {
            do {
                let (url, item) = try await core.fetchContents(
                    for: identifier,
                    version: requestedVersion,
                    progress: progress
                )
                completionHandler(url, item, nil)
            } catch {
                completionHandler(nil, nil, providerError(error, context: .fetch))
            }
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    func fetchPartialContents(
        for identifier: NSFileProviderItemIdentifier,
        version requestedVersion: NSFileProviderItemVersion,
        request: NSFileProviderRequest,
        minimalRange requestedRange: NSRange,
        aligningTo alignment: Int,
        options: NSFileProviderFetchContentsOptions,
        completionHandler: @escaping (URL?, NSFileProviderItem?, NSRange, NSFileProviderMaterializationFlags, Error?) -> Void
    ) -> Progress {
        let progress = Progress(totalUnitCount: Int64(max(requestedRange.length, 0)))
        guard let core else {
            completionHandler(
                nil, nil, requestedRange, [],
                providerError(BridgeClientError.unavailable, context: .fetch)
            )
            return progress
        }
        let task = runTracked(core: core) {
            do {
                let (url, item, fetchedRange) = try await core.fetchPartialContents(
                    for: identifier,
                    version: requestedVersion,
                    minimalRange: requestedRange,
                    aligningTo: alignment,
                    progress: progress
                )
                completionHandler(url, item, fetchedRange, [], nil)
            } catch {
                completionHandler(nil, nil, requestedRange, [], providerError(error, context: .fetch))
            }
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    func createItem(
        basedOn itemTemplate: NSFileProviderItem,
        fields: NSFileProviderItemFields,
        contents url: URL?,
        options: NSFileProviderCreateItemOptions,
        request: NSFileProviderRequest,
        completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
    ) -> Progress {
        let progress = Progress(totalUnitCount: 0)
        guard let core else {
            completionHandler(nil, [], false, providerError(BridgeClientError.unavailable, context: .mutation))
            return progress
        }
        let isDirectory = itemTemplate.contentType?.conforms(to: .folder) == true
        let parentIdentifier = itemTemplate.parentItemIdentifier
        let filename = itemTemplate.filename
        let task = runTracked(core: core) {
            do {
                let (item, pendingFields) = try await core.createItem(
                    parentIdentifier: parentIdentifier,
                    filename: filename,
                    isDirectory: isDirectory,
                    contents: url,
                    fields: fields,
                    progress: progress
                )
                completionHandler(item, pendingFields, false, nil)
            } catch {
                completionHandler(nil, [], false, providerError(error, context: .mutation))
            }
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    func modifyItem(
        _ item: NSFileProviderItem,
        baseVersion version: NSFileProviderItemVersion,
        changedFields: NSFileProviderItemFields,
        contents newContents: URL?,
        options: NSFileProviderModifyItemOptions,
        request: NSFileProviderRequest,
        completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
    ) -> Progress {
        let progress = Progress(totalUnitCount: 1)
        guard let core else {
            completionHandler(nil, [], false, providerError(BridgeClientError.unavailable, context: .mutation))
            return progress
        }
        let itemIdentifier = item.itemIdentifier
        let parentIdentifier = item.parentItemIdentifier
        let filename = item.filename
        let task = runTracked(core: core) {
            do {
                let (updated, pendingFields) = try await core.modifyItem(
                    identifier: itemIdentifier,
                    parentIdentifier: parentIdentifier,
                    filename: filename,
                    baseVersion: version,
                    changedFields: changedFields,
                    contents: newContents,
                    progress: progress
                )
                completionHandler(updated, pendingFields, false, nil)
            } catch {
                completionHandler(nil, [], false, providerError(error, context: .mutation))
            }
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    func deleteItem(
        identifier: NSFileProviderItemIdentifier,
        baseVersion version: NSFileProviderItemVersion,
        options: NSFileProviderDeleteItemOptions,
        request: NSFileProviderRequest,
        completionHandler: @escaping (Error?) -> Void
    ) -> Progress {
        let progress = Progress(totalUnitCount: 1)
        guard let core else {
            completionHandler(providerError(BridgeClientError.unavailable, context: .mutation))
            return progress
        }
        let recursive = options.contains(.recursive)
        let task = runTracked(core: core) {
            do {
                try await core.deleteItem(
                    identifier: identifier,
                    baseVersion: version,
                    recursive: recursive
                )
                completionHandler(nil)
            } catch {
                completionHandler(providerError(error, context: .mutation))
            }
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    private func runTracked(
        core: ProviderCore,
        operation: @escaping @Sendable () async -> Void
    ) -> Task<Void, Never> {
        let task = Task {
            await operation()
        }
        Task {
            let taskId = await core.connectionState.registerTask(task)
            _ = await task.value
            await core.connectionState.unregisterTask(taskId)
        }
        return task
    }
}
