// Draws Nova's icons from Nova itself: the sphere of the night sky on Home (web/nova-sphere.js), drawn by WebKit as the
// page draws it, at rest (where reduced motion holds it: Orion, Sirius and the winter Milky Way), with the dark theme's
// rim and halo (web/app.css). Every icon is cut from that one picture, so none of them drifts from Home or from another:
//   mac/AppIcon.png         the Mac app's icon, the sphere on Apple's rounded square; build.sh makes AppIcon.icns of it
//   mac/Sphere.png          the sphere alone, for the app's menu bar panel and start screen
//   web/phone/icon-180.png  the iPhone's Home Screen icon, and icon-512.png the manifest's: opaque, as iOS wants them
//   web/nova-mark.png       the mark beside Nova's name in the control center, and its favicon
// They are committed, so building the app needs none of this. Run it again when the sphere's look changes:
//   swift mac/tools/make-icon.swift
// WebKit needs WebGL for it, which a Mac signed in to its desktop has; without it the tool stops rather than draw a disc.
import AppKit
import WebKit

// Nova's folder, from where this file is: mac/tools/make-icon.swift
let root = URL(fileURLWithPath: #filePath).standardizedFileURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
let web = root.appendingPathComponent("web", isDirectory: true)

func fail(_ why: String) -> Never {
  FileHandle.standardError.write(Data("make-icon: \(why)\n".utf8))
  exit(1)
}

// The page: the control center's styles and the sphere, with nothing else on it.
let page = """
<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head>
<body><script type="module" src="/nova-sphere.js"></script><script type="module" src="/make-icon.js"></script></body></html>
"""
// What runs in it: the sphere drawn once at 1024 px, then each icon cut from it, handed back as raw RGBA pixels.
let script = #"""
const N = 1024;
const pad = n => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = n; return { canvas, ctx: canvas.getContext('2d') }; };
/** A picture scaled down to n px, halving at a time so every pixel of it counts. */
const scaled = (src, n) => {
  let cur = src;
  for (const next of [...function* () { for (let w = src.width / 2; w >= n; w /= 2) yield w; }(), n]) {
    if (cur.width === next) continue;
    const { canvas, ctx } = pad(next);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cur, 0, 0, next, next);
    cur = canvas;
  }
  return cur;
};
const pixels = (canvas, opaque) => {
  const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  let s = '';
  for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode.apply(null, data.subarray(i, i + 0x8000));
  return { size: canvas.width, opaque, rgba: btoa(s) };
};

