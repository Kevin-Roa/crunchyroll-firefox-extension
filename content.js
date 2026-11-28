// Top-frame glue: finds the series/episode on a Crunchyroll watch page and places the
// inline discussion panel (built by discussion.js) below the episode info.
(() => {
  'use strict';
  if (window !== window.top) return; // the player iframe is handled by player.js

  const $ = (sel, root = document) => root.querySelector(sel);
  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();

  // ---------- reading episode info from the Crunchyroll page ----------
  function readInfo() {
    const linkSels = [
      '.current-media-parent-ref a[href*="/series/"]',
      'a.show-title-link',
      '[class*="current-media"] a[href*="/series/"]',
      '[class*="show-title"] a[href*="/series/"]',
    ];
    let link = null;
    for (const s of linkSels) { link = $(s); if (link && clean(link.textContent)) break; link = null; }
    if (!link) {
      link = [...document.querySelectorAll('a[href*="/series/"]')]
        .find((a) => clean(a.textContent) && !a.closest('[class*="carousel"],[class*="card"],footer,nav'));
    }
    const title = link ? clean(link.textContent).replace(/\s*\((?:[^)]*\b(?:dub|sub)\b[^)]*)\)\s*/i, ' ').trim() : '';
    const seriesId = link ? ((link.getAttribute('href') || '').match(/\/series\/([A-Za-z0-9]+)/) || [])[1] : null;

    const ctxEl = $('[class*="current-media"]') || $('main') || document.body;
    const text = clean((($('h1') || {}).textContent || '') + ' ' + (ctxEl.innerText || '').slice(0, 500) + ' ' + document.title);
    let episode = null, season = null;
    let m = text.match(/\bS(\d+)\s*E(\d+)\b/);
    if (m) { season = +m[1]; episode = +m[2]; }
    else if ((m = text.match(/\bE(\d+)\b/) || text.match(/Episode\s+(\d+)\b/i))) episode = +m[1];
    if (!season && (m = text.match(/Season\s+(\d+)/i))) season = +m[1];
    return { title, seriesId, episode, season };
  }

  const watchId = () => (location.pathname.match(/\/watch\/([A-Za-z0-9]+)/) || [])[1] || null;

  // ---------- placement ----------
  function isRowLayout(p) {
    const cs = getComputedStyle(p);
    return (cs.display.includes('flex') && cs.flexDirection.startsWith('row') && p.children.length > 1) ||
      (cs.display.includes('grid') && cs.gridTemplateColumns.split(' ').length > 1);
  }

  function findAnchor() {
    let a = $('.erc-current-media-info') || $('[class*="current-media-info"]');
    if (!a) {
      const link = $('.current-media-parent-ref a[href*="/series/"], a.show-title-link, [class*="current-media"] a[href*="/series/"]');
      const h1 = $('h1');
      if (link && h1) {
        let p = link.parentElement;
        while (p && !p.contains(h1)) p = p.parentElement;
        if (p && p !== document.body && p !== document.documentElement) a = p;
      }
    }
    if (a) {
      while (a.parentElement && a.parentElement !== document.body && isRowLayout(a.parentElement)) a = a.parentElement;
      return a;
    }
    const base = $('iframe[src*="vilos"], iframe.video-player, #velocity-player-package iframe, iframe[src*="static.crunchyroll.com"]') || $('video');
    if (!base) return null;
    a = base;
    while (a.parentElement && a.parentElement !== document.body) {
      const p = a.parentElement;
      if (p.getBoundingClientRect().height > a.getBoundingClientRect().height * 1.15 + 4 && !isRowLayout(p)) break;
      a = p;
    }
    return a;
  }

  // ---------- watchlist + history: wider container + up to 6 columns on large screens ----------
  // Crunchyroll's grid uses a CSS custom property (--col-count) and a virtualized list that decides how many
  // cards go in each row. We (1) widen the content area, (2) ask for 6 columns, and (3) if the list keeps putting
  // fewer cards in each row, follow its row size instead so the cards always fill the grid.
  const WL_PATH = /^\/([a-z]{2}(-[a-z]{2})?\/)?(watchlist|history)\/?$/i;
  const wl = { style: null, cols: 6, honored: false, since: 0, wide: null, path: '' };

  function wlCss(cols) {
    return [
      '@media (min-width: 1200px) { [class*="content-wrapper"]:has(> .erc-watchlist, > .erc-history-content) { --content-width: min(120rem, calc(100vw - 8rem)) !important; } }',
      '@media (min-width: 1500px) { html[data-crr-wl] .erc-my-lists-collection:not(.history-collection) { --col-count: ' + cols + ' !important; } }',
    ].join('\n');
  }

  function wlApply() {
    if (!wl.style || !wl.style.isConnected) {
      wl.style = document.createElement('style');
      wl.style.id = 'crr-grid-style';
      (document.head || document.documentElement).append(wl.style);
    }
    const css = wlCss(wl.cols);
    if (wl.style.textContent !== css) wl.style.textContent = css;
  }

  // Page-world hook (pagehook.js): makes the watchlist chunk 6 cards per row. Loaded as a web-accessible script
  // because content scripts can't touch the page's own React code.
  let hookInjected = false;
  function injectPageHook() {
    if (hookInjected) return;
    hookInjected = true;
    const url = browser.runtime.getURL('pagehook.js');
    const s = document.createElement('script');
    s.src = url;
    s.onload = () => s.remove();
    s.onerror = async () => { // blocked by the page's CSP? run the code in the page context directly
      s.remove();
      try { window.wrappedJSObject.eval(await (await fetch(url)).text()); } catch (e) { /* adaptive CSS fallback below still works */ }
    };
    (document.head || document.documentElement).append(s);
  }

  const nudgeResize = () => {
    for (const ms of [300, 1200, 2500]) {
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('crr-wl-refresh'));
        window.dispatchEvent(new Event('resize'));
      }, ms);
    }
  };

  function syncWatchlistGrid() {
    const onList = WL_PATH.test(location.pathname);
    if (!onList) {
      document.documentElement.removeAttribute('data-crr-wl');
      wl.path = '';
      return;
    }
    const de = document.documentElement;
    if (wl.path !== location.pathname) { // just arrived
      wl.path = location.pathname;
      wl.cols = 6; wl.honored = false; wl.since = Date.now(); wl.wide = null;
      de.setAttribute('data-crr-wl', '');
      injectPageHook();
      wlApply();
      nudgeResize();
    }
    // re-settle whenever the window crosses the 6-column breakpoint
    const wide = window.innerWidth >= 1500;
    if (wide !== wl.wide) { wl.wide = wide; wl.since = Date.now(); wlApply(); nudgeResize(); }
    if (!wide) return;

    // The page hook (pagehook.js) announces itself with data-crr-hook once it is installed. While it is active the
    // list really does chunk 6 per row, so the grid must stay at 6 columns.
    if (de.hasAttribute('data-crr-hook')) {
      if (wl.cols !== 6) { wl.cols = 6; wlApply(); }
      return;
    }
    // Fallback if the hook could not be installed at all: after a generous wait, follow the list's own row size
    // so the cards still fill the grid (just with fewer columns).
    if (Date.now() - wl.since < 10000) return;
    let n = 0;
    for (const row of document.querySelectorAll('.erc-watchlist-virtual-list-row, .erc-history-virtual-list-row')) n = Math.max(n, row.children.length);
    if (n > 0 && n !== wl.cols) { wl.cols = n; wlApply(); }
  }

  // ---------- site theme color ----------
  // Crunchyroll's orange is hard-coded all over its stylesheets (hex and rgb(), plus a few custom properties).
  // We scan the loaded stylesheets, take every declaration that contains an orange, and emit an !important copy
  // with the orange swapped for the chosen color (keeping each shade's relative lightness and any alpha).
  const COLOR_RE = /#[0-9a-fA-F]{8}\b|#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3,4}\b|rgba?\(\s*\d+(?:\.\d+)?[\s,]+\d+(?:\.\d+)?[\s,]+\d+(?:\.\d+)?(?:\s*[,/]\s*[\d.]+%?)?\s*\)/g;
  const BASE_L = 0.52; // lightness of Crunchyroll's primary orange, #ff640a

  function parseColor(tok) {
    let m = tok.match(/^#([0-9a-f]+)$/i);
    if (m) {
      let h = m[1];
      if (h.length === 3 || h.length === 4) h = [...h].map((x) => x + x).join('');
      if (h.length !== 6 && h.length !== 8) return null;
      const n = parseInt(h.slice(0, 6), 16);
      return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1 };
    }
    m = tok.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/i);
    if (!m) return null;
    let a = m[4] === undefined ? 1 : parseFloat(m[4]);
    if (m[5]) a /= 100;
    return { r: +m[1], g: +m[2], b: +m[3], a };
  }

  function toHsl({ r, g, b }) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
    let h = 0, s = 0;
    if (d) {
      s = d / (1 - Math.abs(2 * l - 1));
      h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h = (h * 60 + 360) % 360;
    }
    return { h, s, l };
  }

  function fromHsl(h, s, l) {
    const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
    const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
    return [f(0), f(8), f(4)];
  }

  const isOrange = (c) => {
    const { h, s, l } = toHsl(c);
    return h >= 14 && h <= 36 && s >= 0.75 && l >= 0.3 && l <= 0.7;
  };

  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

  function recolorToken(tok, theme) {
    const c = parseColor(tok);
    if (!c || !isOrange(c)) return tok;
    const { s, l } = toHsl(c);
    const [r, g, b] = fromHsl(theme.h, Math.min(1, theme.s * s), clamp(theme.l + (l - BASE_L), 0.06, 0.96));
    return c.a < 1 ? 'rgba(' + r + ', ' + g + ', ' + b + ', ' + +c.a.toFixed(3) + ')' : 'rgb(' + r + ', ' + g + ', ' + b + ')';
  }

  function sheetList() {
    return [...document.styleSheets].filter((ss) => !(ss.ownerNode && ss.ownerNode.id && ss.ownerNode.id.startsWith('crr-')));
  }

  function themeSignature() {
    const parts = [];
    for (const ss of sheetList()) {
      try { parts.push((ss.href || 'inline') + ':' + ss.cssRules.length); } catch (e) { /* cross-origin */ }
    }
    return parts.join('|');
  }

  function buildThemeCss(hex) {
    const theme = toHsl(parseColor(hex));
    const walk = (rules) => {
      const parts = [];
      for (const r of rules) {
        if (r.style && r.selectorText !== undefined) {
          const decls = [];
          for (const prop of r.style) {
            const v = r.style.getPropertyValue(prop);
            const nv = v.replace(COLOR_RE, (t) => recolorToken(t, theme));
            if (nv !== v) decls.push(prop + ':' + nv + ' !important');
          }
          if (decls.length) parts.push(r.selectorText + '{' + decls.join(';') + '}');
        } else if (r.cssRules) {
          const inner = walk(r.cssRules);
          if (!inner) continue;
          if (r.media) parts.push('@media ' + r.media.mediaText + '{' + inner + '}');
          else if (r.conditionText !== undefined) parts.push('@supports ' + r.conditionText + '{' + inner + '}');
          else parts.push(inner); // @layer blocks etc.: flatten
        }
      }
      return parts.join('\n');
    };
    const out = [];
    for (const ss of sheetList()) {
      let rules;
      try { rules = ss.cssRules; } catch (e) { continue; }
      out.push(walk(rules));
    }
    return out.join('\n');
  }

  const themeState = { hex: '', sig: '', style: null };

  function setThemeVars(hex) {
    const de = document.documentElement;
    if (!hex) { de.style.removeProperty('--crr-accent'); de.style.removeProperty('--crr-accent-2'); return; }
    const { h, s, l } = toHsl(parseColor(hex));
    const [r, g, b] = fromHsl(h, s, clamp(l + 0.08, 0.06, 0.96));
    de.style.setProperty('--crr-accent', hex);
    de.style.setProperty('--crr-accent-2', 'rgb(' + r + ', ' + g + ', ' + b + ')');
  }

  function writeThemeCss(css) {
    if (!themeState.style || !themeState.style.isConnected) {
      themeState.style = document.createElement('style');
      themeState.style.id = 'crr-theme-style';
      (document.head || document.documentElement).append(themeState.style);
    }
    if (themeState.style.textContent !== css) themeState.style.textContent = css;
  }

  function applyTheme(hex, cached) {
    hex = /^#[0-9a-f]{6}$/i.test(hex || '') ? hex.toLowerCase() : '';
    if (!hex) {
      themeState.hex = ''; themeState.sig = '';
      setThemeVars('');
      if (themeState.style) { themeState.style.remove(); themeState.style = null; }
      browser.storage.local.remove('themeCache').catch(() => {});
      return;
    }
    if (hex !== themeState.hex) { themeState.hex = hex; themeState.sig = ''; setThemeVars(hex); }
    // instant paint from the cache of the previous visit (same color), until the stylesheets are scanned afresh
    if (cached && cached.hex === hex && cached.css && !themeState.sig) writeThemeCss(cached.css);
    syncTheme();
  }

  // Re-scan whenever the set of loaded stylesheets changes (Next.js loads route CSS lazily).
  function syncTheme() {
    if (!themeState.hex) return;
    const sig = themeSignature();
    if (!sig || sig === themeState.sig) return;
    themeState.sig = sig;
    const css = buildThemeCss(themeState.hex);
    writeThemeCss(css);
    browser.storage.local.set({ themeCache: { hex: themeState.hex, css } }).catch(() => {});
  }

  browser.storage.local.get(['settings', 'themeCache']).then((r) => {
    applyTheme(r.settings && r.settings.themeColor, r.themeCache);
  }).catch(() => {});
  browser.storage.onChanged.addListener((ch) => {
    if (ch.settings) {
      const next = (ch.settings.newValue && ch.settings.newValue.themeColor) || '';
      if (next !== themeState.hex) applyTheme(next, null);
    }
  });

  // ---------- transparent site header ----------
  // The fixed top bar loses its background. Once the page is scrolled and content slides underneath it, a light
  // blur + faint tint keeps the menu readable (remove the html[data-crr-scrolled] rule for a fully clear bar).
  const headerStyle = document.createElement('style');
  headerStyle.id = 'crr-header-style';
  headerStyle.textContent = [
    'header[class*="erc-"] .header-content { background-color: transparent !important; box-shadow: none !important; transition: background-color .2s ease, backdrop-filter .2s ease; }',
    'html[data-crr-scrolled] header[class*="erc-"] .header-content { background-color: rgba(11, 12, 14, 0.3) !important; backdrop-filter: blur(14px) saturate(1.2); }',
  ].join('\n');
  (document.head || document.documentElement).append(headerStyle);

  const updateScrolled = () => {
    const y = Math.max(window.scrollY || 0, document.body ? document.body.scrollTop : 0); // body scrolls instead while the sidebar is open
    document.documentElement.toggleAttribute('data-crr-scrolled', y > 8);
  };
  document.addEventListener('scroll', updateScrolled, { capture: true, passive: true });
  updateScrolled();

  // ---------- lifecycle ----------
  let page = null; // { id, disc }

  function place() {
    if (!page || !document.body) return;
    const host = page.disc.host;
    const wrapper = $('div.body-wrapper');
    if (wrapper) {
      if (wrapper.nextElementSibling !== host) wrapper.after(host);
      return;
    }
    const anchor = findAnchor();
    if (anchor && anchor.parentElement) anchor.after(host);
    else (document.querySelector('main') || document.body).append(host);
  }

  // ---------- sidebar (shown on the page when the player is NOT fullscreen) ----------
  let side = null, sideKey = '', open = false;
  const topFs = () => !!document.fullscreenElement;
  const pageInfo = () => (page && page.disc.info()) || null;

  async function syncSide(force) {
    const want = open && !!watchId() && !!document.body;
    if (!want) {
      if (side) side.hide();
      crrSetPush(false, 'page');
      crrPushFullscreen(null);
      return;
    }
    if (!side) {
      side = createDiscussion({ mode: 'sidebar', onClose: () => setOpen(false), getInfo: async () => pageInfo() || readInfo() });
      await side.ready;
    }
    // In fullscreen only the player element is visible, so the sidebar lives inside it.
    const fsEl = document.fullscreenElement;
    const root = fsEl || document.body;
    if (side.host.parentNode !== root) root.append(side.host);
    side.show();
    crrSetPush(true, 'page');     // normal page: narrow the whole site
    crrPushFullscreen(fsEl);      // fullscreen: narrow the player layers
    crrAnchorRight(side.host);
    setTimeout(() => { if (side && open) crrAnchorRight(side.host); }, 300);
    const info = pageInfo();
    if (info && info.title && page) {
      const key = `${page.id}|${info.title}|${info.episode}|${info.season}`;
      if (force || key !== sideKey) { sideKey = key; side.load(info); }
    }
  }

  function setOpen(v) {
    open = v;
    browser.storage.local.set({ sidebarOpen: v }).catch(() => {});
    syncSide();
  }

  browser.storage.onChanged.addListener((ch) => {
    if (ch.sidebarOpen) { open = !!ch.sidebarOpen.newValue; syncSide(); }
  });
  document.addEventListener('fullscreenchange', () => setTimeout(syncSide, 80));
  window.addEventListener('resize', () => syncSide());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open && side && !document.fullscreenElement) setOpen(false); });
  browser.storage.local.set({ sidebarOpen: false }).catch(() => {}); // start closed on every page load

  async function start(id) {
    const disc = createDiscussion({ mode: 'inline' });
    const mine = (page = { id, disc });
    await disc.ready;
    if (page !== mine) return;
    place();

    // Crunchyroll renders client-side: poll until series + episode appear.
    const t0 = Date.now();
    let info = readInfo();
    while (page === mine && (!info.title || !info.episode) && Date.now() - t0 < 15000) {
      await new Promise((r) => setTimeout(r, 500));
      info = readInfo();
      if (!disc.host.isConnected) place();
    }
    if (page !== mine) return;
    disc.load(info);
    syncSide();
  }

  function stop() {
    if (page) page.disc.host.remove();
    page = null;
    sideKey = '';
    if (side && !watchId()) syncSide();
  }

  function tick() {
    syncWatchlistGrid();
    syncTheme();
    const id = watchId();
    if (!id) { stop(); return; }
    if (!page || page.id !== id) { stop(); start(id); return; }
    const host = page.disc.host, w = $('div.body-wrapper');
    if (!host.isConnected || (w && w.nextElementSibling !== host)) place();
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'get-info') return Promise.resolve(page ? page.disc.info() : null);
    if (msg.type === 'toast' && page) {
      if (side && open) side.say(msg.result); else page.disc.say(msg.result);
      if (msg.result.state === 'updated') page.disc.refreshMal();
    }
  });

  setInterval(tick, 1000);
  tick();
})();
