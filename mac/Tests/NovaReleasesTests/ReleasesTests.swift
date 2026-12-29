import Foundation
import XCTest
@testable import NovaReleases

/// Nova.app's side of Nova's releases: it starts `current`, goes back from a fresh release that keeps stopping, and
/// rolls back from its menu, only ever to a release Nova's own record keeps.
final class ReleasesTests: XCTestCase {
  private var home: URL!
  private let a = String(repeating: "a", count: 40), b = String(repeating: "b", count: 40), c = String(repeating: "c", count: 40)

  override func setUpWithError() throws {
    home = FileManager.default.temporaryDirectory.appendingPathComponent("nova-releases-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: Releases.dir(home), withIntermediateDirectories: true)
  }
  override func tearDownWithError() throws { try? FileManager.default.removeItem(at: home) }

  /// A release folder with Nova's main.ts in it.
  private func release(_ sha: String) throws {
    let src = Releases.dir(home).appendingPathComponent(sha).appendingPathComponent("src")
    try FileManager.default.createDirectory(at: src, withIntermediateDirectories: true)
    try "// nova".write(to: src.appendingPathComponent("main.ts"), atomically: true, encoding: .utf8)
  }
  private func record(_ json: String) throws {
    try json.write(to: Releases.dir(home).appendingPathComponent("releases.json"), atomically: true, encoding: .utf8)
  }
  private func link(_ to: String) throws {
    try FileManager.default.createSymbolicLink(atPath: Releases.dir(home).appendingPathComponent("current").path, withDestinationPath: to)
  }
  private func note() throws -> [String: Any] {
    let data = try Data(contentsOf: Releases.dir(home).appendingPathComponent("rolled-back.json"))
    return try JSONSerialization.jsonObject(with: data) as! [String: Any]
  }
  private var noteExists: Bool { FileManager.default.fileExists(atPath: Releases.dir(home).appendingPathComponent("rolled-back.json").path) }
  private func ms(_ d: Date) -> Int { Int(d.timeIntervalSince1970 * 1000) }

  func testAFreshReleaseThatKeepsStoppingGoesBackToThePreviousOneWithTheLog() throws {
    try release(a); try release(b); try link(b)
    let now = Date()
    try record(#"{"releases":[{"sha":"\#(a)","builtAt":1,"prs":[],"dbFormat":1},{"sha":"\#(b)","builtAt":2,"prs":[{"number":62,"title":"Markdown"}],"dbFormat":1}],"previous":"\#(a)","pending":{"sha":"\#(b)","from":"\#(a)","switchedAt":\#(ms(now.addingTimeInterval(-90))),"kind":"update","by":"Owner"}}"#)
    XCTAssertEqual(Releases.currentRoot(home)?.lastPathComponent, b, "the app starts the release current names")
    let target = Releases.autoRollbackTarget(home, now: now)
    XCTAssertEqual(target, .release(a))
    try Releases.rollBack(home, to: target!, by: "app", log: "Error: boom\n    at main.ts:1", now: now)
    XCTAssertEqual(Releases.current(home), a, "current points at the release that ran before")
    XCTAssertEqual(Releases.currentRoot(home)?.lastPathComponent, a, "so the app starts it next")
    let n = try note()
    XCTAssertEqual(n["from"] as? String, b)
    XCTAssertEqual(n["to"] as? String, a)
    XCTAssertEqual(n["by"] as? String, "app")
    XCTAssertEqual(n["log"] as? String, "Error: boom\n    at main.ts:1", "Nova says the log's last lines")
    // the release it went back to stopping as well is no reason to go anywhere else: current no longer names the fresh one
    XCTAssertNil(Releases.autoRollbackTarget(home, now: now))
  }

  func testAfterTheFirstSwitchItGoesBackToTheCheckout() throws {
    try release(b); try link(b)
    let now = Date()
    try record(#"{"releases":[{"sha":"\#(b)","builtAt":2}],"previous":null,"pending":{"sha":"\#(b)","from":"\#(c)","switchedAt":\#(ms(now.addingTimeInterval(-30))),"kind":"update","by":"Owner"}}"#)
    XCTAssertEqual(Releases.autoRollbackTarget(home, now: now), .checkout)
    try Releases.rollBack(home, to: .checkout, by: "app", log: "x", now: now)
    XCTAssertNil(Releases.current(home))
    XCTAssertNil(Releases.currentRoot(home), "no current: the app starts the checkout again")
    XCTAssertTrue((try note())["to"] is NSNull)
  }

  func testNoGoingBackOutsideAFreshSwitch() throws {
    try release(a); try release(b); try link(b)
    let now = Date()
    // switched 11 minutes ago: it held long enough, so its stops are something else
    try record(#"{"releases":[{"sha":"\#(a)","builtAt":1},{"sha":"\#(b)","builtAt":2}],"previous":"\#(a)","pending":{"sha":"\#(b)","from":"\#(a)","switchedAt":\#(ms(now.addingTimeInterval(-660)))}}"#)
    XCTAssertNil(Releases.autoRollbackTarget(home, now: now))
    // no pending switch at all
    try record(#"{"releases":[{"sha":"\#(a)","builtAt":1},{"sha":"\#(b)","builtAt":2}],"previous":"\#(a)","pending":null}"#)
    XCTAssertNil(Releases.autoRollbackTarget(home, now: now))
    // the pending switch is to a release current doesn't name
    try record(#"{"releases":[{"sha":"\#(a)","builtAt":1},{"sha":"\#(b)","builtAt":2}],"previous":"\#(b)","pending":{"sha":"\#(a)","from":"\#(b)","switchedAt":\#(ms(now))}}"#)
    XCTAssertNil(Releases.autoRollbackTarget(home, now: now))
    // the previous release isn't there any more
    try record(#"{"releases":[{"sha":"\#(b)","builtAt":2}],"previous":"\#(c)","pending":{"sha":"\#(b)","from":"\#(c)","switchedAt":\#(ms(now))}}"#)
    XCTAssertNil(Releases.autoRollbackTarget(home, now: now))
    XCTAssertEqual(Releases.current(home), b)
    XCTAssertFalse(noteExists, "nothing was written")
  }

  func testOnlyReleasesNovaKeepsAreEverStartedOrRolledBackTo() throws {
    try release(a); try release(b)
    // a record naming a path, or a link to one, leads nowhere
    try record(#"{"releases":[{"sha":"../../../tmp/evil","builtAt":9},{"sha":"\#(a)","builtAt":1},{"sha":"\#(b)","builtAt":2,"bad":{"at":3,"why":"it kept stopping"}},{"sha":"\#(c)","builtAt":3}],"previous":"../../../tmp/evil","pending":{"sha":"\#(b)","switchedAt":\#(ms(Date()))}}"#)
    try link("../../../tmp")
    XCTAssertNil(Releases.current(home), "a link to anything but a release folder isn't current")
    XCTAssertNil(Releases.currentRoot(home))
    XCTAssertEqual(Releases.kept(home).map(\.sha), [a], "kept: there, not bad, never a path, newest first")
    XCTAssertThrowsError(try Releases.point(home, to: "../../../tmp/evil"))
    XCTAssertThrowsError(try Releases.point(home, to: c), "a release Nova lists but doesn't have")
    try FileManager.default.removeItem(at: Releases.dir(home).appendingPathComponent("current"))
    try link(b)
    XCTAssertNil(Releases.autoRollbackTarget(home), "a previous that is a path is never gone back to")
    try Releases.point(home, to: a)
    XCTAssertEqual(Releases.current(home), a)
  }

  func testKeptLeavesOutTheRunningReleaseAndOnesThatCantReadTheDatabase() throws {
    try release(a); try release(b); try release(c); try link(c)
    try record(#"{"releases":[{"sha":"\#(a)","builtAt":1,"dbFormat":1},{"sha":"\#(b)","builtAt":2,"dbFormat":2},{"sha":"\#(c)","builtAt":3,"dbFormat":2}],"previous":"\#(b)","pending":null,"dbFormat":2}"#)
    XCTAssertEqual(Releases.kept(home).map(\.sha), [b], "c runs, and a knows an older database format")
  }

  func testTheMenusRollBackWorksWithNoNovaRunning() throws {
    try release(a); try release(b); try link(b)
    try record(#"{"releases":[{"sha":"\#(a)","builtAt":1},{"sha":"\#(b)","builtAt":2}],"previous":"\#(a)","pending":null}"#)
    try Releases.rollBack(home, to: .release(a), by: "menu")
    XCTAssertEqual(Releases.current(home), a)
    let n = try note()
    XCTAssertEqual(n["by"] as? String, "menu")
    XCTAssertEqual(n["from"] as? String, b)
    XCTAssertNil(n["log"])
  }
}
