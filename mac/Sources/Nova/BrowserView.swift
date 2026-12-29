import AppKit
import SwiftUI
import WebKit

/// The Nova browser pane beside the dashboard: tabs, an address bar, and the page. Agents' tabs say whose they are
/// and light up while an agent is driving them, so the owner can watch.
struct BrowserView: View {
  @EnvironmentObject private var browser: BrowserController

  var body: some View {
    VStack(spacing: 0) {
      TabStrip()
      if let tab = browser.active {
        AddressBar(tab: tab)
        BrowserHost(web: tab.web).id(tab.id)
      } else {
        VStack(spacing: 10) {
          Image(systemName: "globe").font(.system(size: 30)).foregroundStyle(.tertiary)
          Text("No page open").font(.system(size: 14, weight: .semibold))
          Text("Open a link from Nova, or start a tab and type an address.").font(.system(size: 12)).foregroundStyle(.secondary)
          Button("New tab") { browser.newTab(owner: BrowserController.you, label: "you") }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .background(Theme.page)
  }
}

private struct TabStrip: View {
  @EnvironmentObject private var browser: BrowserController

  var body: some View {
    HStack(spacing: 6) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 4) {
          ForEach(browser.tabs) { tab in TabChip(tab: tab) }
        }
        .padding(.horizontal, 8)
      }
      Button { browser.newTab(owner: BrowserController.you, label: "you") } label: { Image(systemName: "plus") }
        .buttonStyle(.borderless).help("New tab")
      Circle().fill(browser.connected ? Color.green : Color.secondary.opacity(0.5)).frame(width: 7, height: 7)
        .help(browser.connected ? "Agents can drive this browser" : "Not connected to Nova: agents can't drive it right now")
      Button { browser.isOpen = false } label: { Image(systemName: "sidebar.trailing") }
        .buttonStyle(.borderless).help("Hide the browser (⇧⌘B)").padding(.trailing, 10)
    }
    .frame(height: 34)
    .background(Theme.strip)
  }
}

private struct TabChip: View {
  @EnvironmentObject private var browser: BrowserController
  @ObservedObject var tab: BrowserTab

  var body: some View {
    let on = browser.activeId == tab.id
    HStack(spacing: 6) {
      if !tab.mine {
        Circle().fill(Color(red: 1, green: 0.54, blue: 0.36)).frame(width: 6, height: 6)
          .opacity(tab.driving ? 1 : 0.55)
          .shadow(color: tab.driving ? .orange : .clear, radius: 4)
      }
      VStack(alignment: .leading, spacing: 0) {
        Text(tab.title.isEmpty ? (tab.url.isEmpty ? "New tab" : tab.url) : tab.title).lineLimit(1).font(.system(size: 11.5))
        if !tab.mine { Text(tab.label).lineLimit(1).font(.system(size: 9.5)).foregroundStyle(.secondary) }
      }
      Button { browser.close(tab) } label: { Image(systemName: "xmark").font(.system(size: 9, weight: .bold)) }
        .buttonStyle(.borderless).opacity(on ? 0.9 : 0.45)
    }
    .padding(.horizontal, 9).padding(.vertical, 4)
    .frame(maxWidth: 210, alignment: .leading)
    .background(RoundedRectangle(cornerRadius: 8).fill(on ? Color.white.opacity(0.09) : Color.clear))
    .overlay(RoundedRectangle(cornerRadius: 8).stroke(on ? Color(red: 1, green: 0.23, blue: 0.31).opacity(0.45) : .clear))
    .contentShape(Rectangle())
    .onTapGesture { browser.activeId = tab.id }
    .help(tab.mine ? tab.url : "\(tab.label) opened this tab\(tab.driving ? " and is driving it now" : "")")
  }
}

private struct AddressBar: View {
  @EnvironmentObject private var browser: BrowserController
  @ObservedObject var tab: BrowserTab
  @State private var typed = ""
  @FocusState private var editing: Bool

  var body: some View {
    HStack(spacing: 8) {
      Button { tab.web.goBack() } label: { Image(systemName: "chevron.left") }.disabled(!tab.canGoBack)
      Button { tab.web.goForward() } label: { Image(systemName: "chevron.right") }.disabled(!tab.canGoForward)
      Button { if tab.loading { tab.web.stopLoading() } else { tab.web.reload() } } label: { Image(systemName: tab.loading ? "xmark" : "arrow.clockwise") }
      TextField("Address or search", text: $typed)
        .textFieldStyle(.roundedBorder)
        .font(.system(size: 12, design: .monospaced))
        .focused($editing)
        .onSubmit {
          guard let u = BrowserController.address(typed) else { return }
          // typing in an agent's tab takes nothing from it: the page opens in a tab of the owner's own
          if tab.mine { tab.web.load(URLRequest(url: u)) } else { browser.open(u) }
          editing = false
        }
      if !tab.mine {
        Text(tab.driving ? "\(tab.label) is driving" : tab.label)
          .font(.system(size: 10.5, weight: .medium)).lineLimit(1)
          .padding(.horizontal, 7).padding(.vertical, 3)
          .background(Capsule().fill(Color.orange.opacity(tab.driving ? 0.28 : 0.12)))
      }
    }
    .buttonStyle(.borderless)
    .padding(.horizontal, 10).padding(.vertical, 6)
    .background(Theme.strip.opacity(0.7))
    .onAppear { typed = tab.url }
    .onChange(of: tab.url) { _, new in if !editing { typed = new } }
  }
}

/// Shows one tab's page. The web view itself lives in the tab, so switching tabs keeps each page as it was.
private struct BrowserHost: NSViewRepresentable {
  let web: WKWebView
  func makeNSView(context: Context) -> NSView {
    let box = NSView()
    web.translatesAutoresizingMaskIntoConstraints = true
    web.frame = box.bounds
    web.autoresizingMask = [.width, .height]
    box.addSubview(web)
    return box
  }
  func updateNSView(_ box: NSView, context: Context) {
    if web.superview !== box {
      box.subviews.forEach { $0.removeFromSuperview() }
      web.frame = box.bounds
      box.addSubview(web)
    }
  }
}
