// AgentDriveMenuCore sources are compiled into this target, so there is no module import.
import AppKit
import ServiceManagement
import UniformTypeIdentifiers

// The menu bar item. All drive work goes through the installed `agent-drive` CLI; this app makes
// no network calls and never reads keys. Logic lives in AgentDriveMenuCore, which has the tests.

private enum Defaults {
    static let registeredAtLogin = "registeredAtLogin"
    static let openAtLoginTurnedOff = "openAtLoginTurnedOff"
}

@main
@MainActor
enum AgentDriveMenuMain {
    static func main() {
        // The Finder helper opens the menu after every mount. If the user turned Open at Login
        // off, stay quiet then; opening Agent Drive themselves still shows the menu.
        if CommandLine.arguments.contains("--launched-by-mount"),
           UserDefaults.standard.bool(forKey: Defaults.openAtLoginTurnedOff) {
            exit(0)
        }
        let app = NSApplication.shared
        let controller = MenuController()
        app.delegate = controller
        app.setActivationPolicy(.accessory)
        app.run()
    }
}

private struct Transfer {
    enum Status { case waiting, uploading, done(String), failed(String), cancelled }
    let id = UUID()
    let url: URL
    let identity: FileIdentity
    /// Captured at drop time; every attempt and retry uses this drive.
    let driveId: String
    let folder: String
    /// A folder's reserved remote prefix, kept for retries.
    var remotePath: String?
    var status: Status = .waiting

    var isPending: Bool {
        switch status {
        case .waiting, .uploading: return true
        default: return false
        }
    }

    var canRetry: Bool {
        switch status {
        case .failed, .cancelled: return true
        default: return false
        }
    }
}

