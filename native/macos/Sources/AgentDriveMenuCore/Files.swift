import Darwin
import Foundation

/// A dropped item as it was when dropped. Uploads re-check it right before starting, so a file
/// swapped for a link or changed in between is not uploaded.
public struct FileIdentity: Equatable, Sendable {
    public let device: Int32
    public let inode: UInt64
    public let size: Int64
    public let modifiedSeconds: Int
    public let modifiedNanoseconds: Int
    public let isDirectory: Bool

    public struct Rejection: Error, Equatable {
        public let sentence: String
    }

    /// Accepts only regular files and folders, never following a link.
    public static func capture(_ path: String) -> Result<FileIdentity, Rejection> {
        let name = CLIMessage.display((path as NSString).lastPathComponent, limit: 60)
        var info = stat()
        guard lstat(path, &info) == 0 else { return .failure(Rejection(sentence: "\(name) no longer exists.")) }
        switch info.st_mode & S_IFMT {
        case S_IFREG, S_IFDIR: break
        case S_IFLNK: return .failure(Rejection(sentence: "\(name) is a link; drop the original instead."))
        default: return .failure(Rejection(sentence: "\(name) is not a file or folder."))
        }
        return .success(FileIdentity(
            device: info.st_dev, inode: info.st_ino, size: info.st_size,
            modifiedSeconds: info.st_mtimespec.tv_sec, modifiedNanoseconds: info.st_mtimespec.tv_nsec,
            isDirectory: info.st_mode & S_IFMT == S_IFDIR
        ))
    }

    /// Nil when the item is unchanged; otherwise the sentence to show.
    public func changeSentence(at path: String) -> String? {
        switch FileIdentity.capture(path) {
        case let .failure(rejection): return rejection.sentence
        case let .success(now) where now != self:
            return "\(CLIMessage.display((path as NSString).lastPathComponent, limit: 60)) changed after it was dropped; drop it again."
        case .success: return nil
        }
    }
}

/// Checks paths from CLI output before the app shows them in Finder.
public enum FinderLocation {
    /// The mounted folder: an existing directory, not a package, inside the user's home folder
    /// (Finder's File Provider locations are under `~/Library/CloudStorage`).
    public static func driveFolder(mountpoint: String, home: String) -> URL? {
        guard safeAbsolutePath(mountpoint) != nil,
              let real = FileTrust.realPath(mountpoint), let realHome = FileTrust.realPath(home),
              real.hasPrefix(realHome + "/")
        else { return nil }
        let url = URL(fileURLWithPath: real, isDirectory: true)
        let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isPackageKey])
        guard values?.isDirectory == true, values?.isPackage != true, url.pathExtension.lowercased() != "app"
        else { return nil }
        return url
    }

    /// A drive file inside the mounted folder, after resolving links.
    public static func file(path: String, mountpoint: String, home: String) -> URL? {
        guard let folder = driveFolder(mountpoint: mountpoint, home: home),
              let candidate = RecentFiles.localURL(for: path, mountpoint: folder.path),
              let real = FileTrust.realPath(candidate.path), real.hasPrefix(folder.path + "/")
        else { return nil }
        return URL(fileURLWithPath: real)
    }
}
