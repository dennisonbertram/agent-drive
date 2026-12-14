// Quick search: Control-Option-O opens a small search panel over any app. The logic (query,
// arguments, merging, states, where Return goes) is in AgentDriveMenuCore/Search.swift with tests;
// this file is only the hot key, the panel and the list.
import AppKit
import Carbon.HIToolbox
import UniformTypeIdentifiers

/// Control-Option-O through Carbon's `RegisterEventHotKey`, which needs no Accessibility permission.
/// Registered as exclusive, so it fails (and the menu says so) when another app holds the shortcut.
@MainActor
final class GlobalHotKey {
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private let action: @MainActor () -> Void

    init?(action: @escaping @MainActor () -> Void) {
        self.action = action
        var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let installed = InstallEventHandler(GetApplicationEventTarget(), { _, _, data in
            guard let data else { return noErr }
            let hotKey = Unmanaged<GlobalHotKey>.fromOpaque(data).takeUnretainedValue()
            MainActor.assumeIsolated { hotKey.action() }
            return noErr
        }, 1, &pressed, Unmanaged.passUnretained(self).toOpaque(), &handler)
        let id = EventHotKeyID(signature: 0x4144_5153, id: 1) // "ADQS"
        guard installed == noErr, RegisterEventHotKey(
            UInt32(kVK_ANSI_O), UInt32(controlKey | optionKey), id, GetApplicationEventTarget(),
            OptionBits(kEventHotKeyExclusive), &hotKey
        ) == noErr else {
            unregister()
            return nil
        }
    }

    func unregister() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        if let handler { RemoveEventHandler(handler) }
        hotKey = nil
        handler = nil
    }
}

/// Takes keyboard input without activating the app, so the app you were in stays in front.
private final class SearchPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

/// Keeps the selected row in the accent color even though the text field has focus.
private final class ResultRowView: NSTableRowView {
    override var isEmphasized: Bool {
        get { true }
        set {}
    }
}

