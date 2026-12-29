import Foundation

/// Nova's releases as Nova.app sees them: copies of Nova's code in ~/.nova/releases, each named by the commit it is of,
/// `current` the link to the one Nova runs, and releases.json, Nova's own record of the kept ones and of a fresh switch
/// (`pending`). The app starts `current`, goes back from a fresh release that keeps stopping, and rolls back from its
/// menu, even while Nova is down. Nova owns the record: the app only points `current` elsewhere and leaves Nova a note
/// of it (rolled-back.json), which Nova reads and tells the owner about at its next start.
public enum Releases {
  /// A switch is fresh this long: the app goes back from a release that keeps stopping within it.
  public static let pendingWindow: TimeInterval = 10 * 60

  public struct Entry: Decodable, Equatable {
    public struct PR: Decodable, Equatable { public let number: Int; public let title: String }
    public struct Bad: Decodable, Equatable { public let at: Double; public let why: String }
    public let sha: String
    /// When Nova built it, in milliseconds since 1970.
    public let builtAt: Double
    public let prs: [PR]?
    /// It kept stopping after a switch, and the app went back from it.
    public let bad: Bad?
    /// The database format its code knows: it isn't started on a database of a higher one.
    public let dbFormat: Int?
    public var short: String { String(sha.prefix(7)) }
    public var built: Date { Date(timeIntervalSince1970: builtAt / 1000) }
  }
  public struct Pending: Decodable {
    public let sha: String
    public let from: String?
    public let switchedAt: Double
  }
  public struct Record: Decodable {
    public let releases: [Entry]
    public let previous: String?
    public let pending: Pending?
    public let dbFormat: Int?
  }
  /// Where the app goes back to: a release Nova ran before, or the checkout after the very first switch.
  public enum Target: Equatable { case release(String), checkout }
  public enum Failure: Error, Equatable { case notThere(String), rename(Int32) }

  static func isSha(_ s: String) -> Bool {
    s.utf8.count == 40 && s.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }
  public static func dir(_ home: URL) -> URL { home.appendingPathComponent("releases", isDirectory: true) }
  static func folder(_ home: URL, _ sha: String) -> URL { dir(home).appendingPathComponent(sha, isDirectory: true) }
  /// A release folder that is there, a real folder and not a link, with Nova's code in it.
  static func isRelease(_ home: URL, _ sha: String) -> Bool {
    guard isSha(sha) else { return false }
    let path = folder(home, sha).path
    guard let type = (try? FileManager.default.attributesOfItem(atPath: path))?[.type] as? FileAttributeType, type == .typeDirectory else { return false }
    return FileManager.default.fileExists(atPath: path + "/src/main.ts")
  }

  public static func record(_ home: URL) -> Record? {
    guard let data = try? Data(contentsOf: dir(home).appendingPathComponent("releases.json")) else { return nil }
    return try? JSONDecoder().decode(Record.self, from: data)
  }

  /// The release `current` names, when it is a link to a release folder that is there.
  public static func current(_ home: URL) -> String? {
    guard let to = try? FileManager.default.destinationOfSymbolicLink(atPath: dir(home).appendingPathComponent("current").path),
          isRelease(home, to) else { return nil }
    return to
  }
  /// Where the app starts Nova: the release `current` names, or nil (the checkout, as before the first switch).
  public static func currentRoot(_ home: URL) -> URL? { current(home).map { folder(home, $0) } }

  /// The releases the owner can go back to from the menu: kept by Nova and there, not the one running, not one that kept
  /// stopping, and able to read the database as it is. Newest first.
  public static func kept(_ home: URL) -> [Entry] {
    guard let r = record(home) else { return [] }
    let cur = current(home), format = r.dbFormat ?? 1
    return r.releases
      .filter { $0.sha != cur && $0.bad == nil && ($0.dbFormat ?? 1) >= format && isRelease(home, $0.sha) }
      .sorted { $0.builtAt > $1.builtAt }
  }

  /// Points `current` at a release in one rename, so a start never sees it half made; nil takes it away (the checkout).
  public static func point(_ home: URL, to sha: String?) throws {
    let link = dir(home).appendingPathComponent("current")
    guard let sha else {
      if (try? FileManager.default.destinationOfSymbolicLink(atPath: link.path)) != nil { try FileManager.default.removeItem(at: link) }
      return
    }
    guard isRelease(home, sha) else { throw Failure.notThere(sha) }
    let tmp = dir(home).appendingPathComponent(".current-app-\(getpid())-\(Int(Date().timeIntervalSince1970 * 1000))")
    try? FileManager.default.removeItem(at: tmp)
    try FileManager.default.createSymbolicLink(atPath: tmp.path, withDestinationPath: sha)
    if rename(tmp.path, link.path) != 0 {
      let e = errno
      try? FileManager.default.removeItem(at: tmp)
      throw Failure.rename(e)
    }
  }

  /// After Nova kept stopping: where to go back to, or nil when the app shouldn't. Only while the switch to the release
  /// that keeps stopping is fresh, and only from that release: what ran before it, or the checkout after the first switch.
  public static func autoRollbackTarget(_ home: URL, now: Date = Date()) -> Target? {
    guard let r = record(home), let p = r.pending, isSha(p.sha), current(home) == p.sha else { return nil }
    let age = now.timeIntervalSince1970 - p.switchedAt / 1000
    guard age >= 0, age < pendingWindow else { return nil }
    guard let prev = r.previous else { return .checkout }
    return prev != p.sha && isRelease(home, prev) ? .release(prev) : nil
  }

  /// Goes back: points `current` at the target, and leaves Nova a note of it with the log's last lines.
  public static func rollBack(_ home: URL, to target: Target, by: String, log: String? = nil, now: Date = Date()) throws {
    let from = current(home)
    switch target {
    case .release(let sha): try point(home, to: sha)
    case .checkout: try point(home, to: nil)
    }
    var to: Any = NSNull()
    if case .release(let sha) = target { to = sha }
    var note: [String: Any] = ["from": from ?? NSNull(), "to": to, "at": Int(now.timeIntervalSince1970 * 1000), "by": by]
    if by == "app" { note["why"] = "it kept stopping" }
    if let log, !log.isEmpty { note["log"] = log }
    let data = try JSONSerialization.data(withJSONObject: note, options: [.prettyPrinted, .sortedKeys])
    try data.write(to: dir(home).appendingPathComponent("rolled-back.json"), options: .atomic)
  }
}
