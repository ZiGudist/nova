import AppKit
import Foundation

/// The parts of /api/state the app needs for the menu bar, the dock badge and notifications.
struct NovaSnapshot: Decodable {
  struct Approval: Decodable, Identifiable { let id: Int; let agent: String; let summary: String; let reason: String; let job_id: Int? }
  /// Work Nova proposed, waiting for the owner to start it.
  struct Objective: Decodable, Identifiable { let id: Int; let title: String; let label: String; let repo: String?; let base: String }
  /// One of our pull requests that is green and free of conflicts, waiting for the owner's Merge.
  struct Ready: Decodable, Identifiable { let project: String; let label: String; let number: Int; let title: String; let base: String; let headOid: String; var id: String { "\(project)#\(number)" } }
  /// A comment the git watcher drafted for someone else's pull request.
  struct Draft: Decodable, Identifiable { let id: Int; let pr: Int; let author: String? }
  struct Job: Decodable, Identifiable { let id: Int; let title: String; let project: String; let account: String; let status: String; let phase: String; let kind: String; let pr_url: String? }
  struct Usage: Decodable, Identifiable {
    let account: String; let label: String; let fiveHour: Double?; let sevenDay: Double?; let status: String?
    /// "apiKey" for an account on an API key, which has no limits to read. Missing from a login account, and from an older Nova.
    let auth: String?
    var id: String { account }
    /// A key is billed to the person, so there is no share of a limit to draw: its row is words alone.
    var hasLimits: Bool { auth != "apiKey" }
    /// What the account's row in the menu says.
    var line: String {
      if !hasLimits { return status == "no-key" ? "no API key yet" : "API key" }
      if status == "signed-out" { return "not signed in" }
      return "week \(Self.pct(sevenDay)) · 5h \(Self.pct(fiveHour))"
    }
    private static func pct(_ v: Double?) -> String { v.map { "\(Int(($0 * 100).rounded()))%" } ?? "–" }
  }
  /// A chat line, for notifications. A reply's steps aren't decoded here (only the latest 20 replies carry them, the
  /// rest only `step_count`): the control center's window shows them, from the dock, and fetches an older reply's.
  struct Chat: Decodable { let id: Int; let who: String; let text: String }
  /// Whether Nova is thinking, and its steps so far this turn in plain words. `live` is missing from an older Nova.
  struct Thinking: Decodable {
    struct Step: Decodable { let kind: String?; let label: String }
    struct Live: Decodable { let steps: [Step]? }
    let thinking: Bool
    let live: Live?
  }
  struct Quiet: Decodable { let start: String; let end: String }
  struct Project: Decodable { let key: String; let label: String }

  let approvals: [Approval]
  /// Missing from a Nova older than the start cards.
  let objectives: [Objective]?
  let readyToMerge: [Ready]?
  /// The newsletter: unread cards and the latest edition. Missing from an older Nova.
  struct News: Decodable { struct Edition: Decodable { let id: Int; let card_count: Int }; let unread: Int; let edition: Edition? }
  let news: News?
  /// An automation is due within half an hour or running: quitting should keep Nova running for it.
  let automationSoon: Bool?
  /// Commands running in the owner's terminals, like "npm in the Work terminal": quitting would cut them off. Missing from an older Nova.
  let terminalBusy: [String]?
  let drafts: [Draft]?
  let jobs: [Job]
  let usage: [Usage]
  let chat: [Chat]
  let agents: Int
  let nova: Thinking?
  let leadsBusy: [String]?
  let doneToday: Int?
  let quietHours: Quiet?
  let projects: [Project]

  var activeJobs: [Job] { jobs.filter { !["done", "failed", "cancelled"].contains($0.status) } }
  var waitingToStart: [Objective] { objectives ?? [] }
  /// Everything waiting on the owner: approvals and work waiting to start.
  var ready: [Ready] { readyToMerge ?? [] }
  var needsYou: Int { approvals.count + waitingToStart.count + ready.count + (drafts?.count ?? 0) }
  var working: Int { agents + (leadsBusy?.count ?? 0) }
  /// The step Nova is on now, while it works and has taken one.
  var latestStep: String? {
    guard nova?.thinking == true, let label = nova?.live?.steps?.last?.label.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty else { return nil }
    return label
  }
  var busy: Bool { !activeJobs.isEmpty || working > 0 || nova?.thinking == true || automationSoon == true || !(terminalBusy ?? []).isEmpty }
  /// What keeps Nova busy, as a sentence for the quit and stop warnings.
  var busyReason: String {
    var parts: [String] = []
    if !activeJobs.isEmpty { parts.append("\(activeJobs.count) job(s) are open") }
    if working > 0 { parts.append("\(working) agent(s) are working") }
    if nova?.thinking == true { parts.append(latestStep.map { "Nova is working (\($0))" } ?? "Nova is thinking") }
    if automationSoon == true { parts.append("an automation (like the newsletter) runs within half an hour") }
    if let t = terminalBusy, !t.isEmpty { parts.append("\(t.joined(separator: ", ")) is still running") }
    let s = parts.joined(separator: ", and ")
    return s.prefix(1).uppercased() + s.dropFirst()
  }
  func projectLabel(_ key: String) -> String { projects.first { $0.key == key }?.label ?? key }

