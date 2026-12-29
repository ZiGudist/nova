import Foundation
import NovaReleases

/// Where Nova lives on this Mac. The app bundle is a window onto a Nova folder, not a copy of it: Nova's own release
/// that ~/.nova/releases/current names, built by Nova from GitHub's main, or before the first one the checkout
/// build.sh wrote into Info.plist. A novaRoot default overrides both, and then the app starts that folder as it is.
enum Paths {
  static var root: URL {
    if let s = UserDefaults.standard.string(forKey: "novaRoot"), !s.isEmpty { return URL(fileURLWithPath: s) }
    if let r = Releases.currentRoot(home) { return r }
    return checkout
  }

  /// The checkout build.sh was run in: where Nova runs from until its first release.
  static var checkout: URL {
    if let s = Bundle.main.object(forInfoDictionaryKey: "NovaRoot") as? String, !s.isEmpty { return URL(fileURLWithPath: s) }
    return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("nova")
  }

  /// Whether the app starts Nova's releases, and so may switch and roll them back: always, but under a novaRoot default.
  static var startsReleases: Bool { (UserDefaults.standard.string(forKey: "novaRoot") ?? "").isEmpty }

  /// Nova's live config: in Nova's own folder once the first switch moved it there, else the checkout's. A release's own
  /// nova.config.json is main's committed copy, which Nova never reads, so neither does the app: nil, and the defaults.
  static var config: URL? {
    let live = home.appendingPathComponent("nova.config.json")
    if FileManager.default.fileExists(atPath: live.path) { return live }
    if startsReleases && Releases.currentRoot(home) != nil { return nil }
    return root.appendingPathComponent("nova.config.json")
  }

  static var node: String {
    let candidates = [
      UserDefaults.standard.string(forKey: "novaNode"),
      Bundle.main.object(forInfoDictionaryKey: "NovaNode") as? String,
      "/opt/homebrew/bin/node", "/usr/local/bin/node",
    ]
    for c in candidates.compactMap({ $0 }) where FileManager.default.isExecutableFile(atPath: c) { return c }
    return "/opt/homebrew/bin/node"
  }

  /// Same order as Nova's own toolPath(): Homebrew first, so git and gh are the Homebrew ones.
  static let toolPath = "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

  static var home: URL {
    if let s = ProcessInfo.processInfo.environment["NOVA_HOME"], !s.isEmpty { return URL(fileURLWithPath: (s as NSString).expandingTildeInPath) }
    return URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".nova")
  }

  static var log: URL { home.appendingPathComponent("daemon.log") }

  static var port: Int {
    guard let url = config, let data = try? Data(contentsOf: url),
          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let port = json["port"] as? Int else { return 4747 }
    return port
  }

  /// The server only answers to 127.0.0.1 and localhost, so the app always uses this origin.
  static var base: URL { URL(string: "http://127.0.0.1:\(port)/")! }

  static var token: String? {
    (try? String(contentsOf: home.appendingPathComponent("token"), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func openLog() -> FileHandle? {
    try? FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    if !FileManager.default.fileExists(atPath: log.path) { FileManager.default.createFile(atPath: log.path, contents: nil) }
    guard let h = try? FileHandle(forWritingTo: log) else { return nil }
    h.seekToEndOfFile()
    return h
  }

  static func logTail(_ lines: Int = 12) -> String {
    guard let text = try? String(contentsOf: log, encoding: .utf8) else { return "" }
    return text.split(separator: "\n", omittingEmptySubsequences: false).suffix(lines).joined(separator: "\n")
  }
}

enum Shell {
  /// Runs a short command and returns its output. Only for quick lookups like lsof and ps.
  static func run(_ tool: String, _ args: [String]) -> String {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: tool)
    p.arguments = args
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return "" }
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return String(data: data, encoding: .utf8) ?? ""
  }
}
