import AppKit
import SwiftUI
import WebKit

/// One tab of the Nova browser: the owner's own, or one an agent opened and drives while the owner watches.
@MainActor
final class BrowserTab: ObservableObject, Identifiable {
  let id: String
  /// "you" for the owner's tabs, else the agent's address. Agents only ever act in their own tabs.
  let owner: String
  /// What the tab strip shows for an agent's tab, like "my-app #31 · tester".
  let label: String
  let web: WKWebView
  @Published var title = ""
  @Published var url = ""
  @Published var loading = false
  @Published var canGoBack = false
  @Published var canGoForward = false
  /// An agent's command is running in it right now.
  @Published var driving = false
  var console: [[String: Any]] = []
  var network: [[String: Any]] = []
  fileprivate var watch: [NSKeyValueObservation] = []

  var mine: Bool { owner == BrowserController.you }

  init(id: String, owner: String, label: String, web: WKWebView) {
    self.id = id
    self.owner = owner
    self.label = label
    self.web = web
  }

  fileprivate func keep(_ list: inout [[String: Any]], _ entry: [String: Any]) {
    list.append(entry)
    if list.count > 500 { list.removeFirst(list.count - 500) }
  }
}

struct BrowserError: Error {
  let code: String
  let message: String
}

/// The Nova browser: tabs in a split beside the dashboard, with a website data store of their own, shared with nothing.
/// Agents drive it through the daemon: the app keeps a command stream open to it, runs each command in the agent's
/// own tab and posts the result back. When the app isn't running, those commands fail at once on the daemon's side.
@MainActor
final class BrowserController: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  static let you = "you"
  /// The agent script's own script world: pages share the DOM with it but can't see or change its variables.
  static let world = WKContentWorld.world(name: "nova")
  /// The Nova browser's own cookies and site data: persistent, and apart from Safari, Chrome and the dashboard.
  private static let store = WKWebsiteDataStore(forIdentifier: UUID(uuidString: "5E4F1C9A-0B7D-4C1E-9F3A-6D2B8A7E1C40")!)

  @Published private(set) var tabs: [BrowserTab] = []
  @Published var activeId: String?
  @Published var isOpen = false
  /// The daemon's command stream is open, so agents can drive the browser.
  @Published private(set) var connected = false

  private let content = WKUserContentController()
  private var next = 1
  /// The tab each agent last worked in.
  private var current: [String: String] = [:]
  private var streamTask: Task<Void, Never>?

  var active: BrowserTab? { tabs.first { $0.id == activeId } }

  override init() {
    super.init()
    content.add(self, name: "novaLog")
    loadScripts()
  }

  /// The agent script comes from Nova's own folder, so an update to Nova reaches the browser without rebuilding the app.
  private func loadScripts() {
    content.removeAllUserScripts()
    if let agent = try? String(contentsOf: Paths.root.appendingPathComponent("web/browser-agent.js"), encoding: .utf8) {
      content.addUserScript(WKUserScript(source: agent, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: Self.world))
    }
    content.addUserScript(WKUserScript(source: Self.capture, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
  }

  // ---------- tabs ----------

  @discardableResult
  func newTab(owner: String, label: String, select: Bool = true, configuration: WKWebViewConfiguration? = nil) -> BrowserTab {
    let cfg = configuration ?? {
      let c = WKWebViewConfiguration()
      c.websiteDataStore = Self.store
      c.userContentController = content
      return c
    }()
    let web = WKWebView(frame: .zero, configuration: cfg)
    web.navigationDelegate = self
    web.uiDelegate = self
    web.isInspectable = true
    web.allowsBackForwardNavigationGestures = true
    let tab = BrowserTab(id: "t\(next)", owner: owner, label: label, web: web)
    next += 1
    tab.watch = [
      web.observe(\.title, options: [.new]) { [weak tab] w, _ in Task { @MainActor in tab?.title = w.title ?? "" } },
      web.observe(\.url, options: [.new]) { [weak tab] w, _ in Task { @MainActor in tab?.url = w.url?.absoluteString ?? "" } },
      web.observe(\.isLoading, options: [.new]) { [weak tab] w, _ in Task { @MainActor in tab?.loading = w.isLoading } },
      web.observe(\.canGoBack, options: [.new]) { [weak tab] w, _ in Task { @MainActor in tab?.canGoBack = w.canGoBack } },
      web.observe(\.canGoForward, options: [.new]) { [weak tab] w, _ in Task { @MainActor in tab?.canGoForward = w.canGoForward } },
    ]
    tabs.append(tab)
    if owner != Self.you { current[owner] = tab.id }
    if select { activeId = tab.id; isOpen = true }
    return tab
  }

  func close(_ tab: BrowserTab) {
    tab.web.stopLoading()
    tab.watch.forEach { $0.invalidate() }
    tabs.removeAll { $0.id == tab.id }
    if activeId == tab.id { activeId = tabs.last?.id }
    for (k, v) in current where v == tab.id { current[k] = nil }
  }

  /// The owner opens a page: from the address bar, a right-click on a link, or a link Nova mentioned.
  func open(_ url: URL) {
    let tab = (active?.mine == true && active?.url.isEmpty == true) ? active! : newTab(owner: Self.you, label: "you")
    tab.web.load(URLRequest(url: url))
    activeId = tab.id
    isOpen = true
  }

  func toggle() {
    isOpen.toggle()
    if isOpen && tabs.isEmpty { newTab(owner: Self.you, label: "you") }
  }

  /// What the owner typed in the address bar, as a page to load: a link, a host, or else a search.
  static func address(_ typed: String) -> URL? {
    let t = typed.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !t.isEmpty else { return nil }
    if let u = URL(string: t), let s = u.scheme?.lowercased(), ["http", "https"].contains(s), u.host != nil { return u }
    if !t.contains(" "), t.contains(".") || t.hasPrefix("localhost") {
      let local = t.hasPrefix("localhost") || t.hasPrefix("127.0.0.1")
      return URL(string: (local ? "http://" : "https://") + t)
    }
    var c = URLComponents(string: "https://duckduckgo.com/")!
    c.queryItems = [URLQueryItem(name: "q", value: t)]
    return c.url
  }

  // ---------- the daemon's command stream ----------

  func start() {
    guard streamTask == nil else { return }
    streamTask = Task { [weak self] in await self?.stream() }
  }

  private func stream() async {
    let session = URLSession(configuration: {
      let c = URLSessionConfiguration.default
      c.timeoutIntervalForRequest = 120
      c.timeoutIntervalForResource = 60 * 60 * 24 * 7
      return c
    }())
    while !Task.isCancelled {
      var wait: Duration = .seconds(3)
      if let token = Paths.token {
        var req = URLRequest(url: Paths.base.appending(path: "api/browser/stream"))
        req.setValue(token, forHTTPHeaderField: "x-nova-token")
        do {
          let (bytes, r) = try await session.bytes(for: req)
          if (r as? HTTPURLResponse)?.statusCode == 200 {
            loadScripts()
            connected = true
            for try await line in bytes.lines where line.hasPrefix("data:") {
              guard let data = line.dropFirst(5).data(using: .utf8),
                    let cmd = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
              Task { await self.run(cmd) }
            }
          } else {
            // a Nova without the browser bridge yet: look again now and then
            wait = .seconds(30)
          }
        } catch {}
      }
      connected = false
      try? await Task.sleep(for: wait)
    }
  }

  private func reply(_ id: String, _ body: [String: Any]) async {
    guard let token = Paths.token else { return }
    var req = URLRequest(url: Paths.base.appending(path: "api/browser/result"))
    req.httpMethod = "POST"
    req.setValue(token, forHTTPHeaderField: "x-nova-token")
    req.setValue("application/json", forHTTPHeaderField: "content-type")
    var b = body
    b["id"] = id
    b["tabs"] = tabList()
    req.httpBody = try? JSONSerialization.data(withJSONObject: b)
    _ = try? await URLSession.shared.data(for: req)
  }

  private func tabList() -> [[String: Any]] {
    tabs.map { ["id": $0.id, "owner": $0.owner, "label": $0.label, "url": $0.url, "title": $0.title, "active": $0.id == activeId] }
  }

  private func run(_ cmd: [String: Any]) async {
    let id = cmd["id"] as? String ?? ""
    do {
      let data = try await perform(cmd)
      await reply(id, ["ok": true, "data": data])
    } catch let e as BrowserError {
      await reply(id, ["ok": false, "code": e.code, "message": e.message])
    } catch {
      await reply(id, ["ok": false, "code": "browser_error", "message": error.localizedDescription])
    }
  }

  // ---------- commands ----------

  private func ownTab(_ cmd: [String: Any], owner: String) throws -> BrowserTab {
    guard let id = cmd["tab"] as? String else { throw BrowserError(code: "browser_tab_not_found", message: "say which tab") }
    guard let tab = tabs.first(where: { $0.id == id }) else { throw BrowserError(code: "browser_tab_not_found", message: "there is no tab \(id); list the tabs") }
    guard tab.owner == owner else { throw BrowserError(code: "browser_tab_not_yours", message: "tab \(id) belongs to \(tab.mine ? "the owner" : tab.label); open a tab of your own") }
    return tab
  }

  /// The tab a command acts on: the one it names, else the agent's current one, else a new one for it.
  private func tabFor(_ cmd: [String: Any], owner: String, label: String) throws -> BrowserTab {
    if cmd["tab"] != nil { let t = try ownTab(cmd, owner: owner); current[owner] = t.id; return t }
    if let id = current[owner], let t = tabs.first(where: { $0.id == id }) { return t }
    return newTab(owner: owner, label: label)
  }

  private func perform(_ cmd: [String: Any]) async throws -> [String: Any] {
    let action = cmd["action"] as? String ?? ""
    let owner = cmd["owner"] as? String ?? "agent"
    let label = cmd["label"] as? String ?? owner
    switch action {
    case "open":
      guard let s = cmd["url"] as? String, let u = URL(string: s), ["http", "https"].contains(u.scheme?.lowercased() ?? "") else { throw BrowserError(code: "browser_bad_url", message: "only http and https pages") }
      open(u)
      return ["opened": s]
    case "tab_list":
      return ["tabs": tabList()]
    case "tab_create":
      let tab = newTab(owner: owner, label: label)
      if let s = cmd["url"] as? String { try await go(tab, s) }
      return ["tab": tab.id, "url": tab.url, "title": tab.title]
    case "tab_switch":
      let tab = try ownTab(cmd, owner: owner)
      current[owner] = tab.id
      activeId = tab.id
      return ["tab": tab.id, "url": tab.url, "title": tab.title]
    case "tab_close":
      let tab = try ownTab(cmd, owner: owner)
      close(tab)
      return ["closed": tab.id]
    default: break
    }
    let tab = try tabFor(cmd, owner: owner, label: label)
    tab.driving = true
    defer { tab.driving = false }
    switch action {
    case "goto":
      try await go(tab, cmd["url"] as? String ?? "")
      return page(tab)
    case "back", "forward", "reload":
      if action == "back" { guard tab.web.canGoBack else { throw BrowserError(code: "browser_no_history", message: "there is no page to go back to") }; tab.web.goBack() }
      if action == "forward" { guard tab.web.canGoForward else { throw BrowserError(code: "browser_no_history", message: "there is no page to go forward to") }; tab.web.goForward() }
      if action == "reload" { tab.web.reload() }
      await settle(tab, timeout: 30)
      return page(tab)
    case "snapshot":
      return try await agent(tab, "snapshot", [])
    case "click", "keypress":
      var r = try await agent(tab, action, action == "click" ? [cmd["element"] ?? ""] : [cmd["key"] ?? "Enter"])
      // a click or key that starts loading a page waits for it, so the agent knows to take a new snapshot
      await settle(tab, timeout: 30, grace: 0.4)
      r.merge(page(tab)) { a, _ in a }
      return r
    case "fill":
      return try await agent(tab, "fill", [cmd["element"] ?? "", cmd["value"] ?? ""])
    case "type":
      return try await agent(tab, "type", [cmd["text"] ?? "", cmd["element"] ?? NSNull()])
    case "select":
      return try await agent(tab, "select", [cmd["element"] ?? "", cmd["value"] ?? ""])
    case "hover":
      return try await agent(tab, "hover", [cmd["element"] ?? ""])
    case "scroll":
      return try await agent(tab, "scroll", [cmd["direction"] ?? "down", cmd["amount"] ?? 800])
    case "wait":
      return try await waitFor(tab, cmd)
    case "screenshot":
      return try await screenshot(tab)
    case "console":
      return ["entries": Array(tab.console.suffix(min(200, max(1, cmd["limit"] as? Int ?? 50))))]
    case "network":
      return ["entries": Array(tab.network.suffix(min(200, max(1, cmd["limit"] as? Int ?? 50))))]
    default:
      throw BrowserError(code: "browser_unknown_action", message: "no action \(action)")
    }
  }

  private func page(_ tab: BrowserTab) -> [String: Any] {
    ["tab": tab.id, "url": tab.web.url?.absoluteString ?? "", "title": tab.web.title ?? ""]
  }

  private func go(_ tab: BrowserTab, _ s: String) async throws {
    guard let u = URL(string: s), let scheme = u.scheme?.lowercased(), ["http", "https"].contains(scheme), u.host != nil else {
      throw BrowserError(code: "browser_bad_url", message: "\(s) is not an http or https address")
    }
    tab.web.load(URLRequest(url: u))
    await settle(tab, timeout: 30, grace: 0.2)
  }

  /// Waits for a page load to finish: one under way, or one that starts within `grace` seconds.
  private func settle(_ tab: BrowserTab, timeout: Double, grace: Double = 0) async {
    let start = Date()
    while Date().timeIntervalSince(start) < grace, !tab.web.isLoading { try? await Task.sleep(for: .milliseconds(50)) }
    while tab.web.isLoading, Date().timeIntervalSince(start) < timeout { try? await Task.sleep(for: .milliseconds(100)) }
  }

  /// Calls the agent script in the page, in its own script world.
  private func agent(_ tab: BrowserTab, _ fn: String, _ args: [Any]) async throws -> [String: Any] {
    let body = "const a = globalThis.__novaAgent; if (!a) return { ok: false, code: 'browser_not_ready', message: 'no page is loaded yet, or it is still loading: goto a page, or wait for load' }; return a.\(fn)(...args);"
    let out: Any?
    do { out = try await tab.web.callAsyncJavaScript(body, arguments: ["args": args], in: nil, contentWorld: Self.world) }
    catch { throw BrowserError(code: "browser_script_error", message: error.localizedDescription) }
    guard let r = out as? [String: Any] else { throw BrowserError(code: "browser_not_ready", message: "the page gave no answer; wait for load and try again") }
    if (r["ok"] as? Bool) != true { throw BrowserError(code: r["code"] as? String ?? "browser_error", message: r["message"] as? String ?? "it failed") }
    return r.filter { $0.key != "ok" }
  }

  private func waitFor(_ tab: BrowserTab, _ cmd: [String: Any]) async throws -> [String: Any] {
    let timeout = min(60, max(1, (cmd["timeoutMs"] as? Double ?? 10_000) / 1000))
    let (kind, value): (String, String) = {
      if let t = cmd["text"] as? String { return ("text", t) }
      if let u = cmd["url"] as? String { return ("url", u) }
      if let s = cmd["selector"] as? String { return ("selector", s) }
      return ("load", "")
    }()
    let start = Date()
    while Date().timeIntervalSince(start) < timeout {
      if !(kind == "load" && tab.web.isLoading),
         let r = try? await agent(tab, "present", [kind, value]), (r["met"] as? Bool) == true {
        var out = page(tab)
        out["waitedMs"] = Int(Date().timeIntervalSince(start) * 1000)
        return out
      }
      try? await Task.sleep(for: .milliseconds(250))
    }
    throw BrowserError(code: "browser_wait_timeout", message: kind == "load" ? "the page didn't finish loading in \(Int(timeout)) s" : "no \(kind) \"\(value)\" after \(Int(timeout)) s")
  }

  private func screenshot(_ tab: BrowserTab) async throws -> [String: Any] {
    let image: NSImage = try await withCheckedThrowingContinuation { c in
      tab.web.takeSnapshot(with: nil) { img, err in
        if let img { c.resume(returning: img) } else { c.resume(throwing: BrowserError(code: "browser_screenshot_failed", message: err?.localizedDescription ?? "no image")) }
      }
    }
    // at most 1280 wide, so it stays small enough for an agent to look at
    let scale = min(1, 1280 / max(image.size.width, 1))
    let size = NSSize(width: (image.size.width * scale).rounded(), height: (image.size.height * scale).rounded())
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width), pixelsHigh: Int(size.height), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else {
      throw BrowserError(code: "browser_screenshot_failed", message: "couldn't draw the image")
    }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    image.draw(in: NSRect(origin: .zero, size: size))
    NSGraphicsContext.restoreGraphicsState()
    // JPEG keeps a page to a few hundred KB, small enough for the daemon to take and for an agent to look at
    guard let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.72]) else { throw BrowserError(code: "browser_screenshot_failed", message: "couldn't encode the image") }
    var out = page(tab)
    out["image"] = jpeg.base64EncodedString()
    out["mime"] = "image/jpeg"
    out["width"] = Int(size.width)
    out["height"] = Int(size.height)
    return out
  }

  // ---------- WebKit ----------

  private func tab(for web: WKWebView?) -> BrowserTab? { tabs.first { $0.web === web } }

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
    guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else { return .cancel }
    if ["http", "https", "about", "data", "blob"].contains(scheme) { return .allow }
    // other apps (mail, phone, custom links) open only for the owner's own clicks, never an agent's; local files never
    if tab(for: webView)?.mine == true, scheme != "file" { NSWorkspace.shared.open(url) }
    return .cancel
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
    if navigationResponse.isForMainFrame, let r = navigationResponse.response as? HTTPURLResponse, let t = tab(for: webView) {
      t.keep(&t.network, ["kind": "document", "method": "GET", "url": r.url?.absoluteString ?? "", "status": r.statusCode])
    }
    return .allow
  }

  /// A link that opens a new window opens a new tab for the same owner.
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    let from = tab(for: webView)
    return newTab(owner: from?.owner ?? Self.you, label: from?.label ?? "you", configuration: configuration).web
  }

  func webViewDidClose(_ webView: WKWebView) { if let t = tab(for: webView) { close(t) } }

  // Dialogs: the owner answers their own; in an agent's tab an alert is noted, and a confirm is answered Cancel, so nothing
  // irreversible is agreed to on the owner's behalf.
  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
    guard let t = tab(for: webView), !t.mine else { let a = NSAlert(); a.messageText = message; a.addButton(withTitle: "OK"); a.runModal(); return }
    t.keep(&t.console, ["level": "dialog", "text": "alert: \(message)"])
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
    guard let t = tab(for: webView), !t.mine else {
      let a = NSAlert(); a.messageText = message; a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
      return a.runModal() == .alertFirstButtonReturn
    }
    t.keep(&t.console, ["level": "dialog", "text": "confirm (answered Cancel): \(message)"])
    return false
  }

  func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
    if let t = tab(for: webView), !t.mine { t.keep(&t.console, ["level": "dialog", "text": "prompt (answered Cancel): \(prompt)"]) }
    return nil
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

  /// Console lines and network requests the page reported, kept per tab for the console and network commands.
  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let t = tab(for: message.webView), var e = message.body as? [String: Any], let kind = e["kind"] as? String else { return }
    e["at"] = Int(Date().timeIntervalSince1970 * 1000)
    if kind == "console" { t.keep(&t.console, e) } else if kind == "network" { t.keep(&t.network, e) }
  }

  /// Runs in the page's own world from its first moment: notes console lines, errors, fetches and XHRs.
  private static let capture = """
  (() => {
    const post = (kind, data) => { try { window.webkit.messageHandlers.novaLog.postMessage({ kind, ...data }); } catch {} };
    const str = a => { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return String(a); } };
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const orig = console[level];
      console[level] = function (...args) { post('console', { level, text: args.map(str).join(' ').slice(0, 2000) }); return orig.apply(this, args); };
    }
    addEventListener('error', e => post('console', { level: 'error', text: `${e.message} (${e.filename}:${e.lineno})` }));
    addEventListener('unhandledrejection', e => post('console', { level: 'error', text: `unhandled rejection: ${str(e.reason)}`.slice(0, 2000) }));
    const of = window.fetch;
    if (of) window.fetch = async function (input, init) {
      const url = String(typeof input === 'string' ? input : input && input.url), method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase(), t = Date.now();
      try { const r = await of.apply(this, arguments); post('network', { kind2: 'fetch', method, url, status: r.status, ms: Date.now() - t }); return r; }
      catch (e) { post('network', { kind2: 'fetch', method, url, status: 0, error: String(e), ms: Date.now() - t }); throw e; }
    };
    const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) { this.__nova = { method: String(m).toUpperCase(), url: String(u) }; return oo.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function () {
      const n = this.__nova, t = Date.now();
      if (n) this.addEventListener('loadend', () => post('network', { kind2: 'xhr', method: n.method, url: n.url, status: this.status, ms: Date.now() - t }));
      return os.apply(this, arguments);
    };
  })();
  """
}
