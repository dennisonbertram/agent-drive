import Foundation

/// `agent-drive mount status --json`, after schema checks. CLI output is untrusted.
public struct MountStatus: Equatable, Sendable {
    public var installed: Bool
    public var running: Bool
    public var mounted: Bool
    public var driveId: String?
    public var driveName: String?
    public var mountpoint: String?
    public var lastError: String?
    /// The mounted drives and the local folder of each (`drives` in the status JSON).
    public var drives: [MountedDrive]

    public init(
        installed: Bool, running: Bool, mounted: Bool,
        driveId: String?, driveName: String?, mountpoint: String?, lastError: String?,
        drives: [MountedDrive] = []
    ) {
        self.drives = drives
        self.installed = installed
        self.running = running
        self.mounted = mounted
        self.driveId = driveId
        self.driveName = driveName
        self.mountpoint = mountpoint
        self.lastError = lastError
    }

    /// Returns nil unless the output is a status object; unsafe optional fields are dropped.
    public static func parse(_ data: Data) -> MountStatus? {
        guard data.count <= 64 * 1024,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let installed = object["installed"] as? Bool,
              let mounted = object["mounted"] as? Bool,
              let state = object["state"] as? String, state == "running" || state == "stopped"
        else { return nil }
        let mountpoint = (object["mountpoint"] as? String).flatMap(safeAbsolutePath)
        return MountStatus(
            installed: installed,
            running: state == "running",
            mounted: mounted,
            driveId: (object["driveId"] as? String).flatMap(validDriveId),
            driveName: (object["driveName"] as? String).flatMap { cleanText($0, limit: 80) },
            mountpoint: mountpoint,
            lastError: (object["lastError"] as? String).flatMap { cleanText($0, limit: 500) },
            drives: ((object["drives"] as? [[String: Any]]) ?? []).prefix(1_024).compactMap { drive in
                guard let id = (drive["id"] as? String).flatMap(validDriveId),
                      let path = (drive["path"] as? String).flatMap(safeAbsolutePath)
                else { return nil }
                let name = (drive["name"] as? String).flatMap { cleanText($0, limit: 80) } ?? "Agent Drive"
                return MountedDrive(id: id, name: name, path: path)
            }
        )
    }

    /// The one drive uploads and Recent Files use: the only mounted drive, or the one the
    /// status names. With several drives in one location and none named, there is none.
    public var targetDrive: MountedDrive? {
        if drives.count == 1 { return drives[0] }
        if let driveId { return drives.first { $0.id == driveId } }
        return nil
    }
}

public struct MountedDrive: Equatable, Sendable {
    public var id: String
    public var name: String
    /// The drive's local folder: the mountpoint, or its drive folder in the one location.
    public var path: String

    public init(id: String, name: String, path: String) {
        self.id = id
        self.name = name
        self.path = path
    }
}

/// What the menu bar shows. Exactly one state at a time.
public enum MenuState: Equatable, Sendable {
    case mounted(driveName: String, mountpoint: String)
    case working(detail: String?)
    case stopped
    case needsAttention(String)
    case cliMissing

    public init(status: MountStatus) {
        if let error = status.lastError, CLIMessage.needsEnable(error) {
            self = .needsAttention(CLIMessage.enableSentence)
        } else if status.mounted, let mountpoint = status.mountpoint {
            self = .mounted(driveName: status.driveName ?? "Agent Drive", mountpoint: mountpoint)
        } else if !status.installed {
            self = .stopped
        } else if status.running {
            let detail = status.lastError.map { CLIMessage.sentence(from: $0, fallback: "") }
            self = .working(detail: detail?.isEmpty == false ? detail : nil)
        } else {
            self = .needsAttention(status.lastError.map {
                CLIMessage.sentence(from: $0, fallback: CLIMessage.stoppedSentence)
            } ?? CLIMessage.stoppedSentence)
        }
    }

    public var title: String {
        switch self {
        case let .mounted(name, _): return "\(name) is mounted"
        case .working: return "Mounting…"
        case .stopped: return "Not mounted"
        case let .needsAttention(sentence): return "Needs attention: \(sentence)"
        case .cliMissing: return "Install the Agent Drive CLI to use this menu."
        }
    }

    /// Read by VoiceOver for the menu bar button, including upload activity.
    public func accessibilityLabel(uploading count: Int) -> String {
        guard count > 0 else { return "Agent Drive: \(title)" }
        var base = title
        while base.hasSuffix(".") { base.removeLast() }
        return "Agent Drive: \(base), uploading \(count) \(count == 1 ? "file" : "files")"
    }

    /// Combines the status with the last failed Mount or Unmount. The failure stays visible until
    /// the status reaches what the action wanted, or the user acts again or dismisses it.
    public static func resolve(status: MountStatus, failure: ActionFailure?) -> (MenuState, ActionFailure?) {
        let state = MenuState(status: status)
        guard let failure else { return (state, nil) }
        switch failure.action {
        case .mount where state.isMounted: return (state, nil)
        case .unmount where !status.installed: return (state, nil)
        default: return (.needsAttention(failure.sentence), failure)
        }
    }