@MainActor
final class QuickSearchController: NSObject, NSTextFieldDelegate, NSTableViewDataSource, NSTableViewDelegate,
    NSWindowDelegate {
    private static let width: CGFloat = 600
    private static let fieldHeight: CGFloat = 52
    private static let rowHeight: CGFloat = 44
    private static let visibleRows = 8

    /// The menu's current state and last mount status.
    private let context: @MainActor () -> (MenuState, MountStatus?)
    /// Runs the trusted CLI (minimal environment, no shell, capped output); nil if it cannot start.
    private let run: @MainActor @Sendable ([String]) async -> CLIResult?
    private let refreshStatus: @MainActor () async -> Void

    private let panel = SearchPanel(
        contentRect: NSRect(x: 0, y: 0, width: width, height: fieldHeight),
        styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: true
    )
    private let field = NSTextField()
    private let message = NSTextField(labelWithString: "")
    private let table = NSTableView()
    private let scroll = NSScrollView()
    private let divider = NSBox()
    private var hits: [SearchHit] = []
    private var showDrive = false
    private var session = SearchSession()
    private var task: Task<Void, Never>?
    private var clickMonitor: Any?
    /// A search is waiting or running; the rows on screen are for an older query.
    private var pending = false
    /// Return was pressed before the results arrived: open the first one when they do.
    private var openWhenReady = false

    init(
        context: @escaping @MainActor () -> (MenuState, MountStatus?),
        run: @escaping @MainActor @Sendable ([String]) async -> CLIResult?,
        refreshStatus: @escaping @MainActor () async -> Void
    ) {
        self.context = context
        self.run = run
        self.refreshStatus = refreshStatus
        super.init()
        build()
    }

    var isOpen: Bool { panel.isVisible }

    func toggle() { isOpen ? close() : open() }

    func open() {
        session.reset()
        field.stringValue = ""
        show(hits: [], message: nil)
        position()
        panel.makeKeyAndOrderFront(nil)
        if !panel.isKeyWindow {
            // The system can refuse key focus to an inactive app; then activate so typing works.
            NSApp.activate(ignoringOtherApps: true)
            panel.makeKeyAndOrderFront(nil)
        }
        panel.makeFirstResponder(field)
        clickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { _ in
            Task { @MainActor [weak self] in self?.close() }
        }
        showUnavailableIfNeeded()
        Task { [weak self] in
            await self?.refreshStatus()
            self?.showUnavailableIfNeeded()
        }
    }

    func close() {
        task?.cancel()
        task = nil
        pending = false
        openWhenReady = false
        session.reset()
        if let clickMonitor { NSEvent.removeMonitor(clickMonitor) }
        clickMonitor = nil
        panel.orderOut(nil)
    }

    // MARK: Search

    func controlTextDidChange(_ notification: Notification) {
        switch session.edit(field.stringValue) {
        case .unchanged: return
        case .clear:
            task?.cancel()
            pending = false
            openWhenReady = false
            show(hits: [], message: nil)
            showUnavailableIfNeeded()
        case let .search(query, generation):
            task?.cancel()
            pending = true
            task = Task { [weak self] in
                // Wait for a typing pause; the next keystroke cancels this task and its processes.
                try? await Task.sleep(for: .milliseconds(150))
                guard !Task.isCancelled else { return }
                await self?.search(query, generation: generation)
            }
        }
    }

    private func search(_ query: String, generation: Int) async {
        let (state, status) = context()
        if let sentence = QuickSearch.unavailableSentence(state: state, status: status) {
            pending = false
            return show(hits: [], message: sentence)
        }
        let drives = QuickSearch.drives(in: status)
        if hits.isEmpty { show(hits: [], message: "Searching…") }
        let run = self.run
        let results = await withTaskGroup(of: (Int, QuickSearch.DriveResult).self) { group in
            var ordered: [(Int, QuickSearch.DriveResult)] = []
            for (index, drive) in drives.enumerated() {
                guard let arguments = QuickSearch.arguments(query: query, driveId: drive.id) else { continue }
                // At most four CLI processes at once.
                if index >= 4, let done = await group.next() { ordered.append(done) }
                group.addTask {
                    guard let result = await run(arguments) else {
                        return (index, .failed("The Agent Drive CLI could not start. \(CLIMessage.updateSentence)"))
                    }
                    if result.timedOut { return (index, .failed("Search took too long. Try again.")) }
                    if result.exitCode == 0, let found = QuickSearch.parse(result.stdout, drive: drive) {
                        return (index, .hits(found))
                    }
                    return (index, .failed(result.stderrText))
                }
            }
            for await result in group { ordered.append(result) }
            return ordered.sorted { $0.0 < $1.0 }.map(\.1)
        }
        guard !Task.isCancelled, session.isCurrent(generation) else { return }
        pending = false
        showDrive = drives.count > 1
        switch QuickSearch.outcome(results) {
        case let .results(found):
            show(hits: found, message: nil)
            if openWhenReady { open(row: 0) }
        case let .message(sentence): show(hits: [], message: sentence)
        }
        openWhenReady = false
    }

    private func showUnavailableIfNeeded() {
        guard isOpen, hits.isEmpty else { return }
        let (state, status) = context()
        if let sentence = QuickSearch.unavailableSentence(state: state, status: status) {
            show(hits: [], message: sentence)
        } else if message.stringValue == QuickSearch.notMountedSentence, session.query != nil {
            // The drive was found after this query was refused: search it now.
            session.reset()
            controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        } else if session.query == nil {
            show(hits: [], message: nil)
        }
    }

    private func show(hits: [SearchHit], message text: String?) {
        self.hits = hits
        table.reloadData()
        if !hits.isEmpty { table.selectRowIndexes([0], byExtendingSelection: false) }
        let sentence = text.map { CLIMessage.display($0, limit: 200) }
        message.stringValue = sentence ?? ""
        message.isHidden = sentence == nil
        scroll.isHidden = hits.isEmpty
        divider.isHidden = hits.isEmpty && sentence == nil
        resize()
        if let sentence {
            announce(sentence)
        } else if !hits.isEmpty {
            announce("\(hits.count) \(hits.count == 1 ? "result" : "results"). \(rowLabel(0))")
        }
    }

    // MARK: Keys and opening

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        switch selector {
        case #selector(NSResponder.moveDown(_:)): moveSelection(by: 1)
        case #selector(NSResponder.moveUp(_:)): moveSelection(by: -1)
        case #selector(NSResponder.insertNewline(_:)):
            if pending { openWhenReady = true } else { open(row: max(table.selectedRow, 0)) }
        case #selector(NSResponder.cancelOperation(_:)): close()
        default: return false
        }
        return true
    }

    private func moveSelection(by step: Int) {
        guard !hits.isEmpty else { return }
        let row = min(max(table.selectedRow + step, 0), hits.count - 1)
        table.selectRowIndexes([row], byExtendingSelection: false)
        table.scrollRowToVisible(row)
        announce(rowLabel(row))
    }

    @objc private func openClicked() {
        if table.clickedRow >= 0 { open(row: table.clickedRow) }
    }

    private func open(row: Int) {
        guard row < hits.count else { return }
        switch QuickSearch.target(for: hits[row], home: NSHomeDirectory()) {
        case let .reveal(path)?:
            close()
            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
        case let .open(path)?:
            guard let finder = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.finder") else { return }
            close()
            NSWorkspace.shared.open(
                [URL(fileURLWithPath: path, isDirectory: true)], withApplicationAt: finder,
                configuration: NSWorkspace.OpenConfiguration()
            )
        case nil:
            show(hits: hits, message: "The drive folder could not be found. Choose Mount in the menu.")
        }
    }

    func windowDidResignKey(_ notification: Notification) { close() }

    // MARK: List

    func numberOfRows(in tableView: NSTableView) -> Int { hits.count }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? { ResultRowView() }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let (title, detail) = QuickSearch.row(hits[row], showDrive: showDrive)
        let cell = NSTableCellView()
        let icon = NSImageView(image: NSWorkspace.shared.icon(
            for: UTType(filenameExtension: (hits[row].name as NSString).pathExtension) ?? .data
        ))
        let name = NSTextField(labelWithString: title)
        name.font = .systemFont(ofSize: 13)
        name.lineBreakMode = .byTruncatingMiddle
        let folder = NSTextField(labelWithString: detail)
        folder.font = .systemFont(ofSize: 11)
        folder.textColor = .secondaryLabelColor
        folder.lineBreakMode = .byTruncatingHead
        let text = NSStackView(views: [name, folder])
        text.orientation = .vertical
        text.alignment = .leading
        text.spacing = 1
        let row = NSStackView(views: [icon, text])
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(row)
        cell.textField = name
        cell.imageView = icon
        NSLayoutConstraint.activate([
            icon.widthAnchor.constraint(equalToConstant: 28),
            icon.heightAnchor.constraint(equalToConstant: 28),
            row.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 10),
            row.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -10),
            row.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
        ])
        cell.setAccessibilityLabel("\(title), \(detail)")
        return cell
    }

    private func rowLabel(_ row: Int) -> String {
        let (title, detail) = QuickSearch.row(hits[row], showDrive: showDrive)
        return "\(title), \(detail)"
    }

    // MARK: Layout

    private func build() {
        panel.isFloatingPanel = true
        panel.level = .modalPanel
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.delegate = self
        panel.setAccessibilityLabel("Search Agent Drive")

        let background = NSVisualEffectView()
        background.material = .popover
        background.state = .active
        background.wantsLayer = true
        background.layer?.cornerRadius = 12
        background.layer?.masksToBounds = true
        panel.contentView = background

        let glass = NSImageView(image: NSImage(systemSymbolName: "magnifyingglass", accessibilityDescription: nil) ?? NSImage())
        glass.symbolConfiguration = .init(pointSize: 18, weight: .regular)
        glass.contentTintColor = .secondaryLabelColor
        glass.setAccessibilityElement(false)
        field.placeholderString = "Search Agent Drive"
        field.font = .systemFont(ofSize: 22)
        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.usesSingleLineMode = true
        field.cell?.wraps = false
        field.cell?.isScrollable = true
        field.delegate = self
        field.setAccessibilityLabel("Search Agent Drive")

        message.font = .systemFont(ofSize: 13)
        message.textColor = .secondaryLabelColor
        message.lineBreakMode = .byWordWrapping
        message.maximumNumberOfLines = 2

        divider.boxType = .separator

        let column = NSTableColumn(identifier: .init("result"))
        table.addTableColumn(column)
        table.headerView = nil
        table.rowHeight = Self.rowHeight
        table.style = .plain
        table.intercellSpacing = .zero
        table.backgroundColor = .clear
        table.refusesFirstResponder = true
        table.dataSource = self
        table.delegate = self
        table.target = self
        table.doubleAction = #selector(openClicked)
        table.setAccessibilityLabel("Results")
        scroll.documentView = table
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true

        for view in [glass, field, divider, message, scroll] as [NSView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            background.addSubview(view)
        }
        // The panel is only the field's height while empty; the list fills whatever is below it.
        let listBottom = scroll.bottomAnchor.constraint(equalTo: background.bottomAnchor, constant: -6)
        listBottom.priority = .defaultHigh
        field.setContentHuggingPriority(.defaultLow, for: .horizontal)
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        message.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        NSLayoutConstraint.activate([
            listBottom,
            glass.widthAnchor.constraint(equalToConstant: 22),
            glass.leadingAnchor.constraint(equalTo: background.leadingAnchor, constant: 18),
            glass.centerYAnchor.constraint(equalTo: background.topAnchor, constant: Self.fieldHeight / 2),
            field.leadingAnchor.constraint(equalTo: glass.trailingAnchor, constant: 10),
            field.trailingAnchor.constraint(equalTo: background.trailingAnchor, constant: -18),
            field.centerYAnchor.constraint(equalTo: glass.centerYAnchor),
            divider.topAnchor.constraint(equalTo: background.topAnchor, constant: Self.fieldHeight),
            divider.leadingAnchor.constraint(equalTo: background.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: background.trailingAnchor),
            message.topAnchor.constraint(equalTo: divider.bottomAnchor, constant: 10),
            message.leadingAnchor.constraint(equalTo: field.leadingAnchor),
            message.trailingAnchor.constraint(equalTo: field.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: divider.bottomAnchor, constant: 6),
            scroll.leadingAnchor.constraint(equalTo: background.leadingAnchor, constant: 6),
            scroll.trailingAnchor.constraint(equalTo: background.trailingAnchor, constant: -6),
        ])
    }

    private func height() -> CGFloat {
        if !hits.isEmpty { return Self.fieldHeight + 12 + CGFloat(min(hits.count, Self.visibleRows)) * Self.rowHeight + 1 }
        if !message.isHidden { return Self.fieldHeight + 1 + (message.stringValue.count > 70 ? 56 : 38) }
        return Self.fieldHeight
    }

    /// Keeps the top edge still while the list grows or shrinks.
    private func resize() {
        var frame = panel.frame
        let top = frame.maxY
        frame.size.height = height()
        frame.origin.y = top - frame.height
        panel.setFrame(frame, display: true)
    }

    /// Centered, a fifth of the way down the screen with the pointer.
    private func position() {
        let mouse = NSEvent.mouseLocation
        guard let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
        else { return }
        let area = screen.visibleFrame
        let top = area.maxY - area.height * 0.2
        panel.setFrame(NSRect(x: area.midX - Self.width / 2, y: top - height(), width: Self.width, height: height()),
                       display: false)
    }

    private func announce(_ text: String) {
        NSAccessibility.post(element: panel, notification: .announcementRequested, userInfo: [
            .announcement: text, .priority: NSAccessibilityPriorityLevel.high.rawValue,
        ])
    }
}
