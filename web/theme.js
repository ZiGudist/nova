// Runs in the page's head, before the first paint, as a file of its own: the phone's page allows no inline script.
// The theme lands at once (Settings' choice, else the system's), and on the phone the page knows it is the phone's,
// and whether it is paired, before anything is drawn: no Mac-only control or unpaired dashboard shows for a moment.
(() => {
  let t = null; try { t = localStorage.getItem('nova-theme'); } catch {}
  const r = document.documentElement, mq = matchMedia('(prefers-color-scheme: light)');
  if (t === 'dark' || t === 'light') r.dataset.theme = t;
  const sys = () => r.classList.toggle('sys-light', mq.matches);
  sys(); mq.addEventListener?.('change', sys);
  if (document.querySelector('meta[name="nova-where"]')?.content !== 'phone') return;
  r.classList.add('phone-app');
  let token = null; try { token = localStorage.getItem('nova-phone-token'); } catch {}
  if (!token) r.classList.add('unpaired');
})();
