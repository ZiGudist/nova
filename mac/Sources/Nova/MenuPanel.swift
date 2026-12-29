import AppKit
import NovaReleases
import ServiceManagement
import SwiftUI

/// The menu bar panel: Nova's mood, what needs you, what's in flight, the accounts, and the daemon's controls.
struct MenuPanel: View {
  @EnvironmentObject private var model: NovaModel
  @EnvironmentObject private var daemon: Daemon
  @EnvironmentObject private var app: AppDelegate
  @Environment(\.openWindow) private var openWindow
  @State private var openAtLogin = SMAppService.mainApp.status == .enabled

  var body: some View {
    let s = model.snap
    let mood = Mood(s, reachable: model.reachable)
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 12) {
        NovaGlyph(tone: mood.tone).frame(width: 48, height: 48)
        VStack(alignment: .leading, spacing: 3) {
          Text("Nova").font(.system(size: 17, weight: .bold, design: .rounded))
          Text(mood.line).font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
      }

      if let s, model.reachable {
        if s.needsYou > 0 {
          group("Needs you") {
            ForEach(s.waitingToStart.prefix(3)) { o in
              Button { show("needs") } label: {
                VStack(alignment: .leading, spacing: 3) {
                  Text("Ready to start #\(o.id) · \(o.label) from \(o.base)").font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(1)
                  Text(o.title).font(.system(size: 12, weight: .medium)).lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
                .background(RoundedRectangle(cornerRadius: 9).fill(Color.red.opacity(0.16)))
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
            ForEach(s.ready.prefix(3)) { r in
              Button { show("needs") } label: {
                VStack(alignment: .leading, spacing: 3) {
                  Text("Ready to merge #\(r.number) · \(r.label) into \(r.base)").font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(1)
                  Text(r.title).font(.system(size: 12, weight: .medium)).lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
                .background(RoundedRectangle(cornerRadius: 9).fill(Color.green.opacity(0.14)))
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
            ForEach(s.approvals.prefix(3)) { a in
              Button { show("needs") } label: {
                VStack(alignment: .leading, spacing: 3) {
                  Text("#\(a.id) · \(a.agent)").font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(1)
                  Text(a.summary).font(.system(size: 11.5, design: .monospaced)).lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
                .background(RoundedRectangle(cornerRadius: 9).fill(Color.orange.opacity(0.14)))
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }
        }
        if !s.activeJobs.isEmpty {
          group("In flight") {
            ForEach(s.activeJobs.prefix(4)) { j in
              Button { show("jobs") } label: {
                VStack(alignment: .leading, spacing: 2) {
                  Text("\(j.id). \(j.title)").font(.system(size: 12, weight: .medium)).lineLimit(1)
                  Text("\(s.projectLabel(j.project)) · \(NovaSnapshot.stage(j))").font(.system(size: 10.5)).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }
        }
        group("Accounts") {
          ForEach(s.usage) { AccountRow(u: $0) }
        }
      }

      HStack(spacing: 8) {
        Button("Open Nova") { show(nil) }.keyboardShortcut(.defaultAction)
        Button("Talk") { show("talk") }
        Button("Settings") { show("settings") }
      }

      Divider()

      HStack(spacing: 8) {
        Circle().fill(daemon.isRunning ? Color.green : Color.secondary).frame(width: 7, height: 7)
        Text(daemon.statusText).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(2)
        Spacer(minLength: 4)
        if daemon.isRunning {
          Button("Restart") { confirmStop(restart: true) }.controlSize(.small)
          Button("Stop") { confirmStop(restart: false) }.controlSize(.small)
        } else if daemon.phase != .starting && daemon.phase != .stopping {
          Button("Start") { daemon.start() }.controlSize(.small)
        }
      }
      // the releases Nova keeps, to go back to: read from ~/.nova/releases, so it works while Nova is down too
      let kept = Paths.startsReleases ? Releases.kept(Paths.home) : []
      if !kept.isEmpty, daemon.phase != .starting, daemon.phase != .stopping {
        Menu("Roll back Nova") {
          ForEach(kept, id: \.sha) { r in
            Button("\(r.short) · built \(r.built.formatted(date: .abbreviated, time: .shortened))\(r.prs?.isEmpty == false ? " · " + r.prs!.map { "#\($0.number)" }.joined(separator: " ") : "")") { confirmRollBack(r) }
          }
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
        .font(.system(size: 11))
      }
      HStack {
        Toggle("Open at login", isOn: $openAtLogin)
          .toggleStyle(.checkbox).font(.system(size: 11))
          .onChange(of: openAtLogin) { _, on in
            do { if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } }
            catch { openAtLogin = SMAppService.mainApp.status == .enabled }
          }
        Spacer()
        Button("Log") { NSWorkspace.shared.open(Paths.log) }.buttonStyle(.link).font(.system(size: 11))
        Button("Quit") { NSApp.terminate(nil) }.buttonStyle(.link).font(.system(size: 11))
      }
    }
    .padding(16)
    .frame(width: 340)
    .onAppear { app.openMain = { openWindow(id: "main") } }
  }

  private func show(_ view: String?) { app.show(view) }

  private func confirmStop(restart: Bool) {
    if let s = model.snap, s.busy {
      let a = NSAlert()
      a.messageText = restart ? "Restart Nova while it works?" : "Stop Nova while it works?"
      a.informativeText = "\(s.busyReason). They stop now, and Nova picks the jobs up again when it starts; a missed automation runs once then."
      a.addButton(withTitle: restart ? "Restart" : "Stop")
      a.addButton(withTitle: "Cancel")
      guard a.runModal() == .alertFirstButtonReturn else { return }
    }
    Task { if restart { await daemon.restart() } else { await daemon.stop() } }
  }

  private func confirmRollBack(_ r: Releases.Entry) {
    let a = NSAlert()
    a.messageText = "Roll back Nova to \(r.short)?"
    var info = "Nova starts again on the release built \(r.built.formatted(date: .abbreviated, time: .shortened)), and says so when it is up. Its settings and your role choices stay as they are."
    if daemon.isRunning, let s = model.snap, s.busy {
      info = "\(s.busyReason). They stop now, and Nova picks the jobs up again when it starts; a missed automation runs once then.\n\n" + info
    }
    a.informativeText = info
    a.addButton(withTitle: "Roll back")
    a.addButton(withTitle: "Cancel")
    guard a.runModal() == .alertFirstButtonReturn else { return }
    Task {
      if let why = await daemon.rollBack(to: r.sha) {
        let e = NSAlert()
        e.messageText = "Nova didn't roll back"
        e.informativeText = why
        e.runModal()
      }
    }
  }

  @ViewBuilder
  private func group<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 7) {
      Text(title.uppercased()).font(.system(size: 9.5, weight: .semibold)).tracking(1.2).foregroundStyle(.tertiary)
      content()
    }
  }

}

/// One account in the menu: its words, and a login's week as a bar. A key has no limits to draw.
struct AccountRow: View {
  let u: NovaSnapshot.Usage

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack {
        Text(u.label).font(.system(size: 11.5))
        Spacer()
        Text(u.line)
          .font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary)
      }
      if u.hasLimits { ProgressView(value: min(1, u.sevenDay ?? 0)).tint(tint(u.sevenDay)).controlSize(.small) }
    }
  }

  private func tint(_ v: Double?) -> Color { (v ?? 0) >= 0.95 ? .red : (v ?? 0) >= 0.85 ? .orange : .cyan }
}

struct MenuLabel: View {
  @EnvironmentObject private var model: NovaModel
  @EnvironmentObject private var app: AppDelegate
  @Environment(\.openWindow) private var openWindow

  var body: some View {
    let n = model.reachable ? (model.snap?.needsYou ?? 0) : 0
    HStack(spacing: 3) {
      Image(nsImage: MenuBarIcon.image)
      if n > 0 { Text("\(n)") }
    }
    .onAppear { app.openMain = { openWindow(id: "main") } }
  }
}
