// AgentDriveMenuCore sources are compiled into this target, so there is no module import.
import AppKit
import ServiceManagement
import UniformTypeIdentifiers

// The menu bar item. All drive work goes through the installed `agent-drive` CLI; this app makes
// no network calls and never reads keys. Logic lives in AgentDriveMenuCore, which has the tests.

@main
@MainActor
enum AgentDriveMenuMain {
    static func main() {
        let app = NSApplication.shared
        let controller = MenuController()
        app.delegate = controller
        app.setActivationPolicy(.accessory)
        app.run()
    }
}

private struct Transfer {
    enum Status { case waiting, uploading, done(String), failed(String) }
    let id = UUID()
    let url: URL
    let isDirectory: Bool
    var status: Status = .waiting
}

@MainActor
final class MenuController: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate,
    NSDraggingDestination {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var state: MenuState = .stopped
    private var status: MountStatus?
    private var recent: [RecentFile] = []
    private var transfers: [Transfer] = []
    private var lastResult: String?
    private var lastFailure: String?
    private var busy: String?
    private var refreshing = false
    private var uploading = false
    private var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu
        if let button = statusItem.button {
            button.window?.registerForDraggedTypes([.fileURL])
            button.window?.delegate = self
        }
        registerAtLoginOnce()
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

    private func locateCLI() -> CLI? {
        let home = NSHomeDirectory()
        guard let executable = CLILocator.locate(home: home) else { return nil }
        return CLI(executable: executable, environment: CLIEnvironment.minimal(
            home: home, user: NSUserName(), temporaryDirectory: NSTemporaryDirectory(),
            cliDirectory: executable.deletingLastPathComponent().path
        ))
    }

    private func run(
        _ arguments: [String], timeout: TimeInterval? = 60, useTerminal: Bool = false
    ) async -> CLIResult? {
        guard let cli = locateCLI() else {
            state = .cliMissing
            return nil
        }
        do {
            return try await CLIRunner.run(
                executable: cli.executable, arguments: arguments, environment: cli.environment,
                timeout: timeout, useTerminal: useTerminal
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
            var next = MenuState(status: parsed)
            if case .stopped = next, let lastFailure { next = .needsAttention(lastFailure) }
            if next.isMounted { lastFailure = nil }
            state = next
        } else {
            state = .needsAttention(CLIMessage.sentence(
                from: result.stderrText, fallback: "The Agent Drive CLI did not report its status."
            ))
        }
        render()
    }

    private func refreshRecent() async {
        guard let result = await run(CLICommand.recentFiles(driveId: status?.driveId), timeout: 20),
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
        statusItem.button?.image = symbol(state.symbolName(uploading: uploading), label: state.accessibilityLabel)
        statusItem.button?.setAccessibilityLabel(state.accessibilityLabel)
        statusItem.button?.toolTip = lastResult ?? state.title

        menu.removeAllItems()
        menu.addItem(info(busy ?? state.title))
        if case let .working(detail?) = state, busy == nil { menu.addItem(info(detail)) }
        if let lastResult { menu.addItem(info(lastResult)) }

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
            let item = action(file.name, #selector(revealRecent(_:)))
            item.representedObject = file.path
            item.toolTip = file.path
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
        for transfer in transfers.suffix(10).reversed() {
            let name = transfer.url.lastPathComponent
            let line: String
            switch transfer.status {
            case .waiting: line = "\(name): waiting"
            case .uploading: line = "\(name): uploading…"
            case let .done(remote): line = "\(name): uploaded to \(remote)"
            case let .failed(sentence): line = "\(name): \(sentence)"
            }
            submenu.addItem(info(line, enabled: true))
        }
        if transfers.contains(where: { if case .failed = $0.status { return true }; return false }) {
            submenu.addItem(.separator())
            submenu.addItem(action("Retry Failed Uploads", #selector(retryFailed), symbol: "arrow.clockwise"))
        }
        return submenu
    }

    // MARK: Actions

    @objc private func openDrive() {
        guard let mountpoint = status?.mountpoint else { return }
        NSWorkspace.shared.open(URL(fileURLWithPath: mountpoint, isDirectory: true))
    }

    @objc private func revealRecent(_ sender: NSMenuItem) {
        guard let path = sender.representedObject as? String, let mountpoint = status?.mountpoint,
              let url = RecentFiles.localURL(for: path, mountpoint: mountpoint)
        else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    @objc private func mount() {
        Task { await perform("Mounting…", CLICommand.mount(driveId: status?.driveId), timeout: 180, useTerminal: true) }
    }

    @objc private func unmount() {
        Task { await perform("Unmounting…", CLICommand.unmount, timeout: 60, useTerminal: false) }
    }

    private func perform(_ progress: String, _ arguments: [String], timeout: TimeInterval, useTerminal: Bool) async {
        busy = progress
        lastFailure = nil
        state = .working(detail: nil)
        render()
        let result = await run(arguments, timeout: timeout, useTerminal: useTerminal)
        busy = nil
        if let result, result.exitCode != 0 || result.timedOut {
            lastFailure = result.timedOut
                ? "The command took too long. Choose Mount to try again."
                : CLIMessage.sentence(from: result.stderrText, fallback: "The command failed.")
        }
        await refreshStatus()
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
        panel.prompt = "Upload"
        NSApp.activate(ignoringOtherApps: true)
        if panel.runModal() == .OK { enqueue(panel.urls) }
    }

    @objc private func retryFailed() {
        for index in transfers.indices {
            if case .failed = transfers[index].status { transfers[index].status = .waiting }
        }
        processUploads()
    }

    @objc private func toggleLogin() {
        let service = SMAppService.mainApp
        if service.status == .enabled { try? service.unregister() } else { try? service.register() }
        render()
    }

    @objc private func quit() { NSApp.terminate(nil) }

    /// Open at login by default, once; turning it off later is respected.
    private func registerAtLoginOnce() {
        let key = "registeredAtLogin"
        guard !UserDefaults.standard.bool(forKey: key) else { return }
        UserDefaults.standard.set(true, forKey: key)
        try? SMAppService.mainApp.register()
    }

    // MARK: Uploads

    private func enqueue(_ urls: [URL]) {
        for url in urls where url.isFileURL {
            let isDirectory = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            transfers.append(Transfer(url: url, isDirectory: isDirectory == true))
        }
        if transfers.count > 50 { transfers.removeFirst(transfers.count - 50) }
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
                let id = transfers[index].id
                let outcome = await upload(transfers[index])
                if let current = transfers.firstIndex(where: { $0.id == id }) { transfers[current].status = outcome }
                switch outcome {
                case let .done(remote): lastResult = "Uploaded \(transfers.first { $0.id == id }?.url.lastPathComponent ?? "file") to \(remote)."
                case let .failed(sentence): lastResult = "Upload failed: \(sentence)"
                default: break
                }
                render()
            }
            uploading = false
            render()
        }
    }

    private func upload(_ transfer: Transfer) async -> Transfer.Status {
        let now = Date()
        for attempt in 1...5 {
            let plan = CLICommand.upload(
                localPath: transfer.url.path, isDirectory: transfer.isDirectory,
                date: now, driveId: status?.driveId, attempt: attempt
            )
            guard let result = await run(plan.arguments, timeout: nil) else {
                return .failed(MenuState.cliMissing.title)
            }
            if result.exitCode == 0 { return .done((plan.remotePath as NSString).deletingLastPathComponent) }
            let text = result.stderrText.isEmpty ? String(decoding: result.stdout, as: UTF8.self) : result.stderrText
            if transfer.isDirectory || !CLIMessage.isConflict(text) {
                return .failed(CLIMessage.sentence(from: text, fallback: "The upload failed."))
            }
        }
        return .failed("A file with this name already exists in today's uploads folder.")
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