window.draw = async () => {
  await customElements.whenDefined('nova-sphere');
  const el = document.createElement('nova-sphere');
  // half its pixels in CSS pixels, drawn at twice that as on a Retina screen: its stars come out the size Home has them
  el.style.width = el.style.height = `${N / 2}px`;
  document.body.append(el);
  const gl = el.querySelector('canvas');
  if (el.classList.contains('flat') || gl?.width !== N) throw new Error('WebKit has no WebGL here, so the sphere was drawn flat');
  // copied in the task it was drawn in, before the page shows the frame and lets it go
  const sphere = pad(N);
  sphere.ctx.drawImage(gl, 0, 0);
  const mid = sphere.ctx.getImageData(N / 2, N / 2, 1, 1).data;
  if (mid[3] < 250 || mid[0] + mid[1] + mid[2] < 12) throw new Error('the sphere came out blank');

  const css = getComputedStyle(el), bg = css.getPropertyValue('--bg').trim(), halo = css.getPropertyValue('--sphere-halo').trim();
  const clear = halo.replace(/^rgba\((.+),\s*[\d.]+\)$/, 'rgba($1, 0)');
  if (!bg || clear === halo) throw new Error(`unexpected theme colours: --bg ${bg}, --sphere-halo ${halo}`);
  /** The sphere as Home shows it, in a box w px wide round (x, y): its halo (nova-sphere::before, 6% past the box all round, the halo's colour 72% of the way out, then fading), then the sphere. */
  const home = (ctx, x, y, w) => {
    const r = 0.56 * w, g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0.72, halo);
    g.addColorStop(1, clear);
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
    ctx.drawImage(sphere.canvas, x - w / 2, y - w / 2, w, w);
  };

  // the Mac's: Apple's rounded square on the 1024 grid, 824 px with corners of 186, a shadow under it and a hairline edge
  const mac = pad(N), square = new Path2D();
  square.roundRect(100, 100, 824, 824, 186);
  mac.ctx.save();
  Object.assign(mac.ctx, { shadowColor: 'rgba(0,0,0,.45)', shadowBlur: 28, shadowOffsetY: 10, fillStyle: bg });
  mac.ctx.fill(square);
  mac.ctx.restore();
  mac.ctx.save();
  mac.ctx.clip(square);
  home(mac.ctx, N / 2, N / 2, 760);
  mac.ctx.restore();
  Object.assign(mac.ctx, { lineWidth: 2, strokeStyle: 'rgba(255,255,255,.1)' });
  mac.ctx.stroke(square);
  // the phone's: the page's own black to the edges, which iOS rounds
  const phone = pad(N);
  phone.ctx.fillStyle = bg;
  phone.ctx.fillRect(0, 0, N, N);
  home(phone.ctx, N / 2, N / 2, 880);

  return {
    'mac/AppIcon.png': pixels(mac.canvas, false),
    'mac/Sphere.png': pixels(scaled(sphere.canvas, 512), false),
    'web/phone/icon-512.png': pixels(scaled(phone.canvas, 512), true),
    'web/phone/icon-180.png': pixels(scaled(phone.canvas, 180), true),
    'web/nova-mark.png': pixels(scaled(sphere.canvas, 128), false),
  };
};
"""#

/// Serves the page, its script, and the control center's own styles and scripts from web/.
final class Files: NSObject, WKURLSchemeHandler {
  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    let url = task.request.url!, path = url.path
    let file = web.appendingPathComponent(String(path.dropFirst())).standardizedFileURL
    let body: Data? = switch path {
    case "/": Data(page.utf8)
    case "/make-icon.js": Data(script.utf8)
    default: file.path.hasPrefix(web.path + "/") ? try? Data(contentsOf: file) : nil
    }
    guard let body else { task.didFailWithError(URLError(.fileDoesNotExist)); return }
    let type = path == "/" ? "text/html" : path.hasSuffix(".css") ? "text/css" : "text/javascript"
    task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "\(type); charset=utf-8"])!)
    task.didReceive(body)
    task.didFinish()
  }
  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

/// An icon's pixels as a PNG in sRGB: RGB when it is opaque, RGBA when it isn't.
func png(_ size: Int, _ rgba: Data, opaque: Bool) -> Data {
  let alpha = opaque ? CGImageAlphaInfo.noneSkipLast : CGImageAlphaInfo.last
  guard rgba.count == size * size * 4, let image = CGImage(width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: size * 4,
    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGBitmapInfo(rawValue: alpha.rawValue).union(.byteOrder32Big),
    provider: CGDataProvider(data: rgba as CFData)!, decode: nil, shouldInterpolate: false, intent: .defaultIntent) else { fail("an icon came back the wrong size") }
  let out = NSMutableData()
  let dest = CGImageDestinationCreateWithData(out, "public.png" as CFString, 1, nil)!
  CGImageDestinationAddImage(dest, image, nil)
  guard CGImageDestinationFinalize(dest) else { fail("couldn't write a PNG") }
  return out as Data
}

final class Loaded: NSObject, WKNavigationDelegate {
  let then: () -> Void
  init(then: @escaping () -> Void) { self.then = then }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { then() }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail("the page failed: \(error.localizedDescription)") }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail("the page failed: \(error.localizedDescription)") }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.setURLSchemeHandler(Files(), forURLScheme: "nova-icon")
// the sphere at rest, as reduced motion holds it, and at twice its CSS pixels
config.userContentController.addUserScript(WKUserScript(source: """
  Object.defineProperty(window, 'devicePixelRatio', { get: () => 2 });
  const media = window.matchMedia.bind(window);
  window.matchMedia = q => /prefers-reduced-motion/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : media(q);
  """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 600, height: 600), configuration: config)
// WebKit draws a page only in a window, so it gets one, off every screen
let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 600, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
window.contentView = view
window.orderBack(nil)

let loaded = Loaded {
  Task { @MainActor in
    do {
      // WebKit can say the page has loaded before its module scripts have run
      let draw = """
        for (let i = 0; typeof window.draw !== 'function'; i++) {
          if (i === 600) throw new Error('the page never ran its script');
          await new Promise(r => setTimeout(r, 50));
        }
        return await window.draw();
        """
      guard let icons = try await view.callAsyncJavaScript(draw, contentWorld: .page) as? [String: [String: Any]] else { fail("the page drew nothing") }
      for (name, icon) in icons.sorted(by: { $0.key < $1.key }) {
        guard let size = icon["size"] as? Int, let opaque = icon["opaque"] as? Bool, let b64 = icon["rgba"] as? String, let rgba = Data(base64Encoded: b64) else { fail("\(name) came back malformed") }
        let out = root.appendingPathComponent(name)
        try png(size, rgba, opaque: opaque).write(to: out)
        print("wrote \(name) (\(size) px)")
      }
      exit(0)
    } catch {
      fail("drawing failed: \(error)")
    }
  }
}
view.navigationDelegate = loaded
view.load(URLRequest(url: URL(string: "nova-icon://nova/")!))
DispatchQueue.main.asyncAfter(deadline: .now() + 90) { fail("timed out waiting for WebKit") }
app.run()
