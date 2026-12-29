// Nova on Home: a sphere of the night sky, turning slowly. Its stars are the real ones, the brightest of the Yale Bright
// Star Catalogue (web/stars.js), each where it is in the sky, as large and as bright as its magnitude and coloured by its
// B−V; the Milky Way runs along the real galactic plane, with clouds of deep blue, violet and magenta about it. The sky
// reads as it does from the Earth, constellations the right way round, and it turns west as the sky does.
//   <nova-sphere></nova-sphere>
// WebGL1, with nothing from outside Nova. The galaxy is painted once into a texture, so a frame only turns it. Nothing
// is drawn while the page is hidden or the sphere is out of view (Home not showing, or scrolled away); reduced motion
// holds it still. Without WebGL it is a plain disc in the same colours.
// It answers a hand. A tap is a `tap` event (Home calls with it), as are Enter and the space bar; a drag turns the
// sky under the finger and lets it coast, and the arrow keys give it a push. The page says what Nova is doing on the
// element: data-call (a call with Nova: calling, live, waiting, muted) and data-busy (Nova thinking) quicken its turn
// and light its rim, data-lit (the owner talks with Nova) lights it steadily, and on a call `level`, a function the page
// sets, gives the voices' loudness, which its rim and halo follow.
// Nubla, the owner's secretary, who answers them first, is a small bright orb beside it: <nubla-orb>, at the end of this file.
// Nova's icons are drawn from it (the Mac app's, the phone's Home Screen icons and the mark beside Nova's name): after
// changing how it looks, run `swift mac/tools/make-icon.swift` and commit what it writes.
import { STARS } from './stars.js';

const DEG = Math.PI / 180;
// a turn every two and a half minutes; the north pole leans toward you and to one side, as a globe's does
const TURN_S = 150, TILT = 20 * DEG, ROLL = -16 * DEG;
/** The most frames a second the sphere is drawn: its slow turn looks the same at 30, and more would only spend the battery. */
export const FPS = 30;
/** The most while a hand turns it, it coasts, or a call is on: a finger, or a voice, needs the display's own pace. */
export const FPS_LIVE = 60;
/** Whether a frame is due at `fps`, a moment's leeway allowed so a display's own frames line up with it. */
export const due = (now, last, fps = FPS) => now - last >= 1000 / fps - 1;
// where the turn starts, and where it stays under reduced motion: Orion, Sirius and the winter Milky Way
const START = 84;
// the sphere's radius as a share of half the canvas; the rest is room for its rim light
const R = 0.88;
const DPR_MAX = 2;
const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
const reduced = () => !!motion?.matches;
const pixelRatio = () => Math.min(DPR_MAX, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1);

/**
 * A place in the sky as a point on the unit sphere, from its right ascension and declination in degrees: x toward
 * RA 0h on the celestial equator, y toward RA 6h, z toward the north celestial pole.
 */
export function skyPoint(ra, dec) {
  const a = ra * DEG, d = dec * DEG;
  return [Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d)];
}

/**
 * The turn of the sky to the view, as rows: view = M · sky, with x to the right, y up and z toward you. The sky at
 * right ascension `turn` faces you, north up and east to the left, as from the Earth: so M is a mirror (its
 * determinant is −1), and the sky turns west as `turn` grows. Then the pole leans toward you, and to one side.
 */
export function viewMatrix(turn) {
  const a = turn * DEG, sa = Math.sin(a), ca = Math.cos(a);
  let m = [[sa, -ca, 0], [0, 0, 1], [ca, sa, 0]];
  const ct = Math.cos(TILT), st = Math.sin(TILT), cr = Math.cos(ROLL), sr = Math.sin(ROLL);
  m = [m[0], m[1].map((y, i) => y * ct - m[2][i] * st), m[1].map((y, i) => y * st + m[2][i] * ct)];
  return [m[0].map((x, i) => x * cr - m[1][i] * sr), m[0].map((x, i) => x * sr + m[1][i] * cr), m[2]];
}

