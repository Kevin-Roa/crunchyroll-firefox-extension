// Runs in the PAGE's own JavaScript context (MAIN-world content script, see manifest.json).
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

  let phase = 'installing';

  type RequireModule = (id: string) => unknown;
  type Chunk = [unknown, Record<string, { toString(): string }>?, ((require: RequireModule) => void)?];
  type JsxFunction = (type: unknown, props: Record<string, unknown> | null, key: unknown) => unknown;
  type JsxRuntime = { jsx: JsxFunction; jsxs: JsxFunction; Fragment: unknown };
  type Fiber = { stateNode?: { mediaQueryLists?: unknown; forceUpdate?: () => void }; return?: Fiber };
  function findJsxRuntime(req: RequireModule, chunks: Chunk[]) {
    for (const c of chunks) {
      const mods = c && c[1];
      if (!mods) continue;
      for (const id in mods) {
        let src: string;
        try { src = mods[id].toString(); } catch (e) { continue; }
        if (src.length > 60000 || !/jsxs/.test(src) || !/react\.(transitional\.)?element/.test(src)) continue;
        try {
          const ex = req(id) as Partial<JsxRuntime> | undefined;
          if (ex && typeof ex.jsx === 'function' && typeof ex.jsxs === 'function' && ex.Fragment) return ex as JsxRuntime;
        } catch (e) { /* not it */ }
      }
    }
    return null;
  }

  function install() {
    if (phase === 'installed') return true;
    const chunks = self.webpackChunk_N_E as Chunk[] | undefined;
    if (!chunks || typeof chunks.push !== 'function') return false;
    let req: RequireModule | null = null;
    try { chunks.push([[Symbol('crr')], {}, (r: RequireModule) => { req = r; }]); } catch (e) { return false; }
    if (!req) return false;
    const rt = findJsxRuntime(req, chunks);
    if (!rt) return false;
    for (const k of ['jsx', 'jsxs'] as const) {
      const orig = rt[k];
      rt[k] = function (type: unknown, props: Record<string, unknown> | null, key: unknown) {
        // the props the watchlist / history list receives from its "matched screen" wrapper (4 is the widest layout)
        if (props && props.gridSize === 4 && 'matchedScreen' in props && active()) {
          props = { ...props, gridSize: COLS };
        }
        return orig.call(this, type, props, key);
      };
    }
    phase = 'installed';
    document.documentElement.setAttribute('data-crr-hook', ''); // tell content.js the override is live
    return true;
  }

  // Make the list re-render so it picks up (or drops) the override.
  function refresh() {
    const el = document.querySelector('[role="list"]');
    if (!el) return;
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    let f = key ? (el as unknown as Record<string, Fiber | undefined>)[key] : undefined;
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
    if (install()) { clearInterval(timer); refresh(); }
    else if (++tries > 240) { phase = 'expired'; clearInterval(timer); }
  }, 250);
  if (install()) { clearInterval(timer); refresh(); }
})();
