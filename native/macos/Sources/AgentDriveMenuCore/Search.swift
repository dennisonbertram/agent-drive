import Foundation

/// One search result: a drive path. CLI output is untrusted; paths pass `safeAbsolutePath`.
public struct SearchHit: Equatable, Sendable {
    public let drive: MountedDrive
    public let path: String
    public var name: String { (path as NSString).lastPathComponent }

    public init(drive: MountedDrive, path: String) {
        self.drive = drive
        self.path = path
    }
}

/// What Return does with a result: select it in Finder, or open a folder in Finder.
public enum FinderTarget: Equatable, Sendable {
    case reveal(String)
    case open(String)
}

/// Quick search (Control-Option-O): runs `agent-drive search` per mounted drive and merges the results.
public enum QuickSearch {
    public static let perDriveLimit = 20
    public static let resultLimit = 30
    /// The API's limit for `q`, in UTF-16 code units.
    public static let queryLimit = 128
    public static let notMountedSentence = "Agent Drive is not mounted. Mount it from the menu."
    public static let installSentence = "Install the Agent Drive CLI: \(CLIMessage.installCommand)"
    public static let noMatchesSentence = "No matches"

    public enum DriveResult: Sendable {
        case hits([SearchHit])
        case failed(String)
    }

    public enum Outcome: Equatable, Sendable {
        case results([SearchHit])
        case message(String)
    }

    /// The text to search for: one line, no control characters, within the API's limit. Nil when empty.
    public static func query(from text: String) -> String? {
        let scalars = text.unicodeScalars.compactMap { scalar -> Unicode.Scalar? in
            if CharacterSet.whitespacesAndNewlines.contains(scalar) { return " " }
            let category = scalar.properties.generalCategory
            return category == .control || category == .format ? nil : scalar
        }
        let flat = String(String.UnicodeScalarView(scalars)).split(separator: " ").joined(separator: " ")
        guard !flat.isEmpty else { return nil }
        var capped = ""
        for character in flat {
            guard capped.utf16.count + character.utf16.count <= queryLimit else { break }
            capped.append(character)
        }
        return capped
    }

    /// `--query=TEXT` keeps the text one value even when it starts with `-`; the CLI takes no positionals.
    public static func arguments(query: String, driveId: String) -> [String]? {
        guard let id = validDriveId(driveId) else { return nil }
        return ["search", "--drive", id, "--limit", String(perDriveLimit), "--query=\(query)"]
    }

    /// The mounted drives; an older CLI's status without `drives` falls back to its single drive.
    public static func drives(in status: MountStatus?) -> [MountedDrive] {
        guard let status, status.mounted else { return [] }
        if !status.drives.isEmpty { return status.drives }
        guard let id = status.driveId, let path = status.mountpoint else { return [] }
        return [MountedDrive(id: id, name: status.driveName ?? "Agent Drive", path: path)]
    }

    /// The sentence the panel shows instead of searching, or nil when search can run.
    public static func unavailableSentence(state: MenuState, status: MountStatus?) -> String? {
        if state == .cliMissing { return installSentence }
        if state == .needsAttention(CLIMessage.updateSentence) { return CLIMessage.updateSentence }
        return drives(in: status).isEmpty ? notMountedSentence : nil
    }

    /// Nil unless the output is a search page (`{ items, nextCursor }`).
    public static func parse(_ data: Data, drive: MountedDrive) -> [SearchHit]? {
        guard data.count <= 1024 * 1024,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let items = object["items"] as? [[String: Any]]
        else { return nil }
        var seen = Set<String>()
        return items.compactMap { item in
            guard let path = (item["path"] as? String).flatMap(safeAbsolutePath), path != "/",
                  seen.insert(path).inserted
            else { return nil }
            return SearchHit(drive: drive, path: path)
        }
    }

    /// Takes results from each drive in turn, so one busy drive cannot hide another.
    public static func merge(_ lists: [[SearchHit]]) -> [SearchHit] {
        var merged: [SearchHit] = []
        var index = 0
        while merged.count < resultLimit, lists.contains(where: { index < $0.count }) {
            for list in lists where index < list.count && merged.count < resultLimit {
                merged.append(list[index])
            }
            index += 1
        }
        return merged
    }

    /// Results win over failures; with no results, the first failure's sentence.
    public static func outcome(_ results: [DriveResult]) -> Outcome {
        var lists: [[SearchHit]] = []
        var failure: String?
        for result in results {
            switch result {
            case let .hits(hits): lists.append(hits)
            case let .failed(stderr): failure = failure ?? stderr
            }
        }
        let merged = merge(lists)
        if !merged.isEmpty { return .results(merged) }
        guard let failure else { return .message(noMatchesSentence) }
        return .message(CLIMessage.sentence(from: failure, fallback: "Search did not work. Try again."))
    }

    /// Display text for one row: the name, then its folder (and drive when several are mounted).
    public static func row(_ hit: SearchHit, showDrive: Bool) -> (title: String, detail: String) {
        let folder = (hit.path as NSString).deletingLastPathComponent
        let detail = showDrive ? "\(hit.drive.name) · \(folder)" : folder
        return (CLIMessage.display(hit.name, limit: 80), CLIMessage.display(detail, limit: 120))
    }

    /// Where Return goes, after resolving links: the item if it is inside the drive's mounted
    /// folder, else its nearest folder that is. Folders open; files and packages (apps) are only
    /// selected in Finder, never launched. Nil when the drive folder itself is not safe.
    public static func target(for hit: SearchHit, home: String) -> FinderTarget? {
        guard let folder = FinderLocation.driveFolder(mountpoint: hit.drive.path, home: home)?.path,
              let local = RecentFiles.localURL(for: hit.path, mountpoint: folder)
        else { return nil }
        var candidate = local.path
        while candidate.hasPrefix(folder + "/") {
            if let real = FileTrust.realPath(candidate), real.hasPrefix(folder + "/") {
                let values = try? URL(fileURLWithPath: real).resourceValues(forKeys: [.isDirectoryKey, .isPackageKey])
                let isFolder = values?.isDirectory == true && values?.isPackage != true
                    && (real as NSString).pathExtension.lowercased() != "app"
                if candidate == local.path, !isFolder { return .reveal(real) }
                if isFolder { return .open(real) }
            }
            candidate = (candidate as NSString).deletingLastPathComponent
        }
        return .open(folder)
    }
}

/// The search field's state: every change of query starts a new generation, so results from an
/// older search are dropped even if its process finishes late.
public struct SearchSession: Equatable, Sendable {
    public enum Change: Equatable, Sendable {
        case unchanged
        case clear
        case search(String, generation: Int)
    }

    public private(set) var generation = 0
    public private(set) var query: String?

    public init() {}

    public mutating func edit(_ text: String) -> Change {
        let next = QuickSearch.query(from: text)
        guard next != query else { return .unchanged }
        generation += 1
        query = next
        return next.map { .search($0, generation: generation) } ?? .clear
    }

    public func isCurrent(_ generation: Int) -> Bool { generation == self.generation && query != nil }

    /// Forget the last query, so reopening the panel searches again.
    public mutating func reset() {
        generation += 1
        query = nil
    }
}