// a black body's colour at each temperature, in sRGB with a D65 white, from 3,000 K to 30,000 K
const BLACKBODY = [[3000, 255, 180, 107], [3500, 255, 196, 137], [4000, 255, 209, 163], [4500, 255, 219, 186], [5000, 255, 228, 206], [5500, 255, 236, 224], [6000, 255, 243, 239],
  [6500, 255, 249, 253], [7000, 245, 243, 255], [8000, 227, 233, 255], [9000, 214, 225, 255], [10000, 204, 219, 255], [12000, 191, 211, 255], [15000, 179, 204, 255], [20000, 168, 197, 255], [30000, 159, 191, 255]];
/** A star's temperature from its B−V colour index (Ballesteros 2012). */
const kelvin = bv => 4600 * (1 / (0.92 * bv + 1.7) + 1 / (0.92 * bv + 0.62));
/**
 * A star's colour, RGB from 0 to 1, from its B−V colour index: blue-white for the hottest, through white, to orange for
 * the coolest. Half again as saturated as the eye sees them, so the colours show at this size; white without a B−V.
 */
export function starColor(bv) {
  if (bv == null) return [1, 1, 1];
  const t = kelvin(Math.min(2, Math.max(-0.4, bv)));
  let i = 1;
  while (i < BLACKBODY.length - 1 && BLACKBODY[i][0] < t) i++;
  const [t0, ...a] = BLACKBODY[i - 1], [t1, ...b] = BLACKBODY[i];
  const k = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
  const c = a.map((x, j) => (x + (b[j] - x) * k) / 255), grey = (c[0] + c[1] + c[2]) / 3;
  return c.map(x => Math.min(1, Math.max(0, grey + (x - grey) * 1.5)));
}
/**
 * How a star of visual magnitude m is drawn: its size in CSS pixels on a sphere 480 wide, and its brightness, from about
 * half for the faintest here (4.9) to a little over one for Sirius (−1.46), whose light spills into its glow.
 */
export function starLook(m) {
  const t = Math.min(1, Math.max(0, (4.9 - m) / 6.36));
  return [2.4 + 12 * t ** 1.8, 0.55 + 0.85 * t];
}

// ---------- a hand on it ----------
/** A press that moves less than this, in CSS pixels, is a tap; one that moves further turns the sphere. */
export const TAP_PX = 6;
/** How far the sky turns, in degrees, for a move of dx CSS pixels on a sphere r pixels in radius: what was under the finger stays under it. */
export const turnFor = (dx, r) => (dx / Math.max(1, r)) * (180 / Math.PI);
/** Momentum after a drag: a speed in degrees a second, dt seconds on. It halves every 0.4 seconds. */
export const coast = (speed, dt) => speed * 0.5 ** (dt / 0.4);
// the fastest a flick sends it, in degrees a second
const SPIN_MAX = 540;
/**
 * One press on the sphere, from down to up. `move` gives how far the sky turns since the last move, nothing until the
 * press has gone past TAP_PX; `up` says whether it was a tap, and the speed the sky had as the finger let go (none if
 * the finger had stopped first).
 */
export class Press {
  constructor(x, y, t, r) { this.x0 = x; this.y0 = y; this.x = x; this.t = t; this.r = r; this.dragging = false; this.speed = 0; }
  move(x, y, t) {
    if (!this.dragging && Math.hypot(x - this.x0, y - this.y0) < TAP_PX) return 0;
    this.dragging = true;
    const d = turnFor(x - this.x, this.r);
    // the speed follows the latest moves most
    this.speed = Math.max(-SPIN_MAX, Math.min(SPIN_MAX, this.speed * 0.4 + ((d * 1000) / Math.max(1, t - this.t)) * 0.6));
    this.x = x; this.t = t;
    return d;
  }
  up(t) { return { tap: !this.dragging, speed: this.dragging && t - this.t < 80 ? this.speed : 0 }; }
}

