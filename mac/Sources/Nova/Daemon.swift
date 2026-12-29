import AppKit
import Foundation
import NovaReleases

/// Starts the Nova daemon, restarts it when it crashes, and stops it when asked.
/// A Nova that is already answering (started from a terminal, say) is used as it is.
/// It starts Nova's release that ~/.nova/releases/current names (the checkout before the first one), and goes back
/// from a fresh release that keeps stopping to what ran before it.
@MainActor
final class Daemon: ObservableObject {
  enum Phase: Equatable { case checking, starting, running(owned: Bool), stopping, stopped, failed(String) }

  @Published private(set) var phase: Phase = .checking
  var onRunning: (() -> Void)?

  private var process: Process?
  private var crashes: [Date] = []
  private var wanted = true
  private var watcher: Task<Void, Never>?

  var owned: Bool { if case .running(owned: true) = phase { return true }; return false }
  var isRunning: Bool { if case .running = phase { return true }; return false }

  var statusText: String {
    switch phase {
    case .checking: "Looking for Nova…"
    case .starting: "Starting Nova…"
    case .running(owned: true): "Running · started by this app"
    case .running(owned: false): "Running · started outside the app"
    case .stopping: "Stopping Nova…"
    case .stopped: "Nova is stopped"
    case .failed(let why): why
    }
  }

  func boot() async {
    if await Self.answering() { set(.running(owned: false)) } else { start() }
    watcher?.cancel()
    watcher = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(5))
        await self?.check()
      }
    }
  }

  private func set(_ next: Phase) {
    let was = isRunning
    phase = next
    if isRunning && !was { onRunning?() }
  }

  private func check() async {
    switch phase {
    case .running(owned: false):
      // a Nova started elsewhere was stopped on purpose; don't bring it back behind its owner's back
      if !(await Self.answering()) { set(.stopped) }
    case .stopped, .failed:
      if await Self.answering() { set(.running(owned: false)) }
    default: break
    }
  }

  func start() {
    wanted = true
    if let p = process, p.isRunning { return }
    set(.starting)
    let p = Process()
    p.executableURL = URL(fileURLWithPath: Paths.node)
    p.arguments = ["src/main.ts"]
    p.currentDirectoryURL = Paths.root
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = Paths.toolPath
    // tells Nova this app starts ~/.nova/releases/current: its Update and Roll back switch that link, then exit, and
    // the app starts the release it names
    if Paths.startsReleases { env["NOVA_APP_RELEASES"] = "1" } else { env.removeValue(forKey: "NOVA_APP_RELEASES") }
    p.environment = env
    p.standardInput = FileHandle.nullDevice
    if let log = Paths.openLog() { p.standardOutput = log; p.standardError = log }
    p.terminationHandler = { [weak self] proc in Task { @MainActor in await self?.ended(proc) } }
    do { try p.run() } catch {
      set(.failed("Couldn't start Node at \(Paths.node): \(error.localizedDescription)"))
      return
    }
    process = p
    Task { [weak self] in
      for _ in 0..<80 {
        if await Self.answering() {
          if let self, self.process === p, p.isRunning { self.set(.running(owned: true)) }
          return
        }
        try? await Task.sleep(for: .milliseconds(250))
      }
      if let self, self.process === p, p.isRunning, self.phase == .starting {
        self.set(.failed("Nova started but doesn't answer on port \(Paths.port)."))
      }
    }
  }

  private func ended(_ p: Process) async {
    guard process === p else { return }
    process = nil
    // another Nova already holds the port: use that one rather than looping on "address in use"
    if await Self.answering() { set(.running(owned: false)); return }
    guard wanted else { set(.stopped); return }
    crashes = crashes.filter { $0.timeIntervalSinceNow > -120 } + [Date()]
    if crashes.count > 4 {
      // a release Nova switched to minutes ago that keeps stopping: back to what ran before it, once, and Nova says so
      // with the log's last lines when it is up
      if Paths.startsReleases, let target = Releases.autoRollbackTarget(Paths.home),
         (try? Releases.rollBack(Paths.home, to: target, by: "app", log: Paths.logTail(20))) != nil {
        crashes = []
        set(.starting)
        start()
        return
      }
      set(.failed("Nova stopped \(crashes.count) times in two minutes (last exit \(p.terminationStatus)). The log says why."))
      return
    }
    set(.starting)
    try? await Task.sleep(for: .seconds(1.5 * Double(crashes.count)))
    if wanted && process == nil { start() }
  }

  func stop() async {
    wanted = false
    set(.stopping)
    if let p = process, p.isRunning {
      p.terminate()
      var n = 0
      while p.isRunning && n < 80 { try? await Task.sleep(for: .milliseconds(100)); n += 1 }
      if p.isRunning { kill(p.processIdentifier, SIGKILL) }
    } else if let pid = Self.novaListener() {
      kill(pid, SIGTERM)
      var n = 0
      while await Self.answering(), n < 80 { try? await Task.sleep(for: .milliseconds(100)); n += 1 }
    }
    set(.stopped)
  }

  func restart() async {
    await stop()
    crashes = []
    start()
  }

  /// The owner's Roll back from the menu, to a release Nova keeps: Nova stops, `current` points at that release, and it
  /// starts again there; it works while Nova is down too. Returns why it couldn't, or nil.
  func rollBack(to sha: String) async -> String? {
    guard Releases.kept(Paths.home).contains(where: { $0.sha == sha }) else { return "Nova doesn't keep that release any more." }
    await stop()
    var failed: String?
    do { try Releases.rollBack(Paths.home, to: .release(sha), by: "menu") } catch { failed = "Couldn't point Nova at \(sha.prefix(7)): \(error)" }
    crashes = []
    start()
    return failed
  }

  /// Quitting the app while Nova works: Nova keeps running on its own, and the app finds it next launch.
  func detach() {
    wanted = false
    process?.terminationHandler = nil
    process = nil
  }

  nonisolated static func answering() async -> Bool {
    var req = URLRequest(url: Paths.base)
    req.timeoutInterval = 1.5
    // without the token, Nova answers GET / with its locked page (401)
    if let token = Paths.token { req.setValue(token, forHTTPHeaderField: "x-nova-token") }
    guard let (_, r) = try? await URLSession.shared.data(for: req) else { return false }
    return (r as? HTTPURLResponse)?.statusCode == 200
  }

  /// The pid listening on Nova's port, but only when it really is Nova.
  nonisolated static func novaListener() -> pid_t? {
    let out = Shell.run("/usr/sbin/lsof", ["-nP", "-iTCP:\(Paths.port)", "-sTCP:LISTEN", "-t"])
    guard let first = out.split(separator: "\n").first, let pid = pid_t(first) else { return nil }
    let cmd = Shell.run("/bin/ps", ["-o", "command=", "-p", "\(pid)"])
    return cmd.contains("main.ts") || cmd.contains("cli.ts") ? pid : nil
  }
}
