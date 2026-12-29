import AppKit
import SwiftUI
import WebKit

/// The dashboard's web view, with "Open in Nova Browser" in the right-click menu of links.
final class DashboardWebView: WKWebView {
  /// The link under the pointer, as the page reported it.
  var contextLink: URL?
  var openInNovaBrowser: ((URL) -> Void)?

  override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
    super.willOpenMenu(menu, with: event)
    guard let url = contextLink, ["http", "https"].contains(url.scheme?.lowercased() ?? ""), openInNovaBrowser != nil else { return }
    let item = NSMenuItem(title: "Open in Nova Browser", action: #selector(openContextLink), keyEquivalent: "")
    item.target = self
    let after = menu.items.firstIndex { $0.identifier?.rawValue == "WKMenuItemIdentifierOpenLink" }
    menu.insertItem(item, at: after.map { $0 + 1 } ?? 0)
  }

  @objc private func openContextLink() { if let u = contextLink { openInNovaBrowser?(u) } }
}

/// The control center itself, in a WKWebView that lives as long as the app so closing the window keeps its state.
@MainActor
final class WebController: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  let web: DashboardWebView
  @Published private(set) var loaded = false
  private var pendingView: String?
  private var retry: Task<Void, Never>?
  /// Opens a page in the Nova browser: from the right-click menu, or a link the dashboard offers to open there.
  var openInNovaBrowser: ((URL) -> Void)? { didSet { web.openInNovaBrowser = openInNovaBrowser } }
  /// Its own script world, so the dashboard's scripts can't see what it notes.
  private static let linkWorld = WKContentWorld.world(name: "nova-links")

  override init() {
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .default()
    // the link under the pointer, for the right-click menu
    cfg.userContentController.addUserScript(WKUserScript(source: """
      const note = e => { const a = e.target && e.target.closest ? e.target.closest('a[href]') : null; window.webkit.messageHandlers.novaLink.postMessage(a ? a.href : ''); };
      addEventListener('mouseover', note, true);
      addEventListener('contextmenu', note, true);
      """, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: Self.linkWorld))
    web = DashboardWebView(frame: .zero, configuration: cfg)
    super.init()
    cfg.userContentController.add(self, contentWorld: Self.linkWorld, name: "novaLink")
    // the dashboard's own "Open in Nova browser" buttons
    cfg.userContentController.add(self, name: "novaBrowser")
    web.navigationDelegate = self
    web.uiDelegate = self
    web.setValue(false, forKey: "drawsBackground")
    web.isInspectable = true
  }

  func loadIfNeeded() { if !loaded { load() } }
  /// Nova serves the control center, which carries its token, only to a request that sends the token: this one.
  func load() {
    var req = URLRequest(url: Paths.base)
    if let token = Paths.token { req.setValue(token, forHTTPHeaderField: "x-nova-token") }
    web.load(req)
  }
  func reload() { load() }

  /// Shows one of the control center's views: overview, talk, needs, jobs, mail, projects, activity, settings.
  func go(_ view: String) {
    guard AppViews.all.contains(where: { $0.id == view }) else { return }
    guard loaded else { pendingView = view; return }
    web.evaluateJavaScript("window.__nova && window.__nova.go('\(view)')")
  }

  // Links to anything but Nova itself (pull requests, the sign-in page) open in the browser.
  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
    guard let url = navigationAction.request.url else { return .cancel }
    // a reload or a step back to the control center that comes without the token would get the locked page: load it with the token
    if [.reload, .backForward].contains(navigationAction.navigationType), navigationAction.targetFrame?.isMainFrame == true,
       url.host == Paths.base.host, url.port == Paths.base.port, url.path == "/" || url.path.isEmpty,
       navigationAction.request.value(forHTTPHeaderField: "x-nova-token") == nil, Paths.token != nil {
      load()
      return .cancel
    }
    if url.host == "127.0.0.1" || url.scheme == "about" || url.scheme == "data" { return .allow }
    NSWorkspace.shared.open(url)
    return .cancel
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
    return nil
  }

  // Hold to talk: this Mac's own dashboard may use the microphone, and nothing else may, nor the camera. macOS asks the owner
  // once whether Nova may hear them.
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    let ours = origin.protocol == "http" && origin.host == Paths.base.host && origin.port == (Paths.base.port ?? 0)
    decisionHandler(ours && type == .microphone ? .grant : .deny)
  }

  // The page asks before cancelling a job or leaving unsaved settings; without these, confirm() is always false.
  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
    let a = NSAlert()
    a.messageText = message
    a.addButton(withTitle: "OK")
    a.runModal()
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
    let a = NSAlert()
    a.messageText = message
    a.addButton(withTitle: "OK")
    a.addButton(withTitle: "Cancel")
    return a.runModal() == .alertFirstButtonReturn
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    loaded = true
    retry?.cancel()
    if let v = pendingView { pendingView = nil; go(v) }
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    loaded = false
    retry?.cancel()
    retry = Task { [weak self] in
      try? await Task.sleep(for: .seconds(2))
      if !Task.isCancelled, await Daemon.answering() { self?.load() }
    }
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    loaded = false
    load()
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    if message.name == "novaLink" {
      web.contextLink = (message.body as? String).flatMap { $0.isEmpty ? nil : URL(string: $0) }
    } else if message.name == "novaBrowser" {
      let s = (message.body as? String) ?? ((message.body as? [String: Any])?["url"] as? String) ?? ""
      if let u = URL(string: s), ["http", "https"].contains(u.scheme?.lowercased() ?? "") { openInNovaBrowser?(u) }
    }
  }
}

struct WebHost: NSViewRepresentable {
  let web: WKWebView
  func makeNSView(context: Context) -> WKWebView { web }
  func updateNSView(_ nsView: WKWebView, context: Context) {}
}

enum AppViews {
  static let all: [(id: String, title: String)] = [
    ("overview", "Overview"), ("talk", "Talk to Nova"), ("needs", "Needs You"), ("jobs", "Jobs"),
    ("mail", "Mail"), ("projects", "Projects & Accounts"), ("activity", "Activity"), ("settings", "Settings"),
  ]
}