// ---------- the shaders ----------
const HIGH = '#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\n';
const QUAD = 'attribute vec2 aQuad; varying vec2 vP; void main() { vP = aQuad; gl_Position = vec4(aQuad, 0.0, 1.0); }';
// the galaxy, painted once: a texture in right ascension (across) and declination (up), as skyPoint() has the sky
const PAINT = `${HIGH}
uniform vec2 uSize;
const float PI = 3.14159265;
// the sky's axes to the galaxy's (J2000): toward its centre in Sagittarius, toward l = 90°, and its north pole
const mat3 GAL = mat3(-0.0548755604, 0.4941094279, -0.8676661490, -0.8734370902, -0.4448296300, -0.1980763734, -0.4838350155, 0.7469822445, 0.4559837762);
float hash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
// octaves stop before they are finer than a few texels, which would show as grain once the sphere magnifies them
float fbm(vec3 p, int octaves) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 6; i++) { if (i >= octaves) break; s += a * noise(p); p = p * 2.03 + vec3(3.1, 1.7, 4.3); a *= 0.5; }
  return s;
}
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  float ra = uv.x * 2.0 * PI, dec = (uv.y - 0.5) * PI;
  vec3 s = vec3(cos(dec) * cos(ra), cos(dec) * sin(ra), sin(dec));
  vec3 g = GAL * s;
  float b = asin(clamp(g.z, -1.0, 1.0)), l = atan(g.y, g.x);
  // deep space, never quite black: blue to violet over the widest scales
  vec3 col = mix(vec3(0.026, 0.036, 0.12), vec3(0.08, 0.05, 0.2), smoothstep(0.3, 0.7, fbm(s * 1.4 + vec3(7.1, 2.3, 5.9), 3)));
  // the Milky Way: a band along the galactic equator, brighter and wider toward its centre, in clumps, with dark lanes
  float toward = 0.5 + 0.5 * cos(l);
  float width = mix(0.12, 0.21, toward * toward);
  float band = exp(-b * b / (width * width)) * mix(0.5, 1.0, toward);
  float bulge = exp(-l * l / 0.16 - b * b / 0.022);
  float glow = band * (0.45 + 0.9 * fbm(g * 6.0, 4)) + bulge * 0.8 + exp(-b * b / 0.2) * 0.12;
  float dust = smoothstep(0.46, 0.68, fbm(g * 8.0 + vec3(5.2, 1.3, 7.7), 4)) * exp(-b * b / 0.006) * mix(0.3, 0.9, toward);
  glow *= 1.0 - dust;
  // clouds about it: one field of soft noise bent by another, thicker near the plane
  vec3 q = s * 2.0;
  float w = fbm(q + vec3(1.3, 4.1, 2.7), 4);
  float n = fbm(q * 1.7 + w * 2.0, 5), m = fbm(q * 2.6 - w * 1.4, 4);
  float near = mix(0.45, 1.0, exp(-b * b / 0.35));
  col += mix(vec3(0.12, 0.18, 0.55), vec3(0.38, 0.22, 0.75), smoothstep(0.35, 0.65, m)) * smoothstep(0.42, 0.8, n) * near * 0.55;
  col += vec3(0.68, 0.22, 0.62) * smoothstep(0.58, 0.86, n * (0.6 + m)) * near * 0.38;
  col += mix(vec3(0.55, 0.55, 1.0), vec3(1.0, 0.86, 0.95), bulge) * glow * 0.6;
  // the milk of the Milky Way: stars too faint to name, a speck here and there, as many to an area at any declination
  vec2 t = floor(gl_FragCoord.xy) * 0.013;
  float speck = step(1.0 - 0.004 * cos(dec), hash(vec3(t, 3.0))) * hash(vec3(t, 5.0));
  col += vec3(0.85, 0.86, 1.0) * speck * (0.1 + 0.6 * glow);
  // a grain of dither, against bands in the dark
  col += (hash(vec3(t, 7.0)) - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}`;
