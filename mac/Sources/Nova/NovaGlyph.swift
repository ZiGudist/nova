import AppKit
import SwiftUI

/// Nova as Home shows it, for the menu bar panel and the start screen: its sphere of the night sky, the picture
/// mac/tools/make-icon.swift draws of web/nova-sphere.js along with the app's icon (Sphere.png in the app's resources).
/// Its glow turns gold and breathes when you're needed, and it goes grey when Nova is off.
struct NovaGlyph: View {
  enum Tone { case calm, alert, off }
  var tone: Tone = .calm
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  /// The sphere, from the app's resources; a build without them (`swift run`) shows a plain disc in its colours.
  private static let sphere = Bundle.main.image(forResource: "Sphere")
  private static let gold = Color(red: 1, green: 0.79, blue: 0.3)

  var body: some View {
    let still = reduceMotion || tone != .alert
    TimelineView(.animation(minimumInterval: 1 / 30, paused: still)) { tl in
      let breath = still ? 0.5 : 0.5 + 0.5 * sin(tl.date.timeIntervalSinceReferenceDate * 2.4)
      picture
        .grayscale(tone == .off ? 1 : 0)
        .opacity(tone == .off ? 0.55 : 1)
        .shadow(color: tone == .alert ? Self.gold.opacity(0.45 + 0.4 * breath) : .clear, radius: 5 + 7 * breath)
    }
  }

  @ViewBuilder private var picture: some View {
    if let sphere = Self.sphere {
      Image(nsImage: sphere).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
    } else {
      // the control center's own disc for when it can't draw the sphere (nova-sphere.flat in web/app.css)
      Circle()
        .fill(EllipticalGradient(stops: [.init(color: Color(red: 0.29, green: 0.25, blue: 0.62), location: 0), .init(color: Color(red: 0.11, green: 0.11, blue: 0.32), location: 0.46), .init(color: Color(red: 0.03, green: 0.03, blue: 0.1), location: 0.78)], center: UnitPoint(x: 0.36, y: 0.3), endRadiusFraction: 1))
        .aspectRatio(1, contentMode: .fit)
        .scaleEffect(0.88)
    }
  }
}

enum MenuBarIcon {
  /// Nova's sphere as a small template image, so it follows the menu bar's colours: a disc with the Milky Way across it,
  /// from lower left to upper right as the sphere at rest has it, and three of its stars.
  static let image: NSImage = {
    let img = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
      NSColor.black.withAlphaComponent(0.85).set()
      NSBezierPath(ovalIn: NSRect(x: 2, y: 2, width: 14, height: 14)).fill()
      // the band and the stars are cut out of it
      NSGraphicsContext.current?.compositingOperation = .destinationOut
      let turn = NSAffineTransform()
      turn.translateX(by: 9, yBy: 9)
      turn.rotate(byDegrees: -38)
      turn.translateX(by: -9, yBy: -9)
      let band = NSBezierPath(rect: NSRect(x: -2, y: 7.9, width: 22, height: 2.2))
      band.transform(using: turn as AffineTransform)
      NSColor.black.withAlphaComponent(0.55).set()
      band.fill()
      NSColor.black.set()
      for (x, y, r) in [(6.2, 6.4, 0.9), (12.0, 12.3, 0.9), (12.5, 6.2, 0.65)] as [(CGFloat, CGFloat, CGFloat)] {
        NSBezierPath(ovalIn: NSRect(x: x - r, y: y - r, width: 2 * r, height: 2 * r)).fill()
      }
      return true
    }
    img.isTemplate = true
    return img
  }()
}
