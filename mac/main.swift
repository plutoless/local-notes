import Carbon
import Cocoa
import WebKit

final class Assets: NSObject, WKURLSchemeHandler {
    let root: URL
    let manifest: [String: String]
    init(_ root: URL) {
        self.root = root.resolvingSymlinksInPath()
        self.manifest = (try? Data(contentsOf: root.appendingPathComponent("asset-manifest.json")))
            .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: String] } ?? [:]
    }
    func resource(_ url: URL) -> (Data, String)? {
        guard url.scheme == "notes", url.host == "local", url.user == nil,
              url.password == nil, url.port == nil, url.query == nil, url.fragment == nil,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              !parts.percentEncodedPath.contains("%"), url.path.hasPrefix("/") else { return nil }
        let path = String(url.path.dropFirst())
        guard !path.isEmpty, path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
            $0.range(of: "^[A-Za-z0-9_-][A-Za-z0-9_.-]*$", options: .regularExpression) != nil && $0 != ".."
        }), let mime = manifest[path],
            ["text/javascript", "text/css", "text/html", "font/woff", "font/woff2", "image/png", "image/svg+xml"].contains(mime) else { return nil }
        let file = root.appendingPathComponent(path)
        guard file.resolvingSymlinksInPath().path == file.path,
              file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) else { return nil }
        return (data, mime)
    }
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, let (data, mime) = resource(url) else {
            task.didFailWithError(NSError(domain: "assets", code: 404)); return
        }
        task.didReceive(URLResponse(url: url, mimeType: mime, expectedContentLength: data.count, textEncodingName: mime.hasPrefix("text/") ? "utf-8" : nil))
        task.didReceive(data); task.didFinish()
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}
func failure(_ message: String) -> NSError { NSError(domain: "LocalNotes", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
// Keep the panel alive while hidden. Its WebView shares private website storage
// with the drawer, but never shares an editable draft or a bridge reply.
final class QuickCapture: NSObject, NSWindowDelegate {
    unowned let app: App
    let panel: NSPanel
    let web: WKWebView
    private var shortcut: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private var previous: NSRunningApplication?
    private var token: String?
    // A hidden panel still owns its draft. Only a shortcut requests presentation.
    private var wantsPanel = false
    private var ready = false
    private var transferring = false
    private let hotKeyID = EventHotKeyID(signature: 0x4C4E5143, id: 1) // LNQC

    init(_ app: App) {
        self.app = app
        web = app.makeWebView()
        panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 520, height: 480),
                        styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        super.init()
        panel.title = "随手记"
        panel.contentMinSize = NSSize(width: 380, height: 350)
        panel.contentView = web
        panel.delegate = self
        panel.isReleasedWhenClosed = false
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        panel.center()
        web.load(URLRequest(url: URL(string: "notes://local/capture.html")!))
    }

    func register() -> Bool {
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let target = GetApplicationEventTarget()
        let status = InstallEventHandler(target, { _, event, data in
            guard let data, let event else { return OSStatus(eventNotHandledErr) }
            let owner = Unmanaged<QuickCapture>.fromOpaque(data).takeUnretainedValue()
            var id = EventHotKeyID()
            guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                    nil, MemoryLayout<EventHotKeyID>.size, nil, &id) == noErr,
                  id.signature == owner.hotKeyID.signature, id.id == owner.hotKeyID.id else { return OSStatus(eventNotHandledErr) }
            owner.show()
            return noErr
        }, 1, &spec, Unmanaged.passUnretained(self).toOpaque(), &handler)
        guard status == noErr else { return false }
        return RegisterEventHotKey(UInt32(kVK_ANSI_N), UInt32(controlKey | optionKey | cmdKey),
                                   hotKeyID, target, UInt32(kEventHotKeyExclusive), &shortcut) == noErr
    }

    func unregister() {
        if let shortcut { UnregisterEventHotKey(shortcut) }
        if let handler { RemoveEventHandler(handler) }
    }

    func loaded() {
        ready = true
        if wantsPanel, let token { present(token) }
    }

    func reload() {
        ready = false
        // Never leave a visible window accepting input into a dead document.
        if panel.isVisible { hide(restore: false) }
        token = wantsPanel ? UUID().uuidString : nil
        web.reload()
    }

    func show() {
        guard !transferring, !app.terminationPending, app.leaveToken == nil, app.window.attachedSheet == nil else { return }
        if panel.isKeyWindow {
            web.evaluateJavaScript("window.focusCapture()", completionHandler: nil)
            return
        }
        let origin = NSWorkspace.shared.frontmostApplication
        transferring = true
        app.web.evaluateJavaScript("window.releaseQuickCapture()") { result, _ in
            self.transferring = false
            guard result as? Bool == true, !self.app.terminationPending, self.app.leaveToken == nil else {
                NSSound.beep()
                return
            }
            self.wantsPanel = true
            self.previous = origin
            let token = UUID().uuidString
            self.token = token
            if self.ready { self.present(token) }
        }
    }

    private func present(_ token: String) {
        web.callAsyncJavaScript("return await window.presentCapture(token)", arguments: ["token":token], in: nil, in: .page) { result in
            guard self.token == token, self.wantsPanel, !self.transferring, !self.app.terminationPending else { return }
            guard case .success(let focused) = result, focused as? Bool == true else {
                self.hide(restore: false)
                NSSound.beep()
                return
            }
            // A slow workspace read must not reclaim focus after the writer switches apps.
            if let previous = self.previous, !previous.isActive {
                self.hide(restore: false)
                return
            }
            NSApp.activate(ignoringOtherApps: true)
            self.panel.makeFirstResponder(self.web)
            self.panel.makeKeyAndOrderFront(nil)
        }
    }

    func windowDidResignKey(_ notification: Notification) { hide(restore: false) }
    func windowShouldClose(_ sender: NSWindow) -> Bool { hide(restore: true); return false }

    private func hide(restore: Bool) {
        wantsPanel = false
        let origin = previous
        previous = nil
        let returnFocus = restore && panel.isKeyWindow && NSApp.isActive
        if panel.isVisible { panel.orderOut(nil) }
        if returnFocus, let origin, !origin.isTerminated {
            if origin.processIdentifier == getpid() {
                if app.window.isVisible { app.window.makeKeyAndOrderFront(nil) }
            } else {
                if #available(macOS 14, *) { NSApp.yieldActivation(to: origin) }
                origin.activate(options: [])
            }
        }
    }

    // A drawer take-over, workspace switch or quit must not strand input that
    // could not be persisted. The panel retains ownership until it can yield.
    func release(_ completion: @escaping (Bool) -> Void) {
        guard !transferring else { completion(false); return }
        guard token != nil else { completion(true); return }
        transferring = true
        web.evaluateJavaScript("window.releaseCapture()") { result, _ in
            self.transferring = false
            let released = result as? Bool == true
            if released {
                self.token = nil
                self.hide(restore: false)
            } else {
                NSSound.beep()
            }
            completion(released)
        }
    }

    func complete(_ request: [String: Any]) {
        guard let token, token == request["token"] as? String else { return }
        if request["cmd"] as? String == "captureSaved" {
            guard let workspace = request["workspaceId"] as? String, let path = request["path"] as? String else { return }
            app.web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('reference-change', {detail:{workspaceId, path}}))",
                                        arguments: ["workspaceId":workspace, "path":path], in: nil, in: .page, completionHandler: nil)
            if request["dismiss"] as? Bool != true { return }
            self.token = nil
        }
        hide(restore: true)
    }
}