// the sphere: each pixel looks up the sky behind it, lit softly from the upper left, with light caught at its rim. uLift
// lights the rim and widens the halo (under the mouse, on a call, with a voice), the halo then fading out before the
// canvas's edge
const BALL = `${HIGH}
varying vec2 vP;
uniform mat3 uView;
uniform sampler2D uSky;
uniform float uR, uPx, uGlow, uLift;
uniform vec3 uRim;
const float PI = 3.14159265;
void main() {
  vec2 p = vP / uR;
  float r = length(p);
  float lift = min(uLift, 1.0);
  float halo = exp(-max(r - 1.0, 0.0) * mix(24.0, 14.0, lift)) * uGlow * (1.0 + uLift) * mix(1.0, 1.0 - smoothstep(0.93, 1.0, length(vP)), lift);
  if (r > 1.0 + uPx) { gl_FragColor = vec4(uRim * halo, halo); return; }
  float z = sqrt(max(0.0, 1.0 - r * r));
  vec3 n = vec3(p, z);
  // n * uView is uView's transpose times n: the place in the sky this pixel shows
  vec3 s = n * uView;
  vec3 col = texture2D(uSky, vec2(atan(s.y, s.x) / (2.0 * PI), asin(clamp(s.z, -1.0, 1.0)) / PI + 0.5)).rgb;
  vec3 L = normalize(vec3(-0.5, 0.6, 0.62));
  col *= (0.74 + 0.45 * max(dot(n, L), 0.0)) * mix(0.62, 1.0, sqrt(z));
  col += uRim * (pow(1.0 - z, 3.0) * 0.55 + pow(1.0 - z, 1.4) * 0.06) * (1.0 + 1.6 * uLift);
  col += vec3(0.85, 0.88, 1.0) * pow(max(dot(reflect(-L, n), vec3(0.0, 0.0, 1.0)), 0.0), 28.0) * 0.07;
  // the edge, smoothed over a pixel, gives way to the halo
  float inside = 1.0 - smoothstep(1.0 - uPx, 1.0 + uPx, r);
  gl_FragColor = vec4(col * inside + uRim * halo * (1.0 - inside), inside + halo * (1.0 - inside));
}`;
// the stars: a soft point each, hidden behind the sphere and fading toward its edge
const STAR_V = `attribute vec3 aPos; attribute vec3 aCol; attribute vec2 aLook;
uniform mat3 uView;
uniform float uR, uScale, uTime, uTwinkle;
varying vec3 vCol;
void main() {
  vec3 v = uView * aPos;
  float front = smoothstep(0.0, 0.3, v.z);
  vCol = aCol * front * (1.0 + uTwinkle * sin(uTime * (0.5 + aLook.y * 1.3) + aLook.y * 40.0));
  gl_PointSize = max(1.0, aLook.x * uScale * mix(0.7, 1.0, front));
  gl_Position = vec4(v.xy * uR, v.z > 0.0 ? 0.0 : 2.0, 1.0);
}`;
const STAR_F = `precision mediump float;
varying vec3 vCol;
void main() {
  vec2 q = gl_PointCoord * 2.0 - 1.0;
  float d = dot(q, q);
  if (d > 1.0) discard;
  // a sharp core in a soft glow, gone at the point's edge
  gl_FragColor = vec4(vCol * (exp(-d * 10.0) + 0.3 * exp(-d * 3.0)) * (1.0 - d), 0.0);
}`;