  static func stage(_ j: Job) -> String {
    let s: String = switch j.phase {
    case "prepare", "plan": "planning"
    case "team": "team at work"
    case "awaiting-lead": "waiting for the lead"
    case "verify": "verifying"
    case "review": "in review"
    case "signoff": "sign-off"
    case "publish": "publishing"
    default: j.status
    }
    return j.status == "waiting" ? "\(s), waiting" : s
  }
}

/// Nova's mood in a few words, matching the control center's hero.
enum Mood {
  /// `thinking` carries Nova's latest step, when it has taken one.
  case offline, alert(Int), thinking(String?), working(Int), quiet

  init(_ s: NovaSnapshot?, reachable: Bool) {
    guard reachable, let s else { self = .offline; return }
    if s.needsYou > 0 { self = .alert(s.needsYou) }
    else if s.nova?.thinking == true { self = .thinking(s.latestStep) }
    else if !s.activeJobs.isEmpty { self = .working(s.activeJobs.count) }
    else { self = .quiet }
  }

  var line: String {
    switch self {
    case .offline: "Nova isn't running."
    case .alert(let n): n == 1 ? "One thing needs your OK." : "\(n) things need your OK."
    case .thinking(let step): step ?? "Thinking it through."
    case .working(let n): n == 1 ? "One job moving. Nothing needs you." : "\(n) jobs moving. Nothing needs you."
    case .quiet: "All quiet. Nothing needs you."
    }
  }

  var tone: NovaGlyph.Tone {
    switch self {
    case .offline: .off
    case .alert: .alert
    default: .calm
    }
  }
}

/// Follows Nova live: the event stream says when something changed, and the state is fetched then.
@MainActor
final class NovaModel: ObservableObject {
  @Published private(set) var snap: NovaSnapshot?
  @Published private(set) var reachable = false
  var onChange: ((NovaSnapshot?, NovaSnapshot) -> Void)?

  private var pending: Task<Void, Never>?
  private var started = false

  func begin() {
    guard !started else { return }
    started = true
    Task { await stream() }
    Task {
      while !Task.isCancelled {
        await refresh()
        try? await Task.sleep(for: .seconds(20))
      }
    }
  }

  func refresh() async {
    guard let token = Paths.token else { lost(); return }
    var req = URLRequest(url: Paths.base.appending(path: "api/state"))
    req.setValue(token, forHTTPHeaderField: "x-nova-token")
    req.timeoutInterval = 6
    do {
      let (data, r) = try await URLSession.shared.data(for: req)
      guard (r as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
      let s = try JSONDecoder().decode(NovaSnapshot.self, from: data)
      let old = snap
      snap = s
      reachable = true
      onChange?(old, s)
    } catch is DecodingError {
      NSLog("Nova: /api/state did not decode; the app may be older than the server")
      lost()
    } catch {
      lost()
    }
  }

  private func lost() {
    reachable = false
    NSApp.dockTile.badgeLabel = nil
  }

  private func soon() {
    pending?.cancel()
    pending = Task {
      try? await Task.sleep(for: .milliseconds(200))
      if !Task.isCancelled { await refresh() }
    }
  }

  private func stream() async {
    while !Task.isCancelled {
      if let token = Paths.token {
        var req = URLRequest(url: Paths.base.appending(path: "api/events"))
        req.setValue(token, forHTTPHeaderField: "x-nova-token")
        req.timeoutInterval = 90
        do {
          let (bytes, r) = try await URLSession.shared.bytes(for: req)
          if (r as? HTTPURLResponse)?.statusCode == 200 {
            for try await line in bytes.lines where line.hasPrefix("data:") { soon() }
          }
        } catch {}
      }
      lost()
      try? await Task.sleep(for: .seconds(3))
    }
  }
}

enum QuietHours {
  /// True inside the quiet window, including one that runs past midnight (23:00 to 08:00).
  static func active(_ q: NovaSnapshot.Quiet?, now: Date = Date()) -> Bool {
    guard let q, let s = minutes(q.start), let e = minutes(q.end), s != e else { return false }
    let c = Calendar.current.dateComponents([.hour, .minute], from: now)
    let m = (c.hour ?? 0) * 60 + (c.minute ?? 0)
    return s < e ? (m >= s && m < e) : (m >= s || m < e)
  }

  static func minutes(_ t: String) -> Int? {
    let p = t.split(separator: ":").compactMap { Int($0) }
    return p.count >= 2 ? p[0] * 60 + p[1] : nil
  }
}