@MainActor
final class MenuController: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate,
    NSDraggingDestination {
    private static let historyLimit = 50
    private static let pendingLimit = 500

    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var state: MenuState = .stopped
    private var status: MountStatus?
    private var recent: [RecentFile] = []
    private var transfers: [Transfer] = []
    private var reservedFolderNames: [String: Set<String>] = [:]
    private var activeUpload: Task<Transfer.Status, Never>?
    private var lastResult: String?
    private var failure: ActionFailure?
    private var loginError: String?
    private var busy: String?
    private var refreshing = false
    private var uploading = false
    private var timer: Timer?
    private var quickSearch: QuickSearchController?
    private var hotKey: GlobalHotKey?

    private var pendingCount: Int { transfers.filter(\.isPending).count }

    func applicationDidFinishLaunching(_ notification: Notification) {
        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu
        if let button = statusItem.button {
            button.window?.registerForDraggedTypes([.fileURL])
            button.window?.delegate = self
        }
        registerAtLoginOnce()
        quickSearch = QuickSearchController(
            context: { [unowned self] in (self.state, self.status) },
            run: { [unowned self] arguments in
                await self.run(arguments, timeout: 15, outputLimit: 1024 * 1024)
            },
            refreshStatus: { [unowned self] in await self.refreshStatus() }
        )
        hotKey = GlobalHotKey { [weak self] in self?.quickSearch?.toggle() }
        render()
        Task { await refreshStatus() }
        // Light polling while the menu is closed; a default-mode timer pauses while it is open.
        timer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.refreshStatus() }
        }
    }

    // MARK: CLI

    private struct CLI {
        let executable: URL
        let environment: [String: String]
    }

    /// The trusted CLI, or nil after putting the reason in `state`.
    private func locateCLI() -> CLI? {
        let home = NSHomeDirectory()
        switch CLILocator.locate(home: home) {
        case let .found(executable, directories):
            return CLI(executable: URL(fileURLWithPath: executable), environment: CLIEnvironment.minimal(
                home: home, user: NSUserName(), temporaryDirectory: NSTemporaryDirectory(),
                pathDirectories: directories
            ))
        case let .untrusted(path):
            state = .needsAttention(
                "The Agent Drive CLI at \(CLIMessage.display(path, limit: 80)) can be changed by other users, so the menu will not run it."
            )
        case .missing:
            state = .cliMissing
        }
        return nil
    }

    private func run(
        _ arguments: [String], timeout: TimeInterval? = 60, useTerminal: Bool = false, outputLimit: Int = 256 * 1024
    ) async -> CLIResult? {
        guard let cli = locateCLI() else { return nil }
        do {
            return try await CLIRunner.run(
                executable: cli.executable, arguments: arguments, environment: cli.environment,
                timeout: timeout, outputLimit: outputLimit, useTerminal: useTerminal
            )
        } catch {
            state = .needsAttention("The Agent Drive CLI could not start. \(CLIMessage.updateSentence)")
            return nil
        }
    }

    private func refreshStatus() async {
        guard !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        guard let result = await run(CLICommand.status, timeout: 15) else { return render() }
        if let parsed = MountStatus.parse(result.stdout) {
            status = parsed
            (state, failure) = MenuState.resolve(status: parsed, failure: failure)
        } else {
            state = .needsAttention(CLIMessage.sentence(
                from: result.stderrText, fallback: "The Agent Drive CLI did not report its status."
            ))
        }
        render()
    }

    private func refreshRecent() async {
        // Recent Files follow the one drive the menu targets; with several drives, none.
        guard let drive = status?.targetDrive else {
            recent = []
            return render()
        }
        guard let result = await run(CLICommand.recentFiles(driveId: drive.id), timeout: 20),
              result.exitCode == 0
        else { return }
        recent = RecentFiles.parse(result.stdout)
        render()
    }

    // MARK: Menu

    func menuWillOpen(_ menu: NSMenu) {
        Task {
            await refreshStatus()
            if state != .cliMissing { await refreshRecent() }
        }
    }

    private func render() {
        let label = state.accessibilityLabel(uploading: pendingCount)
        statusItem.button?.image = symbol(state.symbolName(uploading: uploading), label: label)
        statusItem.button?.setAccessibilityLabel(label)
        statusItem.button?.toolTip = CLIMessage.display(lastResult ?? state.title)

        menu.removeAllItems()
        menu.addItem(info(CLIMessage.display(busy ?? state.title)))
        if case let .working(detail?) = state, busy == nil { menu.addItem(info(CLIMessage.display(detail))) }
        if failure != nil, busy == nil {
            menu.addItem(action("Clear This Message", #selector(clearFailure), symbol: "xmark.circle"))
        }
        if let lastResult { menu.addItem(info(CLIMessage.display(lastResult))) }
        if let loginError { menu.addItem(info(CLIMessage.display(loginError))) }

        if state == .cliMissing || state == .needsAttention(CLIMessage.updateSentence) {
            menu.addItem(info(CLIMessage.installCommand))
            menu.addItem(action("Copy Install Command", #selector(copyInstallCommand), symbol: "doc.on.doc"))
            menu.addItem(.separator())
            menu.addItem(action("Quit Agent Drive", #selector(quit), key: "q"))
            return
        }

        menu.addItem(.separator())
        let open = action("Open Drive in Finder", #selector(openDrive), key: "o", symbol: "folder")
        open.isEnabled = state.isMounted
        menu.addItem(open)
        // The shortcut shows beside the item only when this app holds it.
        let search = action("Search Drive…", #selector(openSearch), key: hotKey == nil ? "" : "o", symbol: "magnifyingglass")
        search.keyEquivalentModifierMask = [.control, .option]
        menu.addItem(search)
        if hotKey == nil { menu.addItem(info("Control-Option-O is used by another app")) }
        let active: Bool
        switch state {
        case .mounted, .working: active = true
        default: active = false
        }
        // Mount when not active; Unmount whenever a login item exists, so a failing mount can be stopped.
        if !active { menu.addItem(action("Mount", #selector(mount), symbol: "externaldrive")) }
        if active || status?.installed == true {
            menu.addItem(action("Unmount", #selector(unmount), symbol: "eject"))
        }
        for item in menu.items where item.action == #selector(mount) || item.action == #selector(unmount) {
            item.isEnabled = busy == nil
        }

        menu.addItem(.separator())
        menu.addItem(submenu("Recent Files", recentMenu()))
        menu.addItem(submenu(uploading ? "Transfers (uploading…)" : "Transfers", transfersMenu()))
        menu.addItem(action("Upload Files…", #selector(chooseUploads), key: "u", symbol: "arrow.up.doc"))

        menu.addItem(.separator())
        let login = action("Open at Login", #selector(toggleLogin))
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(login)
        menu.addItem(action("Quit Agent Drive", #selector(quit), key: "q"))
    }

    private func recentMenu() -> NSMenu {
        let submenu = NSMenu()
        submenu.autoenablesItems = false
        guard !recent.isEmpty else {
            submenu.addItem(info("No recent files"))
            return submenu
        }
        if !state.isMounted { submenu.addItem(info("Mount the drive to show files in Finder.")) }
        for file in recent {
            let item = action(CLIMessage.display(file.name, limit: 80), #selector(revealRecent(_:)))
            item.representedObject = file.path
            item.toolTip = CLIMessage.display(file.path, limit: 300)
            item.image = fileIcon(file.name)
            item.isEnabled = state.isMounted
            submenu.addItem(item)
        }
        return submenu
    }

    private func transfersMenu() -> NSMenu {
        let submenu = NSMenu()
        submenu.autoenablesItems = false
        guard !transfers.isEmpty else {
            submenu.addItem(info("Drop files on the menu bar icon to upload them."))
            return submenu
        }
        if let active = transfers.first(where: { if case .uploading = $0.status { return true }; return false }) {
            let name = CLIMessage.display(active.url.lastPathComponent, limit: 60)
            submenu.addItem(action("Cancel Upload of \(name)", #selector(cancelUpload), symbol: "stop.circle"))
            submenu.addItem(.separator())
        }
        for transfer in transfers.suffix(10).reversed() {
            let name = transfer.url.lastPathComponent
            let line: String
            switch transfer.status {
            case .waiting: line = "\(name): waiting"
            case .uploading: line = "\(name): uploading…"
            case let .done(remote): line = "\(name): uploaded to \(remote)"
            case let .failed(sentence): line = "\(name): \(sentence)"
            case .cancelled: line = "\(name): cancelled"
            }
            submenu.addItem(info(CLIMessage.display(line), enabled: true))
        }
        if transfers.contains(where: \.canRetry) {
            submenu.addItem(.separator())
            submenu.addItem(action("Retry Failed Uploads", #selector(retryFailed), symbol: "arrow.clockwise"))
        }
        return submenu
    }

    // MARK: Actions

    @objc private func openDrive() {
        guard let mountpoint = status?.mountpoint,
              let folder = FinderLocation.driveFolder(mountpoint: mountpoint, home: NSHomeDirectory()),
              let finder = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.finder")
        else {
            lastResult = "The drive folder could not be found. Choose Mount to set it up again."
            return render()
        }
        NSWorkspace.shared.open([folder], withApplicationAt: finder, configuration: NSWorkspace.OpenConfiguration())
    }

    @objc private func revealRecent(_ sender: NSMenuItem) {
        guard let path = sender.representedObject as? String, let drive = status?.targetDrive,
              let url = FinderLocation.file(path: path, mountpoint: drive.path, home: NSHomeDirectory())
        else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    @objc private func mount() {
        Task {
            await perform(.mount, "Mounting…", CLICommand.mount(driveId: status?.driveId), timeout: 180, useTerminal: true)
        }
    }

    @objc private func unmount() {
        Task { await perform(.unmount, "Unmounting…", CLICommand.unmount, timeout: 60, useTerminal: false) }
    }

    private func perform(
        _ kind: ActionFailure.Action, _ progress: String, _ arguments: [String],
        timeout: TimeInterval, useTerminal: Bool
    ) async {
        busy = progress
        failure = nil
        state = .working(detail: nil)
        render()
        let result = await run(arguments, timeout: timeout, useTerminal: useTerminal)
        busy = nil
        if let result, result.exitCode != 0 || result.timedOut {
            failure = ActionFailure(action: kind, sentence: result.timedOut
                ? "The command took too long. Try again."
                : CLIMessage.sentence(from: result.stderrText, fallback: "The command failed."))
        }
        await refreshStatus()
    }

    @objc private func clearFailure() {
        failure = nil
        Task { await refreshStatus() }
    }

    @objc private func copyInstallCommand() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(CLIMessage.installCommand, forType: .string)
    }

    @objc private func chooseUploads() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = true
        panel.resolvesAliases = false
        panel.prompt = "Upload"
        NSApp.activate(ignoringOtherApps: true)
        if panel.runModal() == .OK { enqueue(panel.urls) }
    }

    @objc private func retryFailed() {
        for index in transfers.indices where transfers[index].canRetry {
            transfers[index].status = .waiting
        }
        processUploads()
    }

    @objc private func cancelUpload() { activeUpload?.cancel() }

    @objc private func toggleLogin() {
        let service = SMAppService.mainApp
        do {
            if service.status == .enabled {
                try service.unregister()
                UserDefaults.standard.set(true, forKey: Defaults.openAtLoginTurnedOff)
            } else {
                try service.register()
                UserDefaults.standard.set(false, forKey: Defaults.openAtLoginTurnedOff)
            }
            loginError = nil
        } catch {
            loginError = "Open at Login could not be changed: \(error.localizedDescription)"
        }
        render()
    }

    @objc private func openSearch() { quickSearch?.open() }

    @objc private func quit() { NSApp.terminate(nil) }

    func applicationWillTerminate(_ notification: Notification) { hotKey?.unregister() }

    /// Open at login by default. The flag is saved only once registration works, so a failure is
    /// shown and tried again next launch; turning it off later is respected.
    private func registerAtLoginOnce() {
        guard !UserDefaults.standard.bool(forKey: Defaults.registeredAtLogin) else { return }
        do {
            try SMAppService.mainApp.register()
            UserDefaults.standard.set(true, forKey: Defaults.registeredAtLogin)
        } catch {
            loginError = "Open at Login could not be turned on: \(error.localizedDescription)"
        }
    }

    // MARK: Uploads

    private func enqueue(_ urls: [URL]) {
        guard let driveId = status?.targetDrive?.id else {
            lastResult = (status?.drives.count ?? 0) > 1
                ? "Several drives are mounted. Drop files into a drive folder in Finder instead."
                : "Mount the drive first so uploads know which drive to use."
            return render()
        }
        let folder = CLICommand.uploadFolder(date: Date())
        var rejected: [String] = []
        var skipped = 0
        for url in urls where url.isFileURL {
            guard pendingCount < Self.pendingLimit else {
                skipped += 1
                continue
            }
            switch FileIdentity.capture(url.path) {
            case let .success(identity):
                transfers.append(Transfer(url: url, identity: identity, driveId: driveId, folder: folder))
            case let .failure(rejection):
                rejected.append(rejection.sentence)
            }
        }
        // Trim only finished history; pending uploads are never dropped.
        var finished = transfers.filter { !$0.isPending }.count
        transfers.removeAll { transfer in
            guard !transfer.isPending, finished > Self.historyLimit else { return false }
            finished -= 1
            return true
        }
        if skipped > 0 {
            lastResult = "Skipped \(skipped) \(skipped == 1 ? "item" : "items"): at most \(Self.pendingLimit) uploads can wait at once."
        } else if let first = rejected.first {
            lastResult = rejected.count == 1 ? first : "\(first) \(rejected.count - 1) more were not uploaded."
        }
        processUploads()
    }

    private func processUploads() {
        guard !uploading else { return render() }
        uploading = true
        render()
        Task {
            while let index = transfers.firstIndex(where: { if case .waiting = $0.status { return true }; return false }) {
                transfers[index].status = .uploading
                render()
                let transfer = transfers[index]
                let task = Task { await upload(transfer) }
                activeUpload = task
                let outcome = await task.value
                activeUpload = nil
                guard let current = transfers.firstIndex(where: { $0.id == transfer.id }) else { continue }
                transfers[current].status = outcome
                let name = transfer.url.lastPathComponent
                switch outcome {
                case let .done(remote): lastResult = "Uploaded \(name) to \(remote)."
                case let .failed(sentence): lastResult = "Upload of \(name) failed: \(sentence)"
                case .cancelled: lastResult = "Upload of \(name) cancelled."
                default: break
                }
                render()
            }
            uploading = false
            render()
        }
    }

    private func upload(_ transfer: Transfer) async -> Transfer.Status {
        // Re-check right before the CLI reads the item: no swapped files, links or changes.
        if let changed = transfer.identity.changeSentence(at: transfer.url.path) { return .failed(changed) }
        let timeout = UploadTimeout.seconds(bytes: transfer.identity.size, isDirectory: transfer.identity.isDirectory)
        if transfer.identity.isDirectory { return await uploadFolder(transfer, timeout: timeout) }
        for attempt in 1...5 {
            if Task.isCancelled { return .cancelled }
            let remote = "\(transfer.folder)/\(CLICommand.uploadName(localPath: transfer.url.path, attempt: attempt))"
            guard let arguments = CLICommand.upload(
                localPath: transfer.url.path, isDirectory: false, remotePath: remote, driveId: transfer.driveId
            ) else { return .failed("The drive ID is not valid.") }
            guard let result = await run(arguments, timeout: timeout) else { return .failed(CLIMessage.display(state.title)) }
            if result.cancelled { return .cancelled }
            if result.timedOut { return .failed("The upload took too long and was stopped.") }
            if result.exitCode == 0 { return .done(transfer.folder) }
            if !CLIMessage.isConflict(result.stderrText) {
                return .failed(CLIMessage.sentence(from: result.stderrText, fallback: "The upload failed."))
            }
        }
        return .failed("A file with this name already exists in today's uploads folder.")
    }

    /// Each folder drop gets its own prefix, reserved before the first attempt and kept for retries.
    private func uploadFolder(_ transfer: Transfer, timeout: TimeInterval) async -> Transfer.Status {
        var remote = transfer.remotePath
        if remote == nil {
            guard let list = CLICommand.listFolder(transfer.folder, driveId: transfer.driveId) else {
                return .failed("The drive ID is not valid.")
            }
            guard let result = await run(list, timeout: 60, outputLimit: 4 * 1024 * 1024) else {
                return .failed(CLIMessage.display(state.title))
            }
            if result.cancelled { return .cancelled }
            guard result.exitCode == 0, let existing = CLICommand.names(inListing: result.stdout) else {
                return .failed(CLIMessage.sentence(
                    from: result.stderrText, fallback: "Today's uploads folder could not be checked."
                ))
            }
            let reserved = reservedFolderNames[transfer.folder, default: []]
            let name = CLICommand.freeFolderName(localPath: transfer.url.path, existing: existing, reserved: reserved)
            reservedFolderNames[transfer.folder, default: []].insert(name)
            remote = "\(transfer.folder)/\(name)"
            if let index = transfers.firstIndex(where: { $0.id == transfer.id }) { transfers[index].remotePath = remote }
        }
        guard let remote, let arguments = CLICommand.upload(
            localPath: transfer.url.path, isDirectory: true, remotePath: remote, driveId: transfer.driveId
        ) else { return .failed("The drive ID is not valid.") }
        guard let result = await run(arguments, timeout: timeout) else { return .failed(CLIMessage.display(state.title)) }
        if result.cancelled { return .cancelled }
        if result.timedOut { return .failed("The upload took too long and was stopped.") }
        if result.exitCode == 0 { return .done(remote) }
        let text = result.stderrText.isEmpty ? String(decoding: result.stdout, as: UTF8.self) : result.stderrText
        return .failed(CLIMessage.sentence(from: text, fallback: "The upload failed."))
    }

    // MARK: Drop on the status item

    func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard fileURLs(sender).isEmpty == false else { return [] }
        statusItem.button?.highlight(true)
        return .copy
    }

    func draggingExited(_ sender: NSDraggingInfo?) { statusItem.button?.highlight(false) }

    func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        statusItem.button?.highlight(false)
        let urls = fileURLs(sender)
        guard !urls.isEmpty, state != .cliMissing else { return false }
        enqueue(urls)
        return true
    }

    private func fileURLs(_ sender: NSDraggingInfo) -> [URL] {
        sender.draggingPasteboard.readObjects(
            forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]
        ) as? [URL] ?? []
    }

    // MARK: Helpers

    private func symbol(_ name: String, label: String) -> NSImage? {
        let image = NSImage(systemSymbolName: name, accessibilityDescription: label)
        image?.isTemplate = true
        return image
    }

    private func fileIcon(_ name: String) -> NSImage {
        let ext = (name as NSString).pathExtension
        let icon = NSWorkspace.shared.icon(for: UTType(filenameExtension: ext) ?? .data)
        icon.size = NSSize(width: 16, height: 16)
        return icon
    }

    private func info(_ title: String, enabled: Bool = false) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = enabled
        return item
    }

    private func action(_ title: String, _ selector: Selector, key: String = "", symbol name: String? = nil) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: key)
        item.target = self
        if let name { item.image = symbol(name, label: title) }
        return item
    }

    private func submenu(_ title: String, _ menu: NSMenu) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.submenu = menu
        return item
    }
}