function program(gl, vs, fs) {
  const p = gl.createProgram();
  const shaders = [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]].map(([type, src]) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s) || 'a shader did not compile');
    gl.attachShader(p, s);
    return s;
  });
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p) || 'a program did not link');
  // a linked program keeps what it needs of them
  for (const s of shaders) gl.deleteShader(s);
  const known = new Map(), once = (key, get) => (known.has(key) ? known.get(key) : known.set(key, get()).get(key));
  return { p, at: name => once('u' + name, () => gl.getUniformLocation(p, name)), attr: name => once('a' + name, () => gl.getAttribLocation(p, name)) };
}
/**
 * How much Nova's rim is lit before the voices, with `breath` from 0 to 1: breathing while Nova is called, thinks, or
 * works on what the owner asked on a call; steady on a call, and while they talk with Nova (lit); dim while they are muted.
 */
export function restLift(call, busy, lit, breath) {
  if (call) return call === 'calling' ? 0.25 + 0.35 * breath : call === 'waiting' ? 0.2 + 0.3 * breath : call === 'muted' ? 0.05 : 0.2;
  return (lit ? 0.2 : 0) + (busy ? 0.15 * breath : 0);
}
/** The voices' loudness on a call as a light follows it, from `v` (each from 0 to 1): Nova's most, quick to rise, slower to fall. */
export function easeVoice(prev, v) {
  const loud = v ? Math.max(v.nova || 0, 0.6 * (v.you || 0)) : 0;
  return prev + (loud - prev) * (loud > prev ? 0.5 : 0.15);
}
/** A colour token such as #8f9bff or rgb(143 155 255), as RGB from 0 to 1. */
function rgbOf(v, fallback) {
  v = String(v || '').trim();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (m) { const h = m[1].length === 3 ? [...m[1]].map(c => c + c).join('') : m[1]; return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255); }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(v);
  return m ? [m[1], m[2], m[3]].map(x => Number(x) / 255) : fallback;
}
const columns = m => new Float32Array([m[0][0], m[1][0], m[2][0], m[0][1], m[1][1], m[2][1], m[0][2], m[1][2], m[2][2]]);

// outside a browser (the tests) there is no element to extend, only the functions above
const Base = typeof HTMLElement === 'undefined' ? class {} : HTMLElement;

class NovaSphere extends Base {
  static get observedAttributes() { return ['data-call', 'data-busy', 'data-lit']; }
  #canvas = null; #gl = null; #lost = false;
  #ball = null; #stars = null; #quad = null; #starBuf = null; #sky = null;
  #turn = START; #last = 0; #raf = 0; #onScreen = true; #size = 0; #ratio = 1;
  #rim = [0.56, 0.61, 1]; #glow = 0.5;
  #watch = null; #sizer = null; #theme = null;
  // a hand on it: the press, the speed it coasts at, a click to let pass by (the one a drag ends with), the mouse over it
  #press = null; #spin = 0; #swallowUntil = 0; #hover = false;
  // how fast it turns as Nova works, eased; the voices' loudness on a call, smoothed
  #pace = 1; #voice = 0;
  #wake = () => { this.#draw(); this.#run(); };
  #frame = now => this.#tick(now);

