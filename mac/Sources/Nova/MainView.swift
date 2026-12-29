import AppKit
import SwiftUI

/// The window: a slim draggable strip under the traffic lights, then the control center, with the Nova browser
/// beside it while it's open. Until Nova answers, a native start screen shows what the daemon is doing.
struct MainView: View {
  @EnvironmentObject private var daemon: Daemon
  @EnvironmentObject private var web: WebController
  @EnvironmentObject private var browser: BrowserController
  @EnvironmentObject private var app: AppDelegate
  @Environment(\.openWindow) private var openWindow

  var body: some View {
    VStack(spacing: 0) {
      ZStack {
        Rectangle().fill(Theme.strip)
        Text("Nova").font(.system(size: 12, weight: .semibold)).foregroundStyle(.tertiary)
      }
      .frame(height: 28)
      ZStack {
        Rectangle().fill(Theme.page)
        HSplitView {
          ZStack {
            WebHost(web: web.web).opacity(web.loaded ? 1 : 0)
            if !web.loaded { StartScreen() }
          }
          .frame(minWidth: 520, maxWidth: .infinity)
          if browser.isOpen { BrowserView().frame(minWidth: 420, idealWidth: 640, maxWidth: .infinity) }
        }
      }
    }
    .ignoresSafeArea()
    .onAppear {
      app.openMain = { openWindow(id: "main") }
      if daemon.isRunning { web.loadIfNeeded() }
    }
  }
}

private struct StartScreen: View {
  @EnvironmentObject private var daemon: Daemon
  @EnvironmentObject private var web: WebController

  var body: some View {
    VStack(spacing: 16) {
      NovaGlyph(tone: tone).frame(width: 200, height: 200)
      Text(title).font(.system(size: 22, weight: .semibold, design: .rounded))
      Text(daemon.statusText).font(.system(size: 13)).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 460)
      if case .failed = daemon.phase {
        ScrollView {
          Text(Paths.logTail()).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
        }
        .frame(maxWidth: 620, maxHeight: 160)
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color.primary.opacity(0.05)))
      }
      HStack {
        switch daemon.phase {
        case .stopped, .failed: Button("Start Nova") { daemon.start() }.keyboardShortcut(.defaultAction)
        case .running: Button("Reload") { web.load() }
        default: ProgressView().controlSize(.small)
        }
        if case .failed = daemon.phase { Button("Open the log") { NSWorkspace.shared.open(Paths.log) } }
      }
    }
    .padding(40)
  }

  private var title: String {
    switch daemon.phase {
    case .stopped: "Nova is stopped"
    case .failed: "Nova couldn't start"
    case .running: "Opening the control center…"
    default: "Waking Nova up…"
    }
  }

  private var tone: NovaGlyph.Tone {
    switch daemon.phase {
    case .failed: .alert
    case .stopped: .off
    default: .calm
    }
  }
}

enum Theme {
  private static func dynamic(dark: NSColor, light: NSColor) -> Color {
    Color(nsColor: NSColor(name: nil) { ap in ap.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light })
  }
  // Nova is always dark now, so both appearances get the same near-black with a red tint
  static let strip = dynamic(dark: NSColor(srgbRed: 0.075, green: 0.027, blue: 0.035, alpha: 1), light: NSColor(srgbRed: 0.075, green: 0.027, blue: 0.035, alpha: 1))
  static let page = dynamic(dark: NSColor(srgbRed: 0.02, green: 0.012, blue: 0.016, alpha: 1), light: NSColor(srgbRed: 0.02, green: 0.012, blue: 0.016, alpha: 1))
}
