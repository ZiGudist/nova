import Foundation
import SwiftUI
import XCTest
@testable import Nova

/// What an account's row in the menu says, from the same JSON /api/state serves: an API key has no limits, so its words stand alone.
final class MenuAccountsTests: XCTestCase {
  private func usage(_ json: String) throws -> NovaSnapshot.Usage {
    try JSONDecoder().decode(NovaSnapshot.Usage.self, from: Data(json.utf8))
  }

  func testAKeySavedSaysAPIKeyWithNoBar() throws {
    let u = try usage(#"{"account":"k","label":"Keyed","fiveHour":null,"sevenDay":null,"status":"api-key","auth":"apiKey","key":"saved","spend":{"week":1.5,"all":2}}"#)
    XCTAssertEqual(u.line, "API key")
    XCTAssertFalse(u.hasLimits)
  }

  func testNoKeySaysNoAPIKeyYetWithNoBar() throws {
    let u = try usage(#"{"account":"k","label":"Keyed","fiveHour":null,"sevenDay":null,"status":"no-key","auth":"apiKey","key":null}"#)
    XCTAssertEqual(u.line, "no API key yet")
    XCTAssertFalse(u.hasLimits)
  }

  func testALoginKeepsItsWordsAndBar() throws {
    let u = try usage(#"{"account":"p","label":"Personal","fiveHour":0.1,"sevenDay":0.25,"status":"allowed"}"#)
    XCTAssertEqual(u.line, "week 25% · 5h 10%")
    XCTAssertTrue(u.hasLimits)
    let out = try usage(#"{"account":"w","label":"Work","status":"signed-out"}"#)
    XCTAssertEqual(out.line, "not signed in")
    XCTAssertTrue(out.hasLimits)
    let unread = try usage(#"{"account":"w","label":"Work"}"#)
    XCTAssertEqual(unread.line, "week – · 5h –")
  }

  /// The row itself, as SwiftUI draws it: a login's has its bar under the words, and a key's is only as tall as its words.
  @MainActor
  func testTheRowsDrawNoBarOnAKey() throws {
    let height = { (u: NovaSnapshot.Usage) -> CGFloat in
      let r = ImageRenderer(content: AccountRow(u: u).frame(width: 300))
      r.scale = 2
      return try! XCTUnwrap(r.nsImage).size.height
    }
    let login = height(try usage(#"{"account":"p","label":"Personal","fiveHour":0.1,"sevenDay":0.25,"status":"allowed"}"#))
    let key = height(try usage(#"{"account":"k","label":"Keyed","status":"api-key","auth":"apiKey"}"#))
    let noKey = height(try usage(#"{"account":"k","label":"Keyed","status":"no-key","auth":"apiKey"}"#))
    XCTAssertEqual(key, noKey)
    XCTAssertGreaterThan(login, key + 2, "a login's row is taller by its bar")
    if let dir = ProcessInfo.processInfo.environment["NOVA_MENU_SHOTS"] {
      for (name, json) in [("login", #"{"account":"p","label":"Personal","fiveHour":0.1,"sevenDay":0.25,"status":"allowed"}"#), ("key", #"{"account":"k","label":"Keyed","status":"api-key","auth":"apiKey"}"#), ("no-key", #"{"account":"k","label":"Keyed","status":"no-key","auth":"apiKey"}"#)] {
        let r = ImageRenderer(content: AccountRow(u: try usage(json)).frame(width: 300).padding(8).background(.white))
        r.scale = 2
        let rep = NSBitmapImageRep(data: r.nsImage!.tiffRepresentation!)!
        try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
      }
    }
  }
}
