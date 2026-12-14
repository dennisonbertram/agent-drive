import Darwin
import FileProvider
import Foundation

public enum ProviderErrorContext: Sendable {
    case general
    case fetch
    case mutation
}

public func providerError(_ error: Error, context: ProviderErrorContext = .general) -> NSError {
    if error is CancellationError {
        return NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
    }
    if let rejected = error as? TrashedItemDeletionRejected {
        return NSError.fileProviderErrorForRejectedDeletion(of: rejected.item) as NSError
    }
    if let error = error as? BridgeClientError {
        switch error {
        case .remote("ENOENT"):
            return NSError(
                domain: NSFileProviderErrorDomain,
                code: NSFileProviderError.noSuchItem.rawValue
            )
        case .remote("EEXIST"):
            return NSError(
                domain: NSFileProviderErrorDomain,
                code: NSFileProviderError.filenameCollision.rawValue
            )
        case .remote("ENOTEMPTY"):
            return NSError(
                domain: NSFileProviderErrorDomain,
                code: NSFileProviderError.directoryNotEmpty.rawValue
            )
        case .remote("ENOSPC"), .remote("EDQUOT"):
            return NSError(domain: NSCocoaErrorDomain, code: NSFileWriteOutOfSpaceError)
        case .remote("EFBIG"):
            return NSError(domain: NSPOSIXErrorDomain, code: Int(EFBIG))
        case .remote("ESTALE"):
            if context == .fetch {
                return NSError(
                    domain: NSFileProviderErrorDomain,
                    code: NSFileProviderError.versionNoLongerAvailable.rawValue
                )
            }
            return NSError(
                domain: NSFileProviderErrorDomain,
                code: NSFileProviderError.cannotSynchronize.rawValue
            )
        case .notPermitted:
            // File Provider retries create/modify errors outside a short list; cannotSynchronize
            // is on that list and is not presented as a sign-in prompt like notAuthenticated.
            return NSError(
                domain: NSFileProviderErrorDomain,
                code: NSFileProviderError.cannotSynchronize.rawValue,
                userInfo: [NSLocalizedDescriptionKey: MultiDrive.notPermittedMessage]
            )
        case .rejected:
            return NSError(
                domain: NSFileProviderErrorDomain,
                code: NSFileProviderError.notAuthenticated.rawValue
            )
        case .unavailable, .remote("EHOSTUNREACH"), .remote("ETIMEDOUT"):
            return NSError(
                domain: NSFileProviderErrorDomain,
                code: NSFileProviderError.serverUnreachable.rawValue
            )
        case .remote("EROFS"):
            return NSError(
                domain: NSCocoaErrorDomain,
                code: NSFileWriteVolumeReadOnlyError,
                userInfo: [NSLocalizedDescriptionKey: MultiDrive.rootIsReadOnlyMessage]
            )
        case .remote("EXDEV"):
            return NSError(
                domain: NSCocoaErrorDomain,
                code: NSFileWriteUnknownError,
                userInfo: [NSLocalizedDescriptionKey: MultiDrive.crossDriveMoveMessage]
            )
        case .remote("EACCES"):
            return NSError(domain: NSCocoaErrorDomain, code: NSFileReadNoPermissionError)
        case .remote("ECANCELED"):
            return NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
        case .remoteFailure(let failure):
            var userInfo: [String: Any] = [:]
            if let recoveryPath = failure.recoveryPath {
                if failure.mutationOutcome == "unknown" {
                    userInfo[NSLocalizedDescriptionKey] =
                        "Agent Drive has not confirmed whether the save finished. The staged copy remains available at \(recoveryPath). Check this copy before retrying the save."
                    userInfo[NSLocalizedRecoverySuggestionErrorKey] =
                        "Inspect the preserved copy at \(recoveryPath) before retrying."
                } else if failure.errno == "ESTALE" {
                    userInfo[NSLocalizedDescriptionKey] =
                        "The change conflicted with a remote update. Your staged copy is preserved at \(recoveryPath)."
                    userInfo[NSLocalizedRecoverySuggestionErrorKey] =
                        "Refresh the remote file and merge or copy your changes from \(recoveryPath)."
                } else if failure.errno == "ECANCELED" {
                    userInfo[NSLocalizedDescriptionKey] =
                        "The operation was cancelled. Your staged copy is preserved at \(recoveryPath)."
                    userInfo[NSLocalizedRecoverySuggestionErrorKey] =
                        "Your unsubmitted changes remain available at \(recoveryPath)."
                } else {
                    userInfo[NSLocalizedDescriptionKey] =
                        "The save could not be completed. Your staged copy is preserved at \(recoveryPath)."
                    userInfo[NSLocalizedRecoverySuggestionErrorKey] =
                        "Inspect the preserved copy at \(recoveryPath)."
                }
                userInfo[NSFilePathErrorKey] = recoveryPath
                userInfo["AgentDriveRecoveryPath"] = recoveryPath
            }
            if let mutationOutcome = failure.mutationOutcome {
                userInfo["AgentDriveMutationOutcome"] = mutationOutcome
            }
            if let operationId = failure.operationId {
                userInfo["AgentDriveFlushOperationId"] = operationId
            }
            if let currentVersionId = failure.currentVersionId {
                userInfo["AgentDriveCurrentVersionId"] = currentVersionId
            }
            switch failure.errno {
            case "ECANCELED":
                return NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError, userInfo: userInfo)
            case "ENOENT":
                return NSError(
                    domain: NSFileProviderErrorDomain,
                    code: NSFileProviderError.noSuchItem.rawValue,
                    userInfo: userInfo
                )
            case "EEXIST":
                return NSError(
                    domain: NSFileProviderErrorDomain,
                    code: NSFileProviderError.filenameCollision.rawValue,
                    userInfo: userInfo
                )
            case "ENOTEMPTY":
                return NSError(
                    domain: NSFileProviderErrorDomain,
                    code: NSFileProviderError.directoryNotEmpty.rawValue,
                    userInfo: userInfo
                )
            case "ENOSPC", "EDQUOT":
                return NSError(domain: NSCocoaErrorDomain, code: NSFileWriteOutOfSpaceError, userInfo: userInfo)
            case "EFBIG":
                return NSError(domain: NSPOSIXErrorDomain, code: Int(EFBIG), userInfo: userInfo)
            case "ESTALE":
                if context == .fetch {
                    return NSError(
                        domain: NSFileProviderErrorDomain,
                        code: NSFileProviderError.versionNoLongerAvailable.rawValue,
                        userInfo: userInfo
                    )
                }
                // Fail-on-conflict: Agent Drive does not advertise merge/conflict-resolution
                // capabilities, so mutation conflicts return cannotSynchronize (-2005) with
                // a discoverable recoveryPath in userInfo.
                return NSError(
                    domain: NSFileProviderErrorDomain,
                    code: NSFileProviderError.cannotSynchronize.rawValue,
                    userInfo: userInfo
                )
            case "EACCES", "EPERM":
                return NSError(domain: NSCocoaErrorDomain, code: NSFileWriteNoPermissionError, userInfo: userInfo)
            default:
                return NSError(domain: NSCocoaErrorDomain, code: NSFileWriteUnknownError, userInfo: userInfo)
            }
        default:
            return NSError(domain: NSCocoaErrorDomain, code: NSFileReadUnknownError)
        }
    }
    return NSError(domain: NSCocoaErrorDomain, code: NSFileReadUnknownError)
}
