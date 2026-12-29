import AppKit
import SwiftUI
import UserNotifications

@main
struct NovaApp: App {
  @NSApplicationDelegateAdaptor(AppDelegate.self) private var app

  var body: some Scene {
    Window("Nova", id: "main") {
      MainView()
        .environmentObject(app.daemon)
        .environmentObject(app.model)
        .environmentObject(app.web)
        .environmentObject(app.browser)
        .environmentObject(app)
        .frame(minWidth: 940, minHeight: 620)
    }
    .windowStyle(.hiddenTitleBar)
    .defaultSize(width: 1380, height: 900)
    .commands {
      CommandGroup(replacing: .newItem) {}
      CommandMenu("Go") {
        ForEach(Array(AppViews.all.enumerated()), id: \.offset) { i, v in
          Button(v.title) { app.show(v.id) }
            .keyboardShortcut(KeyEquivalent(Character(String(i + 1))), modifiers: .command)
        }
        Divider()
        Button("Reload") { app.web.reload() }.keyboardShortcut("r", modifiers: .command)
        Button("Nova Browser") { app.browser.toggle() }.keyboardShortcut("b", modifiers: [.command, .shift])
      }
    }

    MenuBarExtra {
      MenuPanel()
        .environmentObject(app.daemon)
        .environmentObject(app.model)
        .environmentObject(app)
    } label: {
      MenuLabel()
        .environmentObject(app.model)
        .environmentObject(app)
    }
    .menuBarExtraStyle(.window)
  }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, ObservableObject, UNUserNotificationCenterDelegate {
  let daemon = Daemon()
  let model = NovaModel()
  let web = WebController()
  let browser = BrowserController()
  var openMain: (() -> Void)?

  func applicationDidFinishLaunching(_ notification: Notification) {
    // Nova is always dark, lit red, whatever the system appearance is
    NSApp.appearance = NSAppearance(named: .darkAqua)
    let center = UNUserNotificationCenter.current()
    center.delegate = self
    center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    model.onChange = { [weak self] old, new in self?.changed(old, new) }
    // links can open in the Nova browser, and agents drive it through the daemon whenever Nova runs
    web.openInNovaBrowser = { [weak self] url in self?.browser.open(url) }
    browser.start()
    daemon.onRunning = { [weak self] in
      self?.web.loadIfNeeded()
      Task { await self?.model.refresh() }
    }
    model.begin()
    Task { await daemon.boot() }
  }

  /// Brings the window forward, optionally on one view of the control center.
  func show(_ view: String? = nil) {
    if let openMain { openMain() }
    else { NSApp.windows.first { $0.canBecomeMain }?.makeKeyAndOrderFront(nil) }
    NSApp.activate(ignoringOtherApps: true)
    if let view { web.go(view) }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag { show() }
    return true
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

  /// Quitting never cuts a team off mid-work without asking. An idle Nova that the app started stops with it.
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard daemon.owned else { return .terminateNow }
    if let s = model.snap, s.busy {
      let a = NSAlert()
      a.messageText = "Nova is still working"
      a.informativeText = "\(s.busyReason). Nova can keep going without this window; open the app again to see it. Automations only run while Nova runs."
      a.addButton(withTitle: "Keep Nova running")
      a.addButton(withTitle: "Stop Nova and quit")
      a.addButton(withTitle: "Cancel")
      switch a.runModal() {
      case .alertFirstButtonReturn: daemon.detach(); return .terminateNow
      case .alertSecondButtonReturn: break
      default: return .terminateCancel
      }
    }
    Task {
      await daemon.stop()
      NSApp.reply(toApplicationShouldTerminate: true)
    }
    return .terminateLater
  }

  // ---- dock badge and notifications ----

  private func changed(_ old: NovaSnapshot?, _ new: NovaSnapshot) {
    NSApp.dockTile.badgeLabel = new.needsYou == 0 ? nil : String(new.needsYou)
    guard let old else { return }
    // the window shows its own toasts while it's in front
    if NSApp.isActive { return }
    let quiet = QuietHours.active(new.quietHours)

    // work waiting to start is the owner's own request, so like approvals it isn't held for quiet hours
    let proposed = Set(old.waitingToStart.map(\.id))
    for o in new.waitingToStart where !proposed.contains(o.id) {
      notify("Ready to start: objective #\(o.id)", "\(o.label) from \(o.base): \(o.title)", view: "needs", id: "objective-\(o.id)")
    }
    let green = Set(old.ready.map { "\($0.id)@\($0.headOid)" })
    for r in new.ready where !green.contains("\(r.id)@\(r.headOid)") {
      notify("Ready to merge: #\(r.number)", "\(r.label): \(r.title). It merges into \(r.base) when you say so.", view: "needs", id: "ready-\(r.id)-\(r.headOid)")
    }
    let drafted = Set((old.drafts ?? []).map(\.id))
    for d in new.drafts ?? [] where !drafted.contains(d.id) {
      notify("A comment waits for you", "For \(d.author ?? "a contributor")'s pull request #\(d.pr). It goes out only if you post it.", view: "needs", id: "draft-\(d.id)")
    }
    let asked = Set(old.approvals.map(\.id))
    for a in new.approvals where !asked.contains(a.id) {
      notify("Approval #\(a.id) needs you", "\(a.agent): \(a.summary)", view: "needs", id: "approval-\(a.id)")
    }
    if quiet { return }
    if let e = new.news?.edition, e.id != old.news?.edition?.id, e.card_count > 0 {
      notify("Newsletter: \(e.card_count) new card\(e.card_count == 1 ? "" : "s")", "Fresh from the scout. Keep any with Read later.", view: "news", id: "news-\(e.id)", sound: false)
    }
    for j in new.jobs {
      guard let before = old.jobs.first(where: { $0.id == j.id }) else {
        notify("New job \(j.id)", "\(new.projectLabel(j.project)): \(j.title)", view: "jobs", id: "job-new-\(j.id)", sound: false)
        continue
      }
      guard before.status != j.status else { continue }
      if j.status == "done" { notify("Job \(j.id) done", j.pr_url?.hasPrefix("http") == true ? "\(j.title). Pull request opened." : j.title, view: "jobs", id: "job-done-\(j.id)") }
      if j.status == "failed" { notify("Job \(j.id) failed", j.title, view: "jobs", id: "job-failed-\(j.id)") }
    }
    let lastSeen = old.chat.filter { $0.who == "nova" }.map(\.id).max() ?? 0
    if let said = new.chat.last(where: { $0.who == "nova" && $0.id > lastSeen }) {
      notify("Nova", said.text.replacingOccurrences(of: "**", with: ""), view: "talk", id: "chat-\(said.id)")
    }
    // a project's pull requests acting on the owner's standing order to merge (spoken as "watcher", as the git watcher did)
    let lastWatcher = old.chat.filter { $0.who == "watcher" }.map(\.id).max() ?? 0
    for said in new.chat where said.who == "watcher" && said.id > lastWatcher {
      let parts = said.text.split(separator: ":", maxSplits: 1)
      let title = parts.count == 2 && parts[0].count <= 48 ? String(parts[0]) : "Pull requests"
      notify(title, parts.count == 2 ? parts[1].trimmingCharacters(in: .whitespaces) : said.text, view: "talk", id: "chat-\(said.id)")
    }
  }

  private func notify(_ title: String, _ body: String, view: String, id: String, sound: Bool = true) {
    let c = UNMutableNotificationContent()
    c.title = title
    c.body = String(body.prefix(240))
    c.userInfo = ["view": view]
    if sound { c.sound = .default }
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: c, trigger: nil))
  }

  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
    let view = response.notification.request.content.userInfo["view"] as? String
    await MainActor.run { self.show(view) }
  }

  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
    [.banner, .sound]
  }
}
