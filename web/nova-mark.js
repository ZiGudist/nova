// Nova's mark: Nova itself, the sphere of the night sky that Home shows (web/nova-sphere.js), as a picture
// (web/nova-mark.png, drawn from the sphere with the app's icons by mac/tools/make-icon.swift), so a page can carry any
// number of them; app.css draws it. It is still unless Nova is thinking: then its light breathes, as the sphere's rim
// does on Home, and when the thought is done it flares once. Reduced motion keeps the light steady; `still` keeps it off.
//   <nova-mark></nova-mark>  <nova-mark state="thinking"></nova-mark>  <nova-mark still></nova-mark>
const FLARE_MS = 900;
// outside a browser (the tests) there is no element to extend
const Base = typeof HTMLElement === 'undefined' ? class {} : HTMLElement;

export class NovaMark extends Base {
  static observedAttributes = ['state'];
  #flare = 0;
  attributeChangedCallback(name, before, now) {
    // a thought done: one flare
    if (before !== 'thinking' || now === 'thinking' || this.hasAttribute('still') || !this.isConnected) return;
    this.classList.add('flare');
    clearTimeout(this.#flare);
    this.#flare = setTimeout(() => this.classList.remove('flare'), FLARE_MS);
  }
  disconnectedCallback() { clearTimeout(this.#flare); this.classList.remove('flare'); }
}

if (typeof customElements !== 'undefined' && !customElements.get('nova-mark')) customElements.define('nova-mark', NovaMark);
