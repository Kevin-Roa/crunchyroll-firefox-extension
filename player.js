// Player glue (runs in every Crunchyroll frame; the player itself lives in the top frame).
//  1. watches <video> elements and tells the background when an episode is (nearly) finished
//  2. adds a "Comments" icon as the first item of the player's bottom-right controls stack.
//     It only toggles the shared "sidebarOpen" flag; content.js owns and renders the sidebar itself.
(() => {
  'use strict';

  // ---------- episode finished detection ----------
  let threshold = 85;
  browser.storage.local.get('settings').then((r) => {
    if (r.settings && r.settings.threshold) threshold = r.settings.threshold;
  });
  browser.storage.onChanged.addListener((ch) => {
    if (ch.settings && ch.settings.newValue && ch.settings.newValue.threshold) {
      threshold = ch.settings.newValue.threshold;
    }
  });

  const SKIP_CREDITS = /skip\s*(the\s*)?(credits|ending|outro)/i;
  const seen = new WeakSet();

  function attach(v) {
    if (seen.has(v)) return;
    seen.add(v);
    let fired = false;
    const pct = () => (v.duration > 0 ? (v.currentTime / v.duration) * 100 : 0);
    // Ads and source swaps reuse/replace the <video> and make duration/currentTime briefly inconsistent
    // (e.g. an ad's currentTime against the episode's duration). Only trust a duration that has stayed
    // the same for a few seconds, and never while seeking.
    let lastDur = v.duration, durSince = Date.now();
    const resetDur = () => { lastDur = v.duration; durSince = Date.now(); };
    const durStable = () => {
      if (v.duration !== lastDur) { resetDur(); return false; }
      return Date.now() - durSince > 4000 && !v.seeking;
    };
    ['durationchange', 'loadedmetadata', 'loadstart', 'emptied'].forEach((ev) => v.addEventListener(ev, resetDur));
    const fire = (why) => {
      if (fired || !(v.duration > 120)) return; // ignore trailers / short clips
      if (!durStable() || pct() < 50) {
        console.log('[crr] ignored finish signal', why, { t: v.currentTime, d: v.duration, pct: pct() });
        return;
      }
      console.log('[crr] episode finished:', why, { t: v.currentTime, d: v.duration, pct: pct(), src: v.currentSrc });
      fired = true;
      browser.runtime.sendMessage({ type: 'episode-finished' }).catch(() => {});
    };
    // Crunchyroll shows a "Skip Credits" button while the ending plays: that also counts as finished,
    // even if the watch-% threshold hasn't been reached yet. Throttled DOM check; ignored before 50%
    // so an opening/mid-episode credits sequence can't trigger it.
    let lastSkipCheck = 0;
    const skipCreditsShown = () => {
      for (const el of document.querySelectorAll('button, [role="button"], a, [data-testid*="skip" i]')) {
        const label = (el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '');
        if (!SKIP_CREDITS.test(label)) continue;
        // Crunchyroll keeps this button mounted all the time and only fades it in (opacity-0 -> opacity-100,
        // aria-hidden="true" while hidden), so "exists" isn't enough: it must actually be visible.
        if (el.getClientRects().length && parseFloat(getComputedStyle(el).opacity) >= 0.5) return true;
      }
      return false;
    };
    v.addEventListener('loadstart', () => { fired = false; });
    v.addEventListener('emptied', () => { fired = false; });
    v.addEventListener('ended', () => fire('ended'));
    v.addEventListener('timeupdate', () => {
      if (fired) return;
      if (pct() >= threshold) { fire('threshold'); return; }
      const now = Date.now();
      if (now - lastSkipCheck < 1000 || pct() < 50) return;
      lastSkipCheck = now;
      if (skipCreditsShown()) fire('skip-credits');
    });
    v.addEventListener('seeked', () => {
      if (fired && pct() < threshold - 10) fired = false;
    });
    startFooterButton();
  }

  // ---------- footer button ----------
  const accent = () => document.documentElement.style.getPropertyValue('--crr-accent').trim() || '#f47521';
  const CHAT_PATH = 'M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm0 14H5.17L4 17.17V4h16v12z';
  const NS = 'http://www.w3.org/2000/svg';
  const MINE = 'data-crr-comments';
  const STACK = '[data-testid="bottom-right-controls-stack"]';

  let started = false, wantOpen = false;
  let footerBtn = null, footerPath = null, footerBase = '#fff';

  function paint() {
    if (footerPath) footerPath.setAttribute('fill', wantOpen ? accent() : footerBase);
    if (footerBtn) {
      footerBtn.title = wantOpen ? 'Hide discussion' : 'Show discussion';
      footerBtn.setAttribute('aria-pressed', String(wantOpen));
    }
  }

  function toggle() {
    wantOpen = !wantOpen;
    browser.storage.local.set({ sidebarOpen: wantOpen }).catch(() => {});
    paint();
  }

  // ---------- hotkey ----------
  // One plain key (configurable in settings, empty = off) toggles the sidebar. Registered on window in the
  // capture phase so it still fires when the player or the sidebar would otherwise swallow the key.
  let hotkey = 'd';
  browser.storage.local.get('settings').then((r) => {
    if (r.settings && typeof r.settings.hotkey === 'string') hotkey = r.settings.hotkey.toLowerCase();
  });
  browser.storage.onChanged.addListener((ch) => {
    if (ch.settings && ch.settings.newValue && typeof ch.settings.newValue.hotkey === 'string') hotkey = ch.settings.newValue.hotkey.toLowerCase();
  });
  window.addEventListener('keydown', (e) => {
    if (!hotkey || !started || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.key.toLowerCase() !== hotkey) return;
    const t = e.composedPath()[0];
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return; // typing
    e.preventDefault();
    e.stopPropagation();
    toggle();
  }, true);

  browser.storage.local.get('sidebarOpen').then((r) => { wantOpen = !!r.sidebarOpen; paint(); });
  browser.storage.onChanged.addListener((ch) => {
    if (ch.sidebarOpen) { wantOpen = !!ch.sidebarOpen.newValue; paint(); }
  });

  // Build our control as a copy of an existing one so size, spacing and styling match.
  function makeFooterButton(tpl) {
    const root = tpl.cloneNode(true);
    for (const el of [root, ...root.querySelectorAll('*')]) {
      for (const at of [...el.attributes]) {
        if (/^(id|name|href|data-testid|aria-|title|data-crr)/.test(at.name)) el.removeAttribute(at.name);
      }
    }
    root.setAttribute(MINE, '');
    const ctl = root.matches('button,[role="button"],a') ? root : (root.querySelector('button,[role="button"],a') || root);
    ctl.setAttribute('aria-label', 'Comments');
    ctl.setAttribute('title', 'Show discussion');
    if (ctl.tagName === 'BUTTON') ctl.type = 'button';
    if (!ctl.hasAttribute('tabindex')) ctl.tabIndex = 0;

    const srcSvg = tpl.querySelector('svg');
    const srcPath = srcSvg && srcSvg.querySelector('path');
    const cs = srcPath ? getComputedStyle(srcPath) : getComputedStyle(tpl);
    const fill = srcPath ? cs.fill : cs.color;
    footerBase = fill && fill !== 'none' && !/rgba\(0, 0, 0, 0\)/.test(fill) ? fill : '#fff';

    const svgs = root.querySelectorAll('svg');
    let svg = svgs[0];
    svgs.forEach((x, i) => { if (i) x.remove(); });
    if (svg) {
      while (svg.firstChild) svg.firstChild.remove();
      svg.removeAttribute('fill');
    } else {
      svg = document.createElementNS(NS, 'svg');
      const sz = Math.round(Math.min(28, Math.max(18, tpl.getBoundingClientRect().height * 0.5)));
      svg.setAttribute('width', sz); svg.setAttribute('height', sz);
      ctl.append(svg);
    }
    svg.setAttribute('viewBox', '0 0 24 24');
    footerPath = document.createElementNS(NS, 'path');
    footerPath.setAttribute('d', CHAT_PATH);
    footerPath.setAttribute('fill', footerBase);
    svg.append(footerPath);

    root.addEventListener('mouseenter', () => footerPath.setAttribute('fill', accent()));
    root.addEventListener('mouseleave', () => paint());
    for (const ev of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'dblclick']) root.addEventListener(ev, (e) => e.stopPropagation());
    root.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); toggle(); });
    root.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
    return root;
  }

  // Our button must be the FIRST item of the bottom-right controls stack.
  const footerReady = () => !!(footerBtn && footerBtn.isConnected && footerBtn.parentElement &&
    footerBtn.parentElement.firstElementChild === footerBtn);

  function ensureFooterButton() {
    if (footerReady()) return true;
    const stack = document.querySelector(STACK);
    if (!stack) return false;
    if (footerBtn && footerBtn.isConnected && footerBtn.parentElement === stack) {
      stack.insertBefore(footerBtn, stack.firstElementChild); // React re-ordered children: move back to the front
    } else {
      const tpl = [...stack.children].find((c) => !c.hasAttribute(MINE));
      if (!tpl) return false;
      footerBtn = makeFooterButton(tpl);
      stack.insertBefore(footerBtn, stack.firstElementChild);
    }
    paint();
    return true;
  }

  function startFooterButton() {
    if (started) return;
    if (window === window.top && !/\/watch\//.test(location.pathname)) return; // only on watch pages
    started = true;

    let pending = false;
    const check = () => {
      pending = false;
      // Crunchyroll is a single-page app: do nothing once we've navigated away from a watch page
      if (window === window.top && !/\/watch\//.test(location.pathname)) return;
      ensureFooterButton();
    };
    new MutationObserver(() => {
      if (pending || footerReady()) return;
      pending = true;
      requestAnimationFrame(check);
    }).observe(document, { childList: true, subtree: true });
    setInterval(check, 1500); // covers controls that mount without further DOM mutations
    check();
  }

  function scan() {
    document.querySelectorAll('video').forEach(attach);
  }

  scan();
  new MutationObserver(scan).observe(document, { childList: true, subtree: true });
})();
