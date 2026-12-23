import AppKit
import CryptoKit
@preconcurrency import LocalAuthentication

let limit = 4096

struct Request: Decodable {
    let title, owner, author, original, account, chat, mid, expires, nonce: String
    let seconds: Double
}

struct Answer: Encodable {
    let text, proof: String
}

func clean(_ raw: String) -> String {
    var text = raw.replacingOccurrences(of: "\r\n", with: "\n")
    for mark in ["\r", "\u{2028}", "\u{2029}"] {
        text = text.replacingOccurrences(of: mark, with: "\n", options: .literal)
    }
    let kept = text.unicodeScalars.filter { scalar in
        if ["\n", "\t", "\u{200C}", "\u{200D}"].contains(scalar) { return true }
        let kind = scalar.properties.generalCategory
        return kind != .control && kind != .format
    }
    return String(String.UnicodeScalarView(kept)).trimmingCharacters(in: .whitespacesAndNewlines)
}

@MainActor
final class Composer: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextViewDelegate {
    let request: Request
    let deadline: Date
    let editor = NSTextView()
    let counter = NSTextField(labelWithString: "")
    var window: NSWindow!
    var next: NSButton!
    var confirm: NSButton?
    var context: LAContext?
    var shown = ""
    var keys: Any?

    init(_ request: Request) {
        self.request = request
        deadline = Date().addingTimeInterval(request.seconds)
    }

    func quit(_ code: Int32) -> Never {
        context?.invalidate()
        exit(code)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 560),
                          styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "Workflow - ответ в Telegram"
        window.isRestorable = false
        window.isReleasedWhenClosed = false
        window.sharingType = .none
        window.contentMinSize = NSSize(width: 480, height: 420)
        window.delegate = self
        prepare(editor)
        editor.isEditable = true
        editor.allowsUndo = true
        editor.delegate = self
        next = button("Просмотр", #selector(review))
        compose()
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                if let self, Date() >= self.deadline { self.quit(6) }
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if event.keyCode == 53, let self, self.confirm != nil { self.quit(6) }
            return event
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply { quit(6) }
    func windowShouldClose(_ sender: NSWindow) -> Bool { quit(6) }
    func textDidChange(_ notification: Notification) { count() }

    func prepare(_ view: NSTextView) {
        view.isRichText = false
        view.importsGraphics = false
        view.font = .systemFont(ofSize: 14)
        view.textContainerInset = NSSize(width: 6, height: 8)
        view.autoresizingMask = [.width]
        view.isVerticallyResizable = true
        view.textContainer?.widthTracksTextView = true
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isAutomaticTextReplacementEnabled = false
        view.isAutomaticSpellingCorrectionEnabled = false
        view.isAutomaticTextCompletionEnabled = false
        view.isAutomaticLinkDetectionEnabled = false
        view.isAutomaticDataDetectionEnabled = false
        view.isContinuousSpellCheckingEnabled = false
        view.isGrammarCheckingEnabled = false
        view.usesFindBar = false
        if #available(macOS 15.0, *) { view.writingToolsBehavior = .none }
    }

    func scroll(_ view: NSTextView, height: CGFloat) -> NSScrollView {
        let area = NSScrollView()
        area.hasVerticalScroller = true
        area.borderType = .bezelBorder
        area.documentView = view
        area.heightAnchor.constraint(greaterThanOrEqualToConstant: height).isActive = true
        return area
    }

    func reading(_ text: String) -> NSTextView {
        let view = NSTextView()
        prepare(view)
        view.string = text
        view.isEditable = false
        return view
    }

    func label(_ text: String) -> NSTextField {
        let field = NSTextField(wrappingLabelWithString: text)
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return field
    }

    func button(_ title: String, _ action: Selector) -> NSButton {
        NSButton(title: title, target: self, action: action)
    }

    func show(_ views: [NSView], _ buttons: [NSView]) {
        let row = NSStackView(views: buttons)
        let stack = NSStackView(views: views + [row])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
        for view in views {
            view.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -32).isActive = true
        }
        window.contentView = stack
    }