final class App: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    var window: NSWindow!; var web: WKWebView!; var root: URL!; var support: URL!
    let fm = FileManager.default
    var watch: DispatchSourceFileSystemObject?
    func observeRoot() {
        watch?.cancel()
        let descriptor = open(root.path, O_EVTONLY)
        guard descriptor >= 0 else { return }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: [.write, .rename, .delete], queue: .main)
        source.setEventHandler { [weak self] in self?.web.evaluateJavaScript("window.dispatchEvent(new Event('reference-change'))", completionHandler: nil) }
        source.setCancelHandler { close(descriptor) }; watch = source; source.resume()
    }
    lazy var ai = AIService(support)
    let worker = DispatchQueue(label: "dev.localnotes.storage", qos: .userInitiated)
    let meaningWorker = DispatchQueue(label: "dev.localnotes.meaning", qos: .utility)
    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            // Explicit test roots keep interaction checks away from the user's notes and preferences.
            if let testRoot = ProcessInfo.processInfo.environment["LOCAL_NOTES_TEST_ROOT"],
               let testPrivate = ProcessInfo.processInfo.environment["LOCAL_NOTES_TEST_PRIVATE"] {
                root = URL(fileURLWithPath: testRoot); support = URL(fileURLWithPath: testPrivate)
                try fm.createDirectory(at: support, withIntermediateDirectories: true)
            } else {
                support = try fm.url(for:.applicationSupportDirectory,in:.userDomainMask,appropriateFor:nil,create:true).appendingPathComponent("LocalNotes")
                try fm.createDirectory(at:support,withIntermediateDirectories:true)
                let sample = support.appendingPathComponent("Sample")
                if !fm.fileExists(atPath:sample.path) { try fm.copyItem(at:Bundle.main.resourceURL!.appendingPathComponent("sample"),to:sample) }
                root = UserDefaults.standard.string(forKey:"root").map { URL(fileURLWithPath:$0) } ?? sample
            }
        } catch { fatalError(error.localizedDescription) }
        web = makeWebView(reader: true)
        window = NSWindow(contentRect:NSRect(x:0,y:0,width:1180,height:800),styleMask:[.titled,.closable,.miniaturizable,.resizable],backing:.buffered,defer:false)
        window.isReleasedWhenClosed = false
        window.title="拾记 · Local Notes"; window.minSize=NSSize(width:380,height:580); window.contentView=web; window.delegate=self; window.center(); window.makeKeyAndOrderFront(nil)
        let menu = NSMenu(); let item=NSMenuItem(); menu.addItem(item); let submenu=NSMenu(); submenu.addItem(withTitle:"退出拾记", action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q"); item.submenu=submenu
        let edit=NSMenuItem();menu.addItem(edit);let em=NSMenu(title:"编辑");edit.submenu=em
        for (title,action,key) in [("撤销","undo:","z"),("剪切","cut:","x"),("复制","copy:","c"),("粘贴","paste:","v"),("全选","selectAll:","a")] { em.addItem(withTitle:title,action:Selector(action),keyEquivalent:key) }
        capture = QuickCapture(self)
        let captureItem = submenu.insertItem(withTitle:"随手记", action:#selector(showCapture), keyEquivalent:"n", at:0)
        captureItem.target = self
        captureItem.keyEquivalentModifierMask = [.control, .option, .command]
        if !capture.register() { captureItem.title = "随手记（全局快捷键不可用）" }
        submenu.insertItem(.separator(), at:1)
        NSApp.mainMenu=menu; NSApp.activate(ignoringOtherApps:true)
        observeRoot()
        web.load(URLRequest(url:URL(string:"notes://local/index.html")!))
    }
    var capture: QuickCapture!
    @objc func showCapture() { capture.show() }
    func makeWebView(reader: Bool = false) -> WKWebView {
        // Browse controls participate in Tab navigation independently of Safari preferences.
        let config = WKWebViewConfiguration(); config.preferences.tabFocusesLinks = true; config.userContentController.add(self,name:"notes")
        if reader {
            // Keep the handler out of the page's JavaScript world. Scripted
            // clicks and redirects must never launch a browser.
            let clicks = WKUserScript(source: """
                document.addEventListener('click', event => {
                    const link = event.target.closest?.('#reading a[href]');
                    if (!event.isTrusted || event.defaultPrevented || !link ||
                        !['http:', 'https:'].includes(link.protocol)) return;
                    event.preventDefault();
                    window.webkit.messageHandlers.openWebLink.postMessage(link.href);
                });
                """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient)
            config.userContentController.addUserScript(clicks)
            config.userContentController.add(self, contentWorld: .defaultClient, name: "openWebLink")
        }
        config.setURLSchemeHandler(Assets(Bundle.main.resourceURL!.appendingPathComponent("web")),forURLScheme:"notes")
        let web = WKWebView(frame:.zero,configuration:config); web.navigationDelegate=self; web.uiDelegate=self
        return web
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication)->Bool {false}
    func applicationWillTerminate(_ notification: Notification) { capture.unregister() }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        // The application-wide flag also counts the Quick Capture panel.
        // Only a hidden main window may leave its current route on reopen.
        if !window.isVisible && !window.isMiniaturized && !sender.isHidden &&
            leaveToken == nil && !terminationPending && !allowTermination {
            web.evaluateJavaScript("void window.reopenMainWindow?.()", completionHandler: nil)
        }
        window.makeKeyAndOrderFront(nil)
        return false
    }
    var leaveToken: String?
    var terminationPending = false
    var allowTermination = false
    func requestLeave() {
        guard leaveToken == nil else { return }
        let token = UUID().uuidString; leaveToken = token
        web.evaluateJavaScript("window.requestNativeLeave('\(token)')") { _, error in
            guard self.leaveToken == token, error != nil else { return }
            // The page could not answer. Do not pretend its draft was discarded.
            let alert = NSAlert(); alert.messageText = "离开请求未完成"
            alert.informativeText = "无法确认当前编辑的保存状态。可继续编辑，或关闭并保留本机草稿，稍后重新打开核对。"
            alert.addButton(withTitle: "继续编辑"); alert.addButton(withTitle: "关闭并保留草稿")
            self.finishLeave(token, alert.runModal() == .alertSecondButtonReturn)
        }
    }
    func finishLeave(_ token: String, _ allowed: Bool) {
        guard leaveToken == token else { return }
        leaveToken = nil
        if terminationPending {
            terminationPending = false; allowTermination = allowed
            NSApp.reply(toApplicationShouldTerminate: allowed)
        } else if allowed { window.orderOut(nil) }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === capture.web { capture.loaded() }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === capture.web { capture.reload(); return }
        guard let token = leaveToken else { webView.reload(); return }
        let alert = NSAlert(); alert.messageText = "编辑页面已停止响应"
        alert.informativeText = "无法确认最后一次保存。可重新载入并恢复草稿，或关闭并保留草稿，稍后核对已保存版本。"
        alert.addButton(withTitle: "重新载入"); alert.addButton(withTitle: "关闭并保留草稿")
        let close = alert.runModal() == .alertSecondButtonReturn
        finishLeave(token, close)
        if !close { webView.reload() }
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool { requestLeave(); return false }
    func applicationShouldTerminate(_ sender:NSApplication)->NSApplication.TerminateReply {
        if allowTermination { return .terminateNow }
        if terminationPending { return .terminateLater }
        terminationPending = true
        capture.release { released in
            guard released else {
                self.terminationPending = false
                DispatchQueue.main.async { NSApp.reply(toApplicationShouldTerminate: false) }
                return
            }
            self.web.evaluateJavaScript("window.hasUnsavedChanges?.()") { dirty, _ in
                if dirty as? Bool == true { self.window.makeKeyAndOrderFront(nil) }
                self.requestLeave()
            }
        }
        return .terminateLater
    }
    func webView(_ webView:WKWebView,decidePolicyFor navigationAction:WKNavigationAction,decisionHandler:@escaping(WKNavigationActionPolicy)->Void){decisionHandler(navigationAction.request.url?.scheme == "notes" && navigationAction.request.url?.host == "local" ? .allow : .cancel)}
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert(); alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24)); field.stringValue = defaultText ?? ""
        alert.accessoryView = field; alert.addButton(withTitle: "确定"); alert.addButton(withTitle: "取消")
        completionHandler(alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil)
    }
    func resolved(_ path:String, allowMissing:Bool=false)throws->URL {
        let parts=path.split(separator:"/",omittingEmptySubsequences:false)
        guard !path.hasPrefix("/"),!path.contains("\\"),path.lowercased().hasSuffix(".md"),parts.allSatisfy({!$0.isEmpty && !$0.hasPrefix(".") && !["credentials", "localnotesdata"].contains($0.lowercased())}) else {throw failure("无效的笔记路径")}
        let base=root.resolvingSymlinksInPath();let url=base.appendingPathComponent(path).resolvingSymlinksInPath()
        guard url.path.hasPrefix(base.path+"/") else {throw failure("路径超出笔记目录")}
        var cursor=base
        for part in parts {cursor.appendPathComponent(String(part));if (try? cursor.resourceValues(forKeys:[.isSymbolicLinkKey]).isSymbolicLink)==true {throw failure("不支持符号链接")}}
        return url
    }
    func snapshot(_ path:String,_ text:String)throws {
        let dir=support.appendingPathComponent("History");try fm.createDirectory(at:dir,withIntermediateDirectories:true)
        let name=UUID().uuidString+".md";try text.write(to:dir.appendingPathComponent(name),atomically:true,encoding:.utf8)
        // History is app-local, never synchronized. Keep latest 200 snapshots.
        let files=try fm.contentsOfDirectory(at:dir,includingPropertiesForKeys:[.contentModificationDateKey]).sorted { ((try? $0.resourceValues(forKeys:[.contentModificationDateKey]).contentModificationDate) ?? .distantPast) > ((try? $1.resourceValues(forKeys:[.contentModificationDateKey]).contentModificationDate) ?? .distantPast) }
        for file in files.dropFirst(200){try? fm.removeItem(at:file)}
    }
    // Present the sheet on the main thread. Storage and approved fragments keep
    // using the current root until the selected URL commits on the storage queue.
    func chooseWorkspace(_ reply: @escaping ([String: Any]) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.message = "选择专用笔记目录（请勿选择包含密钥的上层目录）"
        panel.prompt = "选择目录"
        panel.title = "选择笔记目录"
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let selected = panel.url else { reply(["cancelled": true]); return }
            self.worker.async {
                do { reply(try self.commitWorkspace(selected)) }
                catch { reply(["error": error.localizedDescription]) }
            }
        }
    }
    func commitWorkspace(_ selected: URL) throws -> [String: Any] {
        guard selected.lastPathComponent.lowercased() != "credentials" else { throw failure("不能将 Credentials 作为笔记目录") }
        let next = try ActionStorage(root: selected, privateRoot: support).workspace()
        let previous = try? ActionStorage(root: root, privateRoot: support).workspace()
        if next == previous { return ["unchanged": true] }
        ai.cancel()
        root = selected
        observeRoot()
        UserDefaults.standard.set(selected.path, forKey: "root")
        return [:]
    }
    private let captureStorage: Set<String> = ["captureStage", "capturePreview", "captureDiscard", "captureCreate", "captureVerify", "captureCarry"]
    func run(_ req:[String:Any])throws->[String:Any] {
        let cmd=req["cmd"] as? String ?? "";let path=req["path"] as? String ?? ""
        if cmd == "aiSettings" || cmd == "aiConfigure" { return try ai.configure(req) }
        if captureStorage.contains(cmd) || cmd == "workspace" || cmd.hasPrefix("action") || cmd == "attachmentImport" || cmd == "attachmentRead" { return try ActionStorage(root: root, privateRoot: support).run(req) }
        guard req["workspaceId"] as? String == (try ActionStorage(root: root, privateRoot: support).workspace()) else { throw failure("Workspace changed; reopen the note") }
        if cmd == "aiCancel" { ai.cancel(); return [:] }
        if cmd.hasPrefix("reference") { return try ReferenceIndex(privateRoot: support, workspaceId: req["workspaceId"] as! String).run(req) }
        switch cmd {
        case "list", "metadata":
            return try referenceMetadata(root)
        case "attachmentOpen":
            let file = req["file"] as? String ?? ""
            let url = try ActionStorage(root: root, privateRoot: support).attachmentForOpening(file)
            guard DispatchQueue.main.sync(execute: { NSWorkspace.shared.open(url) }) else { throw failure("打不开附件。") }
            return [:]
        case "clipboardWrite":
            NSPasteboard.general.clearContents()
            guard NSPasteboard.general.setString(req["text"] as? String ?? "", forType: .string) else { throw failure("Clipboard write failed") }
            return [:]
        case "read":
            do { return ["text": try String(contentsOf: resolved(path), encoding: .utf8)] }
            catch let error as CocoaError where error.code == .fileReadNoSuchFile {
                return ["error": error.localizedDescription, "code": "ENOENT"]
            }
        case "create":
            let url=try resolved(path);guard !fm.fileExists(atPath:url.path) else{throw failure("目标文件已存在")}
            try fm.createDirectory(at:url.deletingLastPathComponent(),withIntermediateDirectories:true)
            try Data((req["text"] as? String ?? "").utf8).write(to:url,options:.withoutOverwriting);return [:]
        case "save", "move":
            let url=try resolved(path);let old=try String(contentsOf:url,encoding:.utf8)
            guard old == req["expected"] as? String else {throw failure("CONFLICT: 文件已被外部修改")}
            try snapshot(path,old)
            if cmd == "move" {
                let destination = req["target"] as? String ?? ""
                let target = try resolved(destination)
                try moveNote(from: url, to: target, expected: old, fromDepth: path.split(separator: "/").count - 1, toDepth: destination.split(separator: "/").count - 1)
            }
            else {guard try String(contentsOf:url,encoding:.utf8)==old else{throw failure("CONFLICT")};try (req["text"] as? String ?? "").write(to:url,atomically:true,encoding:.utf8)}
            return [:]
        default:throw failure("未知操作")
        }
    }
    func userContentController(_ controller:WKUserContentController,didReceive message:WKScriptMessage){
        if message.name == "openWebLink" {
            guard message.webView === web, message.frameInfo.isMainFrame,
                  message.frameInfo.request.url?.absoluteString == "notes://local/index.html",
                  let text = message.body as? String, let url = URL(string: text),
                  ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
                  url.host?.isEmpty == false, url.user == nil, url.password == nil else { return }
            NSWorkspace.shared.open(url)
            return
        }
        guard message.frameInfo.isMainFrame,let str=message.body as? String,let data=str.data(using:.utf8),let req=(try? JSONSerialization.jsonObject(with:data)) as? [String:Any],let id=req["id"] as? Int else{return}
        guard let sender = message.webView, let command = req["cmd"] as? String else { return }
        let fromCapture = sender === capture.web
        guard sender === web || (fromCapture && (captureStorage.contains(command) || ["workspace","read","create","hideCapture","captureSaved"].contains(command))) else { return }
        if req["cmd"] as? String == "leaveResult", let token = req["token"] as? String {
            finishLeave(token, req["allowed"] as? Bool ?? false)
            web.evaluateJavaScript("window.nativeReply(\(id),{})", completionHandler: nil); return
        }
        let reply: ([String: Any]) -> Void = { result in
            if let data = try? JSONSerialization.data(withJSONObject: result), let json = String(data: data, encoding: .utf8) {
                DispatchQueue.main.async { sender.evaluateJavaScript("window.nativeReply(\(id),\(json))", completionHandler: nil) }
            }
        }
        if fromCapture && (command == "captureSaved" || command == "hideCapture") {
            capture.complete(req)
            reply([:])
            return
        }
        if command == "choose" || command == "takeCapture" {
            capture.release { released in
                guard released else { reply(["error": "请先完成随手记保存。"]); return }
                if command == "choose" { self.chooseWorkspace(reply) }
                else { reply([:]) }
            }
            return
        }
        if req["cmd"] as? String == "aiAnalyze" {
            worker.async {
                do {
                    let active = try ActionStorage(root: self.root, privateRoot: self.support).workspace()
                    guard active == req["workspaceId"] as? String else { throw failure("Workspace changed") }
                    self.ai.analyze(req, completion: reply)
                } catch { reply(["error": error.localizedDescription]) }
            }
            return
        }
        if req["cmd"] as? String == "meaningSearch" {
            worker.async {
                let workspace = try? ActionStorage(root: self.root, privateRoot: self.support).workspace()
                let privateRoot = self.support!
                self.meaningWorker.async {
                    let result: [String: Any]
                    if let workspace, workspace == req["workspaceId"] as? String {
                        do { result = try runMeaningSearch(req, privateRoot: privateRoot, workspaceId: workspace) }
                        catch { result = ["error": error.localizedDescription] }
                    } else { result = ["error": "Workspace changed"] }
                    reply(result)
                }
            }
            return
        }
        let perform = {
            do { reply(try self.run(req)) }
            catch { reply(["error": error.localizedDescription]) }
        }
        if req["cmd"] as? String == "clipboardWrite" { worker.async { DispatchQueue.main.sync(execute: perform) } }
        else { worker.async(execute: perform) }
    }
}
let app=NSApplication.shared;let delegate=App();app.delegate=delegate;app.setActivationPolicy(.regular);app.run()