    public func symbolName(uploading: Bool) -> String {
        if uploading { return "externaldrive.badge.icloud" }
        switch self {
        case .mounted: return "externaldrive.fill.badge.checkmark"
        case .working: return "externaldrive.badge.icloud"
        case .stopped: return "externaldrive"
        case .needsAttention, .cliMissing: return "externaldrive.badge.exclamationmark"
        }
    }

    public var isMounted: Bool { if case .mounted = self { return true } else { return false } }
}

public struct ActionFailure: Equatable, Sendable {
    public enum Action: Sendable { case mount, unmount }
    public let action: Action
    public let sentence: String
    public init(action: Action, sentence: String) {
        self.action = action
        self.sentence = sentence
    }
}

/// Turns CLI stderr into one short, safe sentence for the menu.
public enum CLIMessage {
    public static let installCommand = "npm install -g @dennisonbertram/agent-drive"
    public static let enablePromptFromCLI =
        "Click Agent Drive in the Finder sidebar and choose Enable; the mount will continue by itself."
    public static let enableSentence = "Click Agent Drive in the Finder sidebar and choose Enable."
    public static let updateSentence = "Update the Agent Drive CLI: \(installCommand)"
    public static let stoppedSentence = "The mount stopped. Choose Mount to start it again."

    /// Every string the menu shows goes through this: one line, no escapes, secrets removed.
    public static func display(_ text: String, limit: Int = 160) -> String {
        cleanText(text, limit: limit) ?? ""
    }

    public static func needsEnable(_ text: String) -> Bool { text.contains("choose Enable") }

    public static func isConflict(_ text: String) -> Bool {
        // ponytail: matches the API's conflict wording; switch to a CLI error code if one is added.
        ["Current version:", "already exists", "exists at this path", "is in the trash"]
            .contains { text.contains($0) }
    }

    public static func sentence(from stderr: String, fallback: String) -> String {
        if needsEnable(stderr) { return enableSentence }
        if stderr.contains("Unknown option") || stderr.contains("Unknown command") { return updateSentence }
        let first = stderr.split(whereSeparator: \.isNewline).lazy
            .compactMap { cleanText(String($0), limit: 160) }.first
        return first ?? fallback
    }
}

/// The newest files from `agent-drive ls --sort modified`.
public struct RecentFile: Equatable, Sendable {
    public let path: String
    public let modified: Date?
    public var name: String { (path as NSString).lastPathComponent }
}

public enum RecentFiles {
    public static func parse(_ data: Data, limit: Int = 10) -> [RecentFile] {
        guard data.count <= 1024 * 1024,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let items = object["items"] as? [[String: Any]]
        else { return [] }
        let dates = ISO8601DateFormatter()
        dates.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let plainDates = ISO8601DateFormatter()
        return items.lazy
            .filter { $0["kind"] as? String != "folder" }
            .compactMap { item -> RecentFile? in
                guard let path = (item["path"] as? String).flatMap(safeAbsolutePath) else { return nil }
                let created = item["createdAt"] as? String ?? ""
                return RecentFile(path: path, modified: dates.date(from: created) ?? plainDates.date(from: created))
            }
            .prefix(limit)
            .map { $0 }
    }

    /// The file's place inside the mounted folder, or nil if the path would leave it.
    public static func localURL(for path: String, mountpoint: String) -> URL? {
        guard let path = safeAbsolutePath(path), let mount = safeAbsolutePath(mountpoint) else { return nil }
        return URL(fileURLWithPath: mount, isDirectory: true).appendingPathComponent(String(path.dropFirst()))
    }
}

/// An absolute path with no empty, `.` or `..` components and no control characters.
func safeAbsolutePath(_ path: String) -> String? {
    guard path.hasPrefix("/"), path.utf8.count <= 1024,
          !path.unicodeScalars.contains(where: { $0.properties.generalCategory == .control })
    else { return nil }
    if path == "/" { return path }
    let parts = path.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
    guard parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { return nil }
    return path
}

func validDriveId(_ id: String) -> String? {
    guard (1...128).contains(id.utf8.count), !id.hasPrefix("-"),
          id.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "_" || $0 == "-" })
    else { return nil }
    return id
}

/// Strips escapes and control characters, redacts secret-shaped text, and caps the length.
func cleanText(_ text: String, limit: Int) -> String? {
    var value = text.replacingOccurrences(of: "\u{1B}\\[[0-9;?]*[A-Za-z]", with: "", options: .regularExpression)
    value = String(String.UnicodeScalarView(value.unicodeScalars.filter {
        $0.properties.generalCategory != .control && $0.properties.generalCategory != .format
    }))
    value = value.replacingOccurrences(of: "#k=\\S*", with: "#k=…", options: .regularExpression)
    value = value.replacingOccurrences(of: "[A-Za-z0-9_+/=-]{32,}", with: "…", options: .regularExpression)
    value = value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    guard !value.isEmpty else { return nil }
    if value.count > limit { value = String(value.prefix(limit - 1)) + "…" }
    return value
}