    var target: String {
        "Чат: \(request.title) [\(request.chat)]\nОт имени: \(request.owner) [\(request.account)]"
    }

    func compose() {
        confirm = nil
        context?.invalidate()
        context = nil
        show([label(target), label("Ответ на сообщение \(request.mid), \(request.author):"),
              scroll(reading(request.original), height: 90), label("Ваш ответ:"),
              scroll(editor, height: 160), counter],
             [button("Отмена", #selector(cancel)), next])
        count()
        window.makeFirstResponder(editor)
    }

    func count() {
        let size = clean(editor.string).utf16.count
        counter.stringValue = "\(size) из \(limit)"
        next.isEnabled = size > 0 && size <= limit
    }

    @objc func cancel() { quit(6) }
    @objc func back() { compose() }

    @objc func review() {
        let text = clean(editor.string)
        guard !text.isEmpty, text.utf16.count <= limit else { return }
        shown = text
        let stop = button("Отмена", #selector(cancel))
        stop.keyEquivalent = "\r"
        let send = button("Отправить...", #selector(authorize))
        confirm = send
        show([label(target), label("Ответ на сообщение \(request.mid), \(request.author):"),
              scroll(reading(request.original), height: 90), label("Будет отправлен этот текст:"),
              scroll(reading(text), height: 200)],
             [stop, button("Назад", #selector(back)), send])
        window.makeFirstResponder(stop)
    }

    @objc func authorize() {
        guard context == nil, confirm != nil else { return }
        let text = shown
        let attempt = LAContext()
        attempt.touchIDAuthenticationAllowableReuseDuration = 0
        guard attempt.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { quit(1) }
        context = attempt
        confirm?.isEnabled = false
        attempt.evaluatePolicy(.deviceOwnerAuthentication,
                               localizedReason: "отправить ответ в чат \(request.title)") { allowed, _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self.finish(attempt, allowed, text) }
            }
        }
    }

    func finish(_ attempt: LAContext, _ allowed: Bool, _ text: String) {
        guard context === attempt else { return }
        context = nil
        guard allowed, confirm != nil else {
            confirm?.isEnabled = true
            return
        }
        guard Date() < deadline else { quit(6) }
        let parts = [request.nonce, request.account, request.chat, request.mid, request.expires, text]
        let digest = SHA256.hash(data: Data(parts.joined(separator: "\n").utf8))
        let proof = digest.map { String(format: "%02x", $0) }.joined()
        guard let data = try? JSONEncoder().encode(Answer(text: text, proof: proof)),
              (try? FileHandle.standardOutput.write(contentsOf: data)) != nil else { quit(1) }
        quit(0)
    }
}

@MainActor
func menu() -> NSMenu {
    let bar = NSMenu()
    let app = NSMenuItem()
    app.submenu = NSMenu()
    app.submenu?.addItem(withTitle: "Отменить ответ", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    let edit = NSMenuItem()
    let items = NSMenu(title: "Правка")
    items.addItem(withTitle: "Отменить", action: Selector(("undo:")), keyEquivalent: "z")
    items.addItem(withTitle: "Повторить", action: Selector(("redo:")), keyEquivalent: "Z")
    items.addItem(withTitle: "Вырезать", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    items.addItem(withTitle: "Копировать", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    items.addItem(withTitle: "Вставить", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    items.addItem(withTitle: "Выбрать все", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    edit.submenu = items
    bar.addItem(app)
    bar.addItem(edit)
    return bar
}

signal(SIGPIPE, SIG_IGN)
guard let line = readLine(), let request = try? JSONDecoder().decode(Request.self, from: Data(line.utf8)) else { exit(1) }

// The parent keeps stdin open while it lives.
Thread.detachNewThread {
    while readLine() != nil {}
    exit(6)
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.mainMenu = menu()
    let composer = Composer(request)
    app.delegate = composer
    withExtendedLifetime(composer) { app.run() }
}
exit(6)