  attributeChangedCallback() { if (this.#canvas && this.#onScreen) this.#wake(); }

  connectedCallback() {
    if (!this.#canvas) this.#build();
    this.#readTheme();
    this.#fit(); this.#draw();
    // back in view, it is drawn again at once: a canvas that was hidden may come back blank, and a still one has no next frame
    if (typeof IntersectionObserver !== 'undefined') { this.#watch ??= new IntersectionObserver(es => { this.#onScreen = es.some(e => e.isIntersecting); if (this.#onScreen) this.#draw(); this.#run(); }); this.#watch.observe(this); }
    if (typeof ResizeObserver !== 'undefined') { this.#sizer ??= new ResizeObserver(() => { if (this.#fit()) this.#draw(); }); this.#sizer.observe(this); }
    // the theme: Settings sets data-theme on <html>, the system's light mode a class
    this.#theme ??= new MutationObserver(() => { this.#readTheme(); this.#draw(); });
    this.#theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    document.addEventListener('visibilitychange', this.#wake);
    motion?.addEventListener?.('change', this.#wake);
    this.#run();
  }
  disconnectedCallback() {
    this.#watch?.disconnect(); this.#sizer?.disconnect(); this.#theme?.disconnect();
    document.removeEventListener('visibilitychange', this.#wake);
    motion?.removeEventListener?.('change', this.#wake);
    cancelAnimationFrame(this.#raf); this.#raf = 0;
  }

  #build() {
    const c = this.#canvas = document.createElement('canvas');
    c.setAttribute('aria-hidden', 'true');
    c.style.cssText = 'display:block;width:100%;height:100%';
    this.replaceChildren(c);
    // a lost context comes back by itself once the browser can: everything on the GPU is made again then
    c.addEventListener('webglcontextlost', e => { e.preventDefault(); this.#lost = true; cancelAnimationFrame(this.#raf); this.#raf = 0; });
    c.addEventListener('webglcontextrestored', () => { this.#lost = false; this.#setup(); this.#fit(true); this.#draw(); this.#run(); });
    this.#gl = c.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
    this.#setup();
    this.addEventListener('pointerdown', e => this.#down(e));
    this.addEventListener('pointermove', e => this.#move(e));
    this.addEventListener('pointerup', e => this.#up(e));
    this.addEventListener('pointercancel', () => this.#let());
    this.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') { this.#hover = true; this.#wake(); } });
    this.addEventListener('pointerleave', () => { this.#hover = false; this.#wake(); });
    // the page hears a tap, never the click a drag ends with
    this.addEventListener('click', () => {
      if (performance.now() < this.#swallowUntil) { this.#swallowUntil = 0; return; }
      this.dispatchEvent(new CustomEvent('tap', { bubbles: true }));
    });
    this.addEventListener('keydown', e => this.#key(e));
  }

  // ---------- a hand on it ----------
  #down(e) {
    if (e.button !== 0) return;
    this.#press = new Press(e.clientX, e.clientY, e.timeStamp, (this.clientWidth / 2) * R);
    this.#spin = 0;
    this.setPointerCapture?.(e.pointerId);
  }
  #move(e) {
    const p = this.#press;
    if (!p) return;
    const d = p.move(e.clientX, e.clientY, e.timeStamp);
    if (!p.dragging) return;
    this.classList.add('turning');
    this.#turn = (this.#turn + d + 360) % 360;
    // the loop draws it while it runs; held still (reduced motion), each move does
    if (this.#animating()) this.#run(); else this.#draw();
  }
  #up(e) {
    const p = this.#press;
    if (!p) return;
    const { tap, speed } = p.up(e.timeStamp);
    this.#let();
    if (tap) return;
    this.#swallowUntil = performance.now() + 400;
    if (!reduced()) { this.#spin = speed; this.#run(); }
  }
  #let() { this.#press = null; this.classList.remove('turning'); }
  #key(e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.click(); return; }
    const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    if (reduced()) { this.#turn = (this.#turn + dir * 15 + 360) % 360; this.#draw(); return; }
    this.#spin = Math.max(-SPIN_MAX, Math.min(SPIN_MAX, this.#spin + dir * 120));
    this.#run();
  }
  /** Programs, the star buffer and the painted galaxy; without WebGL, or if any of it fails, the plain disc. */
  #setup() {
    const gl = this.#gl;
    try {
      if (!gl) throw new Error('no WebGL');
      this.#quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.#quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      this.#ball = program(gl, QUAD, BALL);
      this.#stars = program(gl, STAR_V, STAR_F);
      const data = new Float32Array(STARS.length * 8);
      STARS.forEach(([ra, dec, v, bv], i) => {
        const [size, light] = starLook(v), c = starColor(bv);
        data.set([...skyPoint(ra, dec), c[0] * light, c[1] * light, c[2] * light, size, (i * 0.618034) % 1], i * 8);
      });
      this.#starBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.#starBuf);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      this.#sky = this.#paint(gl);
      this.classList.remove('flat');
    } catch (e) {
      if (gl && !gl.isContextLost()) console.warn('Nova sphere: drawn flat:', e.message);
      this.#gl = gl?.isContextLost() ? gl : null;
      this.classList.add('flat');
    }
  }
  /** Paints the galaxy into a texture twice as wide as it is high, once: 2048 wide, or a smaller power of two where it must. */
  #paint(gl) {
    const w = 2 ** Math.floor(Math.log2(Math.min(2048, gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_VIEWPORT_DIMS)[0]))), h = w / 2;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // round in right ascension, and stopped at the poles
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('no framebuffer to paint the galaxy in');
    const paint = program(gl, QUAD, PAINT);
    gl.viewport(0, 0, w, h);
    gl.useProgram(paint.p);
    gl.uniform2f(paint.at('uSize'), w, h);
    this.#bindQuad(paint);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    gl.deleteProgram(paint.p);
    return tex;
  }
  #bindQuad(prog) {
    const gl = this.#gl, a = prog.attr('aQuad');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.#quad);
    gl.enableVertexAttribArray(a);
    gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
  }

  /** The rim's colour and strength, from the theme's tokens: on a light page its light reads as a tint, so it is softer. */
  #readTheme() {
    const css = getComputedStyle(this);
    this.#rim = rgbOf(css.getPropertyValue('--nova-glow'), [0.56, 0.61, 1]);
    this.#glow = parseFloat(css.getPropertyValue('--sphere-rim')) || 0.5;
  }
  /** Sizes the canvas to the element, at up to twice its CSS pixels; nothing while it isn't shown. True when it changed. */
  #fit(force) {
    const css = this.clientWidth;
    if (!css || !this.#gl) return false;
    this.#ratio = pixelRatio();
    const px = Math.round(css * this.#ratio);
    if (!force && this.#size === px) return false;
    this.#canvas.width = this.#canvas.height = this.#size = px;
    return true;
  }

  #animating() { return this.isConnected && !!this.#gl && !this.#lost && !document.hidden && this.#onScreen && !reduced(); }
  #run() {
    if (this.#raf || !this.#animating()) return;
    this.#last = performance.now();
    this.#raf = requestAnimationFrame(this.#frame);
  }
  /** Whether it is drawn at the display's pace: under a hand, coasting, or on a call, whose voices it follows. */
  #lively() { return !!this.#press || this.#spin !== 0 || !!this.dataset.call; }
  #tick(now) {
    this.#raf = 0;
    if (!this.#animating()) return;
    if (!due(now, this.#last, this.#lively() ? FPS_LIVE : FPS)) { this.#raf = requestAnimationFrame(this.#frame); return; }
    const dt = Math.min(64, now - this.#last) / 1000;
    this.#last = now;
    // Nova at work, thinking or being called or working on what the owner asked on a call, turns it faster, eased in and out
    const call = this.dataset.call;
    this.#pace += ((this.dataset.busy != null || call === 'calling' || call === 'waiting' ? 4 : 1) - this.#pace) * (1 - Math.exp(-dt / 0.8));
    this.#spin = Math.abs(this.#spin) < 0.5 ? 0 : coast(this.#spin, dt);
    if (!this.#press?.dragging) this.#turn = (this.#turn + dt * ((360 / TURN_S) * this.#pace + this.#spin) + 360) % 360;
    // a window moved to another screen changes its pixel ratio without a resize
    if (pixelRatio() !== this.#ratio) this.#fit();
    this.#draw(now);
    this.#raf = requestAnimationFrame(this.#frame);
  }

  /** How much its rim and halo are lit: a little under the mouse, as `restLift` says otherwise, and brighter with the voices. */
  #lift(now, still) {
    const call = this.dataset.call;
    this.#voice = easeVoice(this.#voice, call && !still && typeof this.level === 'function' ? this.level() : null);
    const breath = still ? 0.5 : 0.5 + 0.5 * Math.sin((now / 1000) * 2.1);
    return Math.min(1.4, restLift(call, this.dataset.busy != null, this.dataset.lit != null, breath) + (this.#hover ? 0.25 : 0) + 1.1 * this.#voice);
  }
  /** One frame: the sphere and its halo, then the stars on it, added as light. */
  #draw(now = performance.now()) {
    const gl = this.#gl, size = this.#size;
    if (!gl || this.#lost || !size) return;
    const view = columns(viewMatrix(this.#turn)), still = reduced(), lift = this.#lift(now, still);
    // a voice on the call swells it a little
    const r = R * (1 + 0.03 * this.#voice);
    gl.viewport(0, 0, size, size);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.BLEND);

    const b = this.#ball;
    gl.useProgram(b.p);
    this.#bindQuad(b);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.#sky);
    gl.uniform1i(b.at('uSky'), 0);
    gl.uniformMatrix3fv(b.at('uView'), false, view);
    gl.uniform1f(b.at('uR'), r);
    gl.uniform1f(b.at('uPx'), 2 / (size * r));
    gl.uniform1f(b.at('uGlow'), this.#glow);
    gl.uniform1f(b.at('uLift'), lift);
    gl.uniform3fv(b.at('uRim'), this.#rim);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    const s = this.#stars, attr = (name, n, at) => { const a = s.attr(name); gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, n, gl.FLOAT, false, 32, at * 4); };
    gl.useProgram(s.p);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.#starBuf);
    attr('aPos', 3, 0); attr('aCol', 3, 3); attr('aLook', 2, 6);
    gl.uniformMatrix3fv(s.at('uView'), false, view);
    gl.uniform1f(s.at('uR'), r);
    // the stars shrink a little on a phone and grow a little on a big screen, never as much as the sphere
    gl.uniform1f(s.at('uScale'), this.#ratio * Math.min(1.15, Math.max(0.75, size / this.#ratio / 480)));
    // the twinkle's clock goes round every ten minutes, so a page open for days keeps it smooth
    gl.uniform1f(s.at('uTime'), (now / 1000) % 600);
    gl.uniform1f(s.at('uTwinkle'), still ? 0 : 0.1);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.drawArrays(gl.POINTS, 0, STARS.length);
    gl.disable(gl.BLEND);
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('nova-sphere')) customElements.define('nova-sphere', NovaSphere);

// ---------- Nubla, beside it ----------
// Nubla on Home: a small bright orb beside Nova's sphere, drawn by the page's styles (app.css), which the page says what
// Nubla is doing on, as on the sphere: data-lit (the owner talks with Nubla), data-busy (Nubla thinking) and data-call (a call
// with Nubla). On a call `level`, a function the page sets, gives the voices' loudness: each frame of the call puts it
// in the orb's --voice style, from 0 to 1, which its size and glow follow. Reduced motion holds it at 0.
//   <nubla-orb></nubla-orb>
export class NublaOrb extends Base {
  static get observedAttributes() { return ['data-call']; }
  #level = null; #raf = 0; #voice = 0;
  #frame = () => { this.#raf = 0; this.#follow(); };
  /** On a call with Nubla, the voices' loudness: set by the page, as on the sphere. */
  get level() { return this.#level; }
  set level(f) { if (f === this.#level) return; this.#level = f; this.#follow(); }
  attributeChangedCallback() { this.#follow(); }
  connectedCallback() { this.#follow(); }
  disconnectedCallback() { cancelAnimationFrame(this.#raf); this.#raf = 0; }
  #follow() {
    const on = !!this.dataset.call && this.isConnected && !reduced() && typeof this.#level === 'function';
    this.#voice = on ? easeVoice(this.#voice, this.#level()) : 0;
    this.style.setProperty('--voice', this.#voice.toFixed(3));
    if (on && !this.#raf) this.#raf = requestAnimationFrame(this.#frame);
  }
}
if (typeof customElements !== 'undefined' && !customElements.get('nubla-orb')) customElements.define('nubla-orb', NublaOrb);
