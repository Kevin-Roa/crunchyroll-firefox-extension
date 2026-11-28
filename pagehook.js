// Runs in the PAGE's own JavaScript context (injected by content.js).
//
// Crunchyroll's watchlist and history are virtualized lists. How many cards go in each row ("gridSize") comes from a lookup
// on the current media-query breakpoint whose largest value is 4, so no CSS can change it. We wrap React's
// jsx() so that, on the watchlist and on wide windows, the props of that list get gridSize = 6. The list then
// chunks its items 6 per row and computes its row count and height itself.
(() => {
  if (window.__crrHook) return;
  window.__crrHook = true;

  const MIN_WIDTH = 1500; // keep in sync with the media query in content.js
  const COLS = 6;
  const active = () => document.documentElement.hasAttribute('data-crr-wl') && window.innerWidth >= MIN_WIDTH;

  let installed = false;

  function findJsxRuntime(req, chunks) {
    for (const c of chunks) {
      const mods = c && c[1];
      if (!mods) continue;
      for (const id in mods) {
        let src;
        try { src = mods[id].toString(); } catch (e) { continue; }
        if (src.length > 60000 || !/jsxs/.test(src) || !/react\.(transitional\.)?element/.test(src)) continue;
        try {
          const ex = req(id);
          if (ex && typeof ex.jsx === 'function' && typeof ex.jsxs === 'function' && ex.Fragment) return ex;
        } catch (e) { /* not it */ }
      }
    }
    return null;
  }

  function install() {
    if (installed) return true;
    const chunks = self.webpackChunk_N_E;
    if (!chunks || typeof chunks.push !== 'function') return false;
    let req = null;
    try { chunks.push([[Symbol('crr')], {}, (r) => { req = r; }]); } catch (e) { return false; }
    if (!req) return false;
    const rt = findJsxRuntime(req, chunks);
    if (!rt) return false;
    for (const k of ['jsx', 'jsxs']) {
      const orig = rt[k];
      rt[k] = function (type, props, key) {
        // the props the watchlist / history list receives from its "matched screen" wrapper (4 is the widest layout)
        if (props && props.gridSize === 4 && 'matchedScreen' in props && active()) {
          props = { ...props, gridSize: COLS };
        }
        return orig.call(this, type, props, key);
      };
    }
    installed = true;
    document.documentElement.setAttribute('data-crr-hook', ''); // tell content.js the override is live
    return true;
  }

  // Make the list re-render so it picks up (or drops) the override.
  function refresh() {
    const el = document.querySelector('[role="list"]');
    if (!el) return;
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    let f = key && el[key];
    while (f) {
      const sn = f.stateNode;
      if (sn && sn.mediaQueryLists && typeof sn.forceUpdate === 'function') { sn.forceUpdate(); return; }
      f = f.return;
    }
  }

  window.addEventListener('crr-wl-refresh', refresh);

  let wasActive = active();
  window.addEventListener('resize', () => {
    const now = active();
    if (now !== wasActive) { wasActive = now; setTimeout(refresh, 50); }
  });

  // The webpack runtime may not exist yet: keep trying for a while.
  let tries = 0;
  const timer = setInterval(() => {
    if (install() || ++tries > 240) { clearInterval(timer); if (installed) refresh(); }
  }, 250);
  if (install()) { clearInterval(timer); refresh(); }
})();
