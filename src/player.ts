// Player glue (runs in every Crunchyroll frame; the player itself lives in the top frame).
//  1. watches <video> elements and tells the background when an episode is (nearly) finished
//  2. adds a "Comments" icon as the first item of the player's bottom-right controls stack, and a "Quality" menu
//     right after it. Comments only toggles the shared "sidebarOpen" flag; content.js owns the sidebar itself.
//  3. quality: passes the setting to quality.js (MAIN world, rewrites the stream manifests) and reloads the
//     stream when it changes mid-episode; double-click fullscreen; auto-skip intro/credits; playback speed.
//  4. answers the popup's {type:'player-state'} in the top frame.
(() => {
  'use strict';

  type MenuKind = 'quality' | 'settings';
  type PlayerMenu = { host: HTMLElement; list: HTMLElement; kind: MenuKind; saved: string[][] };
  type CompletionControls = { isFired: () => boolean; suppress: (ms: number) => void };
  type QualityResume = { path: string; ts: number; t: number; paused: boolean; fired: boolean };
  const TOP = window === window.top;
  const de = () => document.documentElement;
  const onWatch = () => !TOP || /\/watch\//.test(location.pathname);
  const STACK = '[data-testid="bottom-right-controls-stack"]';
  const QUALITY_VALUES = ['auto', 'max', '2160', '1080', '720', '480', '360', '240'];

  // ---------- settings ----------
  let threshold = 85; // % of playback that counts as "finished"
  let hotkey = 'd'; // toggles the sidebar ('' = off)
  let quality: string | null = null; // null until the first settings read
  let rate = 1;
  let dblClickFs = true;
  let skipIntro = false, skipRecap = false, skipCredits = false;
  let pauseOnHidden = false;
  const rateSave = CRR_STATE_MACHINES.latestOperation();
  let rateSaveTimer = 0;

  const applySettings = (s: Settings) => {
    if (!s) return;
    if (s.threshold) threshold = s.threshold;
    if (typeof s.hotkey === 'string') hotkey = s.hotkey.toLowerCase();
    dblClickFs = s.dblClickFullscreen !== false;
    skipIntro = !!s.autoSkipIntro;
    skipRecap = !!s.autoSkipRecap;
    skipCredits = !!s.autoSkipCredits;
    pauseOnHidden = !!s.pauseOnHidden;
    if (rateSave.phase !== 'scheduled' && rateSave.phase !== 'saving') setRate(s.playbackRate, false);
    setQuality(QUALITY_VALUES.includes(String(s.quality)) ? String(s.quality) : 'auto');
  };
  if (globalThis.CRR_SETTINGS) CRR_SETTINGS.watch(applySettings);

  // ---------- helpers ----------
  // The biggest <video> on the page is the episode (ads / previews are smaller or absent).
  function mainVideo() {
    let best: HTMLVideoElement | null = null;
    let area = -1;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (a > area) { best = v; area = a; }
    }
    return best;
  }

  // Crunchyroll keeps its skip buttons mounted all the time and only fades them in (opacity-0 -> opacity-100,
  // aria-hidden="true" while hidden), so "exists" isn't enough: it must actually be visible.
  function shown(el: Element | null) {
    if (!el || !el.isConnected || !el.getClientRects().length) return false;
    for (let e: Element | null = el, i = 0; e && e.nodeType === 1 && i < 6; e = e.parentElement, i++) {
      if (e.getAttribute('aria-hidden') === 'true') return false;
      const cs = getComputedStyle(e);
      if (parseFloat(cs.opacity) < 0.5 || cs.visibility === 'hidden') return false;
    }
    return true;
  }

  const SKIP_CREDITS = /skip\s*(the\s*)?(credits|ending|outro)/i;
  const SKIP_INTRO = /skip\s*(the\s*)?(intro|opening|op)\b/i;
  const SKIP_RECAP = /skip\s*(the\s*)?recap\b/i;
  function findSkip(re: RegExp) {
    for (const el of document.querySelectorAll<HTMLElement>('button, [role="button"], a, [data-testid*="skip" i]')) {
      const label = (el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '');
      if (!re.test(label) || !shown(el)) continue;
      return el.matches('button, [role="button"], a') ? el : (el.querySelector<HTMLElement>('button, [role="button"], a') || el);
    }
    return null;
  }

  // Same rule as quality.js: closest height at or below the target, else the lowest above. null = adaptive.
  function pickHeight(heights: number[], q: string) {
    const hs = [...new Set(heights.filter((h) => h > 0))].sort((a, b) => b - a);
    if (!hs.length || q === 'auto') return null;
    if (q === 'max') return hs[0];
    const n = parseInt(q, 10);
    const below = hs.find((h) => h <= n);
    return below != null ? below : hs[hs.length - 1];
  }

  // What quality.js reported: { available: [heights desc], active: height the manifest is limited to | null, live }
  function qualityInfo() {
    try {
      const o: { available?: number[]; active?: number; live?: boolean } | null = JSON.parse((de() && de().getAttribute('data-crr-quality-info')) || 'null');
      if (o && Array.isArray(o.available)) {
        return { available: o.available.filter((h) => typeof h === 'number' && h > 0).sort((a, b) => b - a), active: typeof o.active === 'number' ? o.active : null, live: !!o.live };
      }
    } catch (e) { /* ignore */ }
    return { available: [], active: null, live: false };
  }
  const isTyping = (e: Event) => {
    const t = e.composedPath()[0];
    return t instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
  };

  // ---------- episode finished detection (+ auto-skip, speed, quality resume) ----------
  const seen = new WeakSet<HTMLVideoElement>();
  const videoState = new WeakMap<HTMLVideoElement, CompletionControls>(); // video -> { isFired(), setFired(b), suppress(ms) }
  const RESUME_KEY = 'crr-quality-resume';

  function readResume(): QualityResume | null {
    try {
      const r: QualityResume | null = JSON.parse(sessionStorage.getItem(RESUME_KEY) || 'null');
      if (r && r.path === location.pathname && Date.now() - r.ts < 120000 && r.t > 0) return r;
      if (r) sessionStorage.removeItem(RESUME_KEY);
    } catch (e) { /* ignore */ }
    return null;
  }

  function attach(v: HTMLVideoElement) {
    if (seen.has(v)) return;
    seen.add(v);
    let completion = CRR_STATE_MACHINES.episodeInitial();
    const transition = (event: Parameters<typeof CRR_STATE_MACHINES.episodeTransition>[1]) => { completion = CRR_STATE_MACHINES.episodeTransition(completion, event); };
    const isFired = () => completion.phase === 'fired';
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
    const fire = () => {
      if (isFired() || !(v.duration > 120) || Date.now() < completion.suppressUntil) return;
      const before = completion.phase;
      transition({ type: 'finish', duration: v.duration, now: Date.now(), stable: durStable(), percent: pct() });
      if (before === completion.phase) return;
      browser.runtime.sendMessage({ type: 'episode-finished' }).catch(() => {});
    };
    videoState.set(v, { isFired, suppress: (ms: number) => transition({ type: 'suppress', now: Date.now(), durationMs: ms }) });

    // Crunchyroll shows a "Skip Credits" button while the ending plays: that also counts as finished,
    // even if the watch-% threshold hasn't been reached yet. Throttled DOM check; ignored before 50%
    // so an opening/mid-episode credits sequence can't trigger it.
    let lastSkipCheck = 0, lastAutoSkip = 0;
    const skipButtons = new Map<HTMLElement, 'clicked'>(); // skip buttons we already clicked during their current appearance
    const autoSkip = () => {
      for (const el of skipButtons.keys()) if (!shown(el)) skipButtons.delete(el); // faded out: may be clicked next time
      const tryClick = (re: RegExp, before?: () => void) => {
        const b = findSkip(re);
        if (!b || skipButtons.get(b) === 'clicked') return;
        skipButtons.set(b, 'clicked');
        if (before) before();
        b.click();
      };
      if (skipIntro) tryClick(SKIP_INTRO);
      if (skipRecap) tryClick(SKIP_RECAP);
      if (skipCredits) tryClick(SKIP_CREDITS, fire); // finish signal first, then skip
    };
    v.addEventListener('loadstart', () => transition({ type: 'source-reset' }));
    v.addEventListener('emptied', () => transition({ type: 'source-reset' }));
    v.addEventListener('ended', () => fire());
    v.addEventListener('timeupdate', () => {
      const now = Date.now();
      if ((skipIntro || skipRecap || skipCredits) && now - lastAutoSkip >= 500 && onWatch()) { lastAutoSkip = now; autoSkip(); }
      if (isFired()) return;
      if (pct() >= threshold) { fire(); return; }
      if (now - lastSkipCheck < 1000 || pct() < 50) return;
      lastSkipCheck = now;
      if (findSkip(SKIP_CREDITS)) fire();
    });
    v.addEventListener('seeked', () => {
      transition({ type: 'seeked', percent: pct(), threshold });
    });

    // playback speed: re-apply after source changes (new episode, ads ending)
    for (const ev of ['loadedmetadata', 'loadeddata', 'playing', 'pause', 'seeking', 'seeked']) v.addEventListener(ev, () => { if (v === mainVideo()) applyRate(v); });
    let sourceAt = Date.now(), interactionAt = 0;
    for (const ev of ['pause', 'seeking', 'seeked']) v.addEventListener(ev, () => { interactionAt = Date.now(); setTimeout(() => applyRate(v), 100); });
    for (const ev of ['loadstart', 'emptied', 'loadedmetadata']) v.addEventListener(ev, () => { sourceAt = Date.now(); });
    v.addEventListener('ratechange', () => {
      if (v !== mainVideo() || !onWatch()) return;
      const now = Date.now();
      if (now - lastRateApply < 500) return; // our own change
      if (now - sourceAt < 2000 || now - interactionAt < 1500 || v.seeking || v.paused) { applyRate(v); return; } // their player resetting the speed on load: keep ours
      const r = clampRate(v.playbackRate);
      if (Math.abs(r - rate) > 0.001) setRate(r, true);
    });

    // back from a quality reload: seek to where we were, without counting it as finished again
    const resume = TOP && onWatch() ? readResume() : null;
    if (resume) {
      let resumePhase = 'pending';
      const go = () => {
        if (resumePhase !== 'pending' || !(v.duration > 120) || !(v.duration > resume.t + 1)) return;
        resumePhase = 'restored';
        try { sessionStorage.removeItem(RESUME_KEY); } catch (e) { /* ignore */ }
        transition({ type: 'restore', now: Date.now(), suppressMs: 8000, fired: !!resume.fired });
        const seek = () => { if (Math.abs(v.currentTime - resume.t) > 3) v.currentTime = resume.t; };
        seek();
        setTimeout(seek, 1500); // the player may apply its own resume position after ours
        if (resume.paused) setTimeout(() => { try { v.pause(); } catch (e) { /* ignore */ } }, 300);
      };
      for (const ev of ['loadedmetadata', 'durationchange', 'canplay', 'playing']) v.addEventListener(ev, go);
      go();
    }

    startFooterButton();
  }

  // ---------- quality ----------
  // quality.js (MAIN world) reads <html data-crr-quality> whenever a manifest loads, and localStorage at
  // document_start before this script has read the settings.
  let qualityReload: { phase: 'idle' | 'reloading' } | { phase: 'scheduled'; timer: number } = { phase: 'idle' };
  function setQuality(q: string) {
    const prev = quality;
    quality = q;
    if (TOP) {
      try { de().setAttribute('data-crr-quality', q); } catch (e) { /* ignore */ }
      try { localStorage.setItem('crr-quality', q); } catch (e) { /* ignore */ }
    }
    paintQuality();
    if (prev === null || prev === q || !TOP) return;
    try { document.dispatchEvent(new CustomEvent('crr-quality-change')); } catch (e) { /* ignore */ }
    if (qualityReload.phase === 'scheduled') clearTimeout(qualityReload.timer);
    qualityReload = { phase: 'scheduled', timer: setTimeout(reloadForQuality, 700) }; // coalesce quick successive changes
  }

  // Without a live player API the new quality only applies to the next manifest load, so reload the page and
  // seek back. Only when an episode is actually loaded mid-way.
  function reloadForQuality() {
    qualityReload = { phase: 'idle' };
    const info = qualityInfo();
    if (info.live || !info.available.length) return; // applied live / quality.js never saw a manifest
    const v = mainVideo();
    if (!v || !onWatch() || v.ended || !(v.duration > 120) || !(v.currentTime > 1) || v.readyState < 1) return;
    if (pickHeight(info.available, quality || 'auto') === info.active) return; // the stream is already at that height
    const st = videoState.get(v);
    try {
      sessionStorage.setItem(RESUME_KEY, JSON.stringify({
        path: location.pathname, t: v.currentTime, paused: v.paused, fired: !!(st && st.isFired()), ts: Date.now(),
      }));
    } catch (e) { return; } // can't come back to the same spot: don't reload
    if (st) st.suppress(60000);
    qualityReload = { phase: 'reloading' };
    location.reload();
  }

  // ---------- playback speed ----------
  const clampRate = (r: number) => Math.min(3, Math.max(0.25, Math.round((Number(r) || 1) * 100) / 100));
  const fmtRate = (r: number) => String(+r.toFixed(2)) + '×';
  let lastRateApply = 0;
  function applyRate(v = mainVideo()) {
    if (!v || !onWatch()) return;
    try { v.defaultPlaybackRate = rate; if (Math.abs(v.playbackRate - rate) > 0.001) { lastRateApply = Date.now(); v.playbackRate = rate; } } catch (e) { /* ignore */ }
  }
  function setRate(r: number, fromUser: boolean) {
    const next = clampRate(r);
    const changed = next !== rate;
    rate = next;
    applyRate();
    if (changed && controlsReady()) { showOsd(fmtRate(rate)); syncSpeedUi(); }
    if (fromUser) {
      clearTimeout(rateSaveTimer);
      rateSave.begin('scheduled');
      rateSaveTimer = setTimeout(() => {
        const saving = rateSave.begin('saving');
        CRR_SETTINGS.save({ playbackRate: rate }).then(
          () => rateSave.settle(saving, 'saved'),
          () => rateSave.settle(saving, 'failed'),
        );
      }, 300);
    }
  }

  // small transient indicator inside the player (so it's visible in fullscreen too)
  let osd: HTMLElement | null = null;
  const osdDisplay = CRR_STATE_MACHINES.timedDisplay();
  function showOsd(text: string) {
    const v = mainVideo();
    if (!v || !onWatch()) return;
    const box = v.offsetParent || v.parentElement;
    if (!box) return;
    if (!osd) {
      osd = document.createElement('div');
      osd.setAttribute('data-crr-ui', 'osd');
      osd.setAttribute('aria-live', 'polite');
      osd.style.cssText = 'position:absolute;z-index:2147483647;pointer-events:none;transform:translate(-50%,0);' +
        'background:rgba(0,0,0,.7);color:#fff;font:600 20px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;' +
        'padding:8px 16px;border-radius:8px;opacity:0;transition:opacity .25s;white-space:nowrap;';
    }
    if (osd.parentElement !== box) box.append(osd);
    const vr = v.getBoundingClientRect(), br = box.getBoundingClientRect();
    osd.style.left = (vr.left - br.left + vr.width / 2) + 'px';
    osd.style.top = (vr.top - br.top + vr.height * 0.1) + 'px';
    osd.textContent = text;
    const indicator = osd;
    osdDisplay.show(() => { indicator.style.opacity = '0'; }, 900);
    osd.style.opacity = '1';
  }

  // ---------- footer buttons ----------
  // Same look as Crunchyroll's own controls: grey icon, white while hovered. (The idle color is sampled from one
  // of their buttons; HOVER_FILL is what they switch to.)
  const IDLE_FILL = 'rgb(218, 218, 218)';
  const HOVER_FILL = '#fff';
  const CHAT_PATH = 'M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm0 14H5.17L4 17.17V4h16v12z';
  // outlined like the other player icons (even-odd: frame + "HD" letters)
  const HD_PATH = 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm0 2v12h14V6H5z' +
    'M7 9h1.5v2.25H10V9h1.5v6H10v-2.25H8.5V15H7z' +
    'M13 9h3a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-3zm1.5 1.5v3H16a.5.5 0 0 0 .5-.5v-2a.5.5 0 0 0-.5-.5z';
  // fallback gear (outlined) when Crunchyroll's own gear icon can't be reused
  const GEAR_PATH = 'M19.43 12.98c.04-.32.07-.64.07-.98s-.03-.66-.07-.98l2.11-1.65a.5.5 0 0 0 .12-.64l-2-3.46a.5.5 0 0 0-.61-.22l-2.49 1a7.3 7.3 0 0 0-1.69-.98l-.38-2.65A.49.49 0 0 0 14 2h-4a.49.49 0 0 0-.49.42l-.38 2.65c-.61.25-1.17.59-1.69.98l-2.49-1a.5.5 0 0 0-.61.22l-2 3.46a.49.49 0 0 0 .12.64l2.11 1.65c-.04.32-.07.65-.07.98s.03.66.07.98l-2.11 1.65a.5.5 0 0 0-.12.64l2 3.46a.5.5 0 0 0 .61.22l2.49-1c.52.4 1.08.73 1.69.98l.38 2.65c.03.24.24.42.49.42h4c.25 0 .46-.18.49-.42l.38-2.65c.61-.25 1.17-.59 1.69-.98l2.49 1a.5.5 0 0 0 .61-.22l2-3.46a.5.5 0 0 0-.12-.64zM12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7zm0-2a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z';
  const NS = 'http://www.w3.org/2000/svg';
  const MINE = 'data-crr-comments';
  const QMINE = 'data-crr-quality-btn';
  const SMINE = 'data-crr-settings-btn';
  const isMine = (el: Element) => el.hasAttribute(MINE) || el.hasAttribute(QMINE) || el.hasAttribute(SMINE);

  let controlsPhase = 'waiting', wantOpen = false;
  const controlsReady = () => controlsPhase === 'ready';
  let footerBtn: HTMLElement | null = null, footerPath: SVGElement | null = null, footerBase = IDLE_FILL, footerHover = false;
  let qualityBtn: HTMLElement | null = null, qualityPath: SVGElement | null = null, qualityBase = IDLE_FILL, qualityHover = false;
  let settingsBtn: HTMLElement | null = null, settingsPaths: SVGElement[] = [], settingsBase = IDLE_FILL, settingsHover = false;

  function paint() {
    if (footerPath && !footerHover) footerPath.setAttribute('fill', footerBase);
    if (footerBtn) {
      footerBtn.title = wantOpen ? 'Hide discussion' : 'Show discussion';
      footerBtn.setAttribute('aria-pressed', String(wantOpen));
    }
  }

  const heightLabel = (h: number) => h + 'p' + (h >= 2160 ? ' 4K' : '');
  function qualityLabel(q: string) {
    if (q === 'auto') return 'Auto';
    if (q === 'max') return 'Max';
    return heightLabel(parseInt(q, 10));
  }
  function paintQuality() {
    if (!qualityBtn) return;
    const v = mainVideo();
    const now = v && v.videoHeight ? ' (now ' + v.videoHeight + 'p)' : '';
    const ctl = qualityBtn.matches('button,[role="button"],a') ? qualityBtn : (qualityBtn.querySelector('button,[role="button"],a') || qualityBtn);
    ctl.setAttribute('title', 'Quality: ' + qualityLabel(quality || 'auto') + now);
    const open = menu && menu.kind === 'quality';
    if (qualityPath && !qualityHover && !open) qualityPath.setAttribute('fill', qualityBase);
    if (open) rerenderKeepFocus();
  }

  function toggle() {
    closeMenu(); // toggling the discussion closes an open player menu (the menus never close the sidebar)
    closeNativeMenus();
    wantOpen = !wantOpen;
    browser.storage.local.set({ sidebarOpen: wantOpen }).catch(() => {});
    paint();
  }

  // ---------- hotkeys ----------
  // One plain key (configurable in settings, empty = off) toggles the sidebar; Shift+. / Shift+, change the
  // playback speed and Shift+0 resets it. Registered on window in the capture phase so they still fire when the
  // player or the sidebar would otherwise swallow the key.
  window.addEventListener('keydown', (e) => {
    if (!controlsReady() || e.ctrlKey || e.metaKey || e.altKey || !e.key) return;
    if (e.shiftKey && onWatch()) {
      if (e.code === 'KeyP' && !isTyping(e) && mainVideo()) {
        e.preventDefault();
        e.stopPropagation();
        togglePip();
        return;
      }
      const dir = e.code === 'Period' || e.key === '>' ? 1 : e.code === 'Comma' || e.key === '<' ? -1 : e.code === 'Digit0' || e.code === 'Numpad0' ? 0 : null;
      if (dir !== null) {
        if (isTyping(e) || !mainVideo()) return;
        e.preventDefault();
        e.stopPropagation();
        const next = dir === 0 ? 1 : clampRate(Math.round((rate + dir * 0.25) * 4) / 4);
        if (next === rate) showOsd(fmtRate(rate)); else setRate(next, true);
        return;
      }
    }
    if (!hotkey || e.repeat || e.key.toLowerCase() !== hotkey) return;
    if (isTyping(e)) return;
    e.preventDefault();
    e.stopPropagation();
    toggle();
  }, true);

  // Pause when the tab is hidden (setting), unless the video is in picture-in-picture.
  document.addEventListener('visibilitychange', () => {
    if (!pauseOnHidden || !document.hidden || !onWatch() || document.pictureInPictureElement) return;
    const v = mainVideo();
    if (v && !v.paused) { try { v.pause(); } catch (e) { /* ignore */ } }
  });

  async function togglePip() {
    const v = mainVideo();
    if (!v || !document.pictureInPictureEnabled) { showOsd('Picture-in-picture unavailable'); return; }
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else { v.removeAttribute('disablepictureinpicture'); await v.requestPictureInPicture(); }
    } catch (e) { showOsd('Picture-in-picture unavailable'); }
  }

  browser.storage.local.get('sidebarOpen').then((r) => { wantOpen = !!r.sidebarOpen; paint(); }).catch(() => {});
  browser.storage.onChanged.addListener((ch) => {
    if (ch.sidebarOpen) { wantOpen = !!ch.sidebarOpen.newValue; paint(); }
  });

  // Build our control as a copy of an existing one so size, spacing and styling match.
  function makeControl(tpl: HTMLElement, { marker, label, title, d, fillRule, keepIcon, onActivate, onHover }: { marker: string; label: string; title: string; d: string; fillRule?: string; keepIcon?: boolean; onActivate: () => void; onHover: (hovered: boolean) => void }) {
    const root = tpl.cloneNode(true) as HTMLElement;
    for (const el of [root, ...root.querySelectorAll('*')]) {
      for (const at of [...el.attributes]) {
        if (/^(id|name|href|data-testid|aria-|title|data-crr)/.test(at.name)) el.removeAttribute(at.name);
      }
    }
    root.setAttribute(marker, '');
    const ctl = root.matches('button,[role="button"],a') ? root : (root.querySelector<HTMLElement>('button,[role="button"],a') || root);
    ctl.setAttribute('aria-label', label);
    ctl.setAttribute('title', title);
    if (ctl instanceof HTMLButtonElement) ctl.type = 'button';
    if (!ctl.hasAttribute('tabindex')) ctl.tabIndex = 0;

    const srcSvg = tpl.querySelector('svg');
    const srcPath = srcSvg && srcSvg.querySelector('path');
    const cs = srcPath ? getComputedStyle(srcPath) : getComputedStyle(tpl);
    const fill = srcPath ? cs.fill : cs.color;
    const useCurrent = !!tpl.querySelector('svg [fill="currentColor" i], svg[fill="currentColor" i]');
    // their idle grey; pure white means we sampled a hovered/active control, so use the usual grey instead
    const base = useCurrent ? 'currentColor' : (fill && fill !== 'none' && !/rgba\(0, 0, 0, 0\)|^rgb\(255, 255, 255\)$/.test(fill) ? fill : IDLE_FILL);
    const hoverFill = useCurrent ? 'currentColor' : HOVER_FILL;

    let paths: SVGElement[];
    const kept = keepIcon ? [...root.querySelectorAll<SVGPathElement>('svg path')].filter((p) => p.getAttribute('fill') !== 'none') : [];
    if (kept.length) { // reuse the template's own icon (their gear), recolored like ours
      paths = kept;
    } else {
      const svgs = root.querySelectorAll('svg');
      let svg = svgs[0];
      svgs.forEach((x, i) => { if (i) x.remove(); });
      if (svg) {
        while (svg.firstChild) svg.firstChild.remove();
        svg.removeAttribute('fill');
      } else {
        svg = document.createElementNS(NS, 'svg');
        const sz = Math.round(Math.min(28, Math.max(18, tpl.getBoundingClientRect().height * 0.5)));
        svg.setAttribute('width', String(sz)); svg.setAttribute('height', String(sz));
        ctl.append(svg);
      }
      svg.setAttribute('viewBox', '0 0 24 24');
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      if (fillRule) { p.setAttribute('fill-rule', fillRule); p.setAttribute('clip-rule', fillRule); }
      svg.append(p);
      paths = [p];
    }
    for (const p of paths) p.setAttribute('fill', base);
    const path = paths[0];

    const isOpen = () => !!(menu && btnFor(menu.kind) === root);
    const hover = (on: boolean) => { onHover(on); for (const p of paths) p.setAttribute('fill', on || isOpen() ? hoverFill : base); };
    root.addEventListener('mouseenter', () => hover(true));
    root.addEventListener('mouseleave', () => hover(false));
    root.addEventListener('focusin', () => hover(true));
    root.addEventListener('focusout', () => hover(false));
    // pointerdown/mousedown are allowed to bubble so Crunchyroll's own menus see an "outside click" and close;
    // the click itself never reaches the player (it would toggle play/pause)
    for (const ev of ['mouseup', 'pointerup', 'touchend', 'dblclick']) root.addEventListener(ev, (e) => e.stopPropagation());
    root.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); onActivate(); });
    root.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onActivate(); }
    });
    return { root, path, paths, base };
  }

  function makeFooterButton(tpl: HTMLElement) {
    const c = makeControl(tpl, { marker: MINE, label: 'Comments', title: 'Show discussion', d: CHAT_PATH, onActivate: toggle, onHover: (on) => { footerHover = on; } });
    footerPath = c.path; footerBase = c.base;
    return c.root;
  }
  function makeQualityButton(tpl: HTMLElement) {
    const c = makeControl(tpl, { marker: QMINE, label: 'Quality', title: 'Quality', d: HD_PATH, fillRule: 'evenodd', onActivate: () => toggleMenu('quality'), onHover: (on) => { qualityHover = on; } });
    qualityPath = c.path; qualityBase = c.base;
    ctlOf(c.root)?.setAttribute('aria-haspopup', 'menu');
    return c.root;
  }
  function makeSettingsButton(tpl: HTMLElement, keepIcon: boolean) {
    const c = makeControl(tpl, { marker: SMINE, label: 'Settings', title: 'Settings', d: GEAR_PATH, fillRule: 'evenodd', keepIcon, onActivate: () => toggleMenu('settings'), onHover: (on) => { settingsHover = on; } });
    settingsPaths = c.paths; settingsBase = c.base;
    ctlOf(c.root)?.setAttribute('aria-haspopup', 'menu');
    return c.root;
  }

  // ---------- menus (quality + player settings) ----------
  // Styled like Crunchyroll's own player settings menu (sampled from it): #272727 panel attached to the top of an
  // active button tile, 18px bold section title, 14px rows, circled check on the selection, their pill switch.
  let menu: PlayerMenu | null = null; // { host, list, kind: 'quality' | 'settings' }
  const btnFor = (kind: MenuKind) => (kind === 'quality' ? qualityBtn : settingsBtn);
  const ctlOf = (root: HTMLElement | null) => root && (root.matches('button,[role="button"],a') ? root : (root.querySelector<HTMLElement>('button,[role="button"],a') || root));

  function menuItems() {
    const info = qualityInfo();
    const items = [{ value: 'auto', label: 'Auto' }, { value: 'max', label: 'Highest Available' }];
    if (!info.available.length) {
      for (const q of QUALITY_VALUES.slice(3)) items.push({ value: q, label: heightLabel(+q) });
      return items;
    }
    // one entry per reachable height, using the setting value that selects it (exact match preferred)
    const byHeight = new Map<number, string>();
    for (const q of QUALITY_VALUES.slice(2)) {
      const h = pickHeight(info.available, q);
      if (h != null && (!byHeight.has(h) || +q === h)) byHeight.set(h, q);
    }
    if (quality && !['auto', 'max'].includes(quality)) { // keep the saved value selectable/marked
      const h = pickHeight(info.available, quality || 'auto');
      if (h != null && byHeight.get(h) !== quality && Number(byHeight.get(h)) !== h) byHeight.set(h, quality);
    }
    for (const [h, q] of [...byHeight].sort((a, b) => b[0] - a[0])) items.push({ value: q, label: heightLabel(h) });
    return items;
  }

  const CHECK_PATH = 'M22 12C22 17.5228 17.5228 22 12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2C17.5228 2 22 6.47715 22 12ZM15.7929 8.29289L17.2071 9.70711L10.5 16.4142L6.79289 12.7071L8.20711 11.2929L10.5 13.5858L15.7929 8.29289Z';
  const CROSS_PATH = 'M22 12C22 17.5228 17.5228 22 12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2C17.5228 2 22 6.47715 22 12ZM12 13.4141L9.10713 16.307L7.69292 14.8928L10.5858 11.9999L7.69292 9.10701L9.10713 7.6928L12 10.5857L14.8929 7.6928L16.3071 9.10701L13.4142 11.9999L16.3071 14.8928L14.8929 16.307L12 13.4141Z';
  const MENU_BG = '#272727';
  const MENU_CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    .m { width: 240px; min-width: 200px; max-height: min(460px, 70vh); overflow-y: auto; background: ${MENU_BG};
      border-radius: 8px 8px 0 8px; color: #fff; font-family: var(--f); -webkit-font-smoothing: antialiased; scrollbar-width: thin; }
    .m.wide { width: 280px; }
    .m.below { border-radius: 8px 0 8px 8px; }
    .title { position: sticky; top: 0; z-index: 1; background: ${MENU_BG}; padding: 20px 20px 12px; font-size: 18px; font-weight: 700;
      line-height: 24px; letter-spacing: -0.54px; user-select: none; display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
    .title small { font-size: 12px; font-weight: 400; letter-spacing: 0; color: #a0a0a0; }
    .it { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; padding: 13px 20px; border: 0;
      background: none; color: inherit; font: inherit; text-align: start; cursor: pointer; user-select: none; transition: background-color .15s; }
    .it:hover, .it:focus-visible { background: #3a3a3a; } .it:active { background: #4a4a4a; }
    .it:focus-visible { outline: 4px solid var(--crr-accent, #ff640a); outline-offset: -4px; }
    .it[role="menuitemradio"][aria-checked="true"] { background: rgba(255,255,255,.06); }
    .it[role="menuitemradio"][aria-checked="true"]:hover { background: #3a3a3a; }
    .it[aria-disabled="true"] { opacity: .5; cursor: default; }
    .txt { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; }
    .lbl { font-size: 14px; line-height: 20px; color: #fafafa; }
    .desc { font-size: 12px; line-height: 16px; color: #a3a3a3; }
    .ck { width: 24px; height: 24px; flex: none; color: #fff; }
    .ck svg { display: block; }
    /* Crunchyroll's switch: 40x24 outlined pill, 20px knob that is a circled X (off) or a circled check (on) */
    .sw { position: relative; flex: none; width: 40px; height: 24px; border: 2px solid #fafafa; border-radius: 999px; transition: border-color .2s; }
    .sw svg { position: absolute; left: 0; top: 0; bottom: 0; margin: auto; width: 20px; height: 20px; color: #fafafa; transition: transform .2s, color .2s; }
    .sw.on { border-color: var(--crr-accent, #ff640a); }
    .sw.on svg { transform: translateX(16px); color: var(--crr-accent, #ff640a); }
    .it:hover .sw.on { filter: brightness(.9); }
    .sep { height: 1px; background: #3a3a3a; margin: 4px 0; }
  `;

  function circleIcon(d: string) {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '24'); svg.setAttribute('height', '24'); svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d); p.setAttribute('fill', 'currentColor'); p.setAttribute('fill-rule', 'evenodd'); p.setAttribute('clip-rule', 'evenodd');
    svg.append(p);
    return svg;
  }
  const mk = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function menuTitle(text: string, small?: string) {
    const head = mk('div', 'title', text);
    head.setAttribute('role', 'separator');
    if (small) head.append(mk('small', '', small));
    return head;
  }

  // keyboard: Enter/Space activate, arrows move between rows
  function rowKeys(row: HTMLElement, activate: () => void) {
    row.addEventListener('click', (e) => { e.stopPropagation(); if (row.getAttribute('aria-disabled') !== 'true') activate(); });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (row.getAttribute('aria-disabled') !== 'true') activate(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = [...(menu?.list.querySelectorAll<HTMLElement>('.it') ?? [])];
        const i = items.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1);
        items[(i + items.length) % items.length].focus();
      }
    });
  }

  function renderQualityMenu(list: HTMLElement) {
    const v = mainVideo();
    const cur = quality || 'auto';
    const info = qualityInfo();
    list.append(menuTitle('Quality', v && v.videoHeight ? 'Playing ' + v.videoHeight + 'p' : ''));
    for (const it of menuItems()) {
      const on = it.value === cur;
      const row = mk('div', 'it');
      row.tabIndex = 0;
      row.setAttribute('role', 'menuitemradio');
      row.setAttribute('aria-checked', String(on));
      row.setAttribute('aria-label', it.label);
      const txt = mk('div', 'txt');
      txt.append(mk('span', 'lbl', it.label));
      // only the two adaptive choices need explaining; resolutions are self-explanatory
      if (it.value === 'auto') txt.append(mk('span', 'desc', 'Adjusts to your connection speed.'));
      if (it.value === 'max') txt.append(mk('span', 'desc', info.available.length ? `Always the highest quality (${heightLabel(info.available[0])}).` : 'Always the highest quality available.'));
      const ck = mk('div', 'ck');
      if (on) ck.append(circleIcon(CHECK_PATH));
      row.append(txt, ck);
      rowKeys(row, () => {
        closeMenu();
        if (it.value !== cur && globalThis.CRR_SETTINGS) CRR_SETTINGS.save({ quality: it.value }).catch(() => {});
      });
      list.append(row);
    }
  }

  // Player settings: Crunchyroll's own "Autoplay Next" (its settings menu is hidden, see below) plus ours.
  const SETTING_ROWS: readonly [keyof Settings, string][] = [
    ['dblClickFullscreen', 'Double-click for fullscreen'],
    ['autoSkipIntro', 'Skip intro automatically'],
    ['autoSkipRecap', 'Skip recap automatically'],
    ['autoSkipCredits', 'Skip credits automatically'],
    ['pauseOnHidden', 'Pause when switching tabs'],
  ];
  let curSettings: Partial<Settings> = {};
  let autoplayState: boolean | null = null; // true / false / null = unknown (native switch not reached yet)

  function switchRow(label: string, on: boolean, activate: () => void, disabled = false) {
    const row = mk('div', 'it');
    row.tabIndex = 0;
    row.setAttribute('role', 'menuitemcheckbox');
    row.setAttribute('aria-checked', String(!!on));
    row.setAttribute('aria-label', label);
    if (disabled) row.setAttribute('aria-disabled', 'true');
    const sw = mk('span', 'sw' + (on ? ' on' : ''));
    sw.append(circleIcon(on ? CHECK_PATH : CROSS_PATH));
    row.append(mk('span', 'lbl', label), sw);
    rowKeys(row, activate);
    return row;
  }

  function renderSettingsMenu(list: HTMLElement) {
    list.classList.add('wide');
    list.append(menuTitle('Settings'));
    if (nativeGear()) {
      list.append(switchRow('Autoplay Next', autoplayState === true, async () => {
        const next = await nativeAutoplay(true);
        if (next !== null) autoplayState = next;
        rerenderKeepFocus();
      }, autoplayState === null));
    }
    for (const [key, label] of SETTING_ROWS) {
      list.append(switchRow(label, !!curSettings[key], () => {
        curSettings = { ...curSettings, [key]: !curSettings[key] }; // optimistic; the storage change re-renders too
        rerenderKeepFocus();
        if (globalThis.CRR_SETTINGS) CRR_SETTINGS.save({ [key]: curSettings[key] }).catch(() => {});
      }));
    }
    list.append(mk('div', 'sep'));
    const more = mk('div', 'it');
    more.tabIndex = 0;
    more.setAttribute('role', 'menuitem');
    more.append(mk('span', 'lbl', 'All extension settings'));
    rowKeys(more, () => { closeMenu(); browser.runtime.sendMessage({ type: 'open-options' }).catch(() => {}); });
    list.append(more);
  }

  function renderMenu() {
    if (!menu) return;
    menu.list.textContent = '';
    if (menu.kind === 'quality') renderQualityMenu(menu.list); else renderSettingsMenu(menu.list);
  }
  function rerenderKeepFocus() {
    if (!menu) return;
    const items = [...(menu?.list.querySelectorAll<HTMLElement>('.it') ?? [])];
    const active = menu.host.shadowRoot?.activeElement;
    const idx = items.findIndex((item) => item === active);
    const top = menu.list.scrollTop;
    renderMenu();
    menu.list.scrollTop = top;
    const again = menu.list.querySelectorAll<HTMLElement>('.it');
    if (idx >= 0 && again[idx]) again[idx].focus({ preventScroll: true });
  }

  // Position from measured boxes rather than window.innerWidth: while the discussion sidebar is open <html> is
  // narrowed and transformed (see crrSetPush), so it - not the viewport - is the box position:fixed is relative to.
  // The panel sits flush on top of the button tile, right edges aligned, like Crunchyroll's settings menu.
  function positionMenu() {
    if (!menu) return;
    const anchor = ctlOf(btnFor(menu.kind));
    if (!anchor) return;
    const h = menu.host;
    const btn = anchor.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = window.innerHeight;
    // open above the button unless there's clearly more room below; shrink (scroll) to the space available
    const roomAbove = btn.top - 8, roomBelow = vh - btn.bottom - 8;
    menu.list.style.maxHeight = '';
    h.style.left = '0px'; h.style.top = '0px';
    let origin = h.getBoundingClientRect(); // where (0,0) of the containing block really is
    const below = origin.height > roomAbove && roomBelow > roomAbove;
    const room = Math.max(120, below ? roomBelow : roomAbove);
    if (origin.height > room) { menu.list.style.maxHeight = room + 'px'; origin = h.getBoundingClientRect(); }
    const w = origin.width, ht = origin.height;
    const left = Math.min(Math.max(8, btn.right - w), vw - w - 8);
    const top = below ? btn.bottom : btn.top - ht;
    menu.list.classList.toggle('below', below);
    anchor.style.setProperty('border-radius', below ? '8px 8px 0 0' : '0 0 8px 8px', 'important');
    h.style.left = Math.round(left - origin.left) + 'px';
    h.style.top = Math.round(top - origin.top) + 'px';
  }

  // Crunchyroll's own settings menu (role=menu aria-label=Settings)
  const findNativeMenu = () => [...document.querySelectorAll<HTMLElement>('[role="menu"]')].find((x) => !x.closest('[data-crr-ui]') && x.isConnected &&
    (/settings/i.test(x.getAttribute('aria-label') || '') || x.querySelector('[role="menuitemcheckbox"]')));
  function closeNativeMenu() {
    const m = findNativeMenu();
    if (!m || !m.getClientRects().length) return;
    const opts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
    const target = m.querySelector('[tabindex]') || m;
    target.dispatchEvent(new KeyboardEvent('keydown', opts));
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  // (a no-op for currentColor icons: those follow the button's own text color / opacity)
  const setPathsFill = (paths: (SVGElement | null)[], fill: string) => { for (const p of paths || []) if (p && p.getAttribute('fill') !== 'currentColor') p.setAttribute('fill', fill); };

  // ---------- keep the control bar visible while one of our menus is open ----------
  // Our menus live outside the player, so moving the mouse over them isn't "activity" for the player and its idle timer
  // would fade the controls out from under the menu. While a menu is open we (1) send the player a pointer/mouse move
  // over its own control bar every 250 ms, and (2) pin any control-bar ancestor that starts fading (opacity /
  // visibility), restoring exactly what was there when the menu closes.
  let awakeTimer = 0;
  const pinned = new Map<HTMLElement, [string, string, string][]>(); // element -> [[prop, value, priority], ...]
  function pokePlayer() {
    const stack = document.querySelector<HTMLElement>(STACK);
    if (!stack) return;
    const r = stack.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerType: 'mouse', isPrimary: true };
    try { stack.dispatchEvent(new PointerEvent('pointermove', init)); } catch (e) { /* ignore */ }
    stack.dispatchEvent(new MouseEvent('mousemove', init));
  }
  function pinControls() {
    const stack = document.querySelector<HTMLElement>(STACK);
    if (!stack) return;
    for (let el: HTMLElement | null = stack; el && el !== document.body && !el.querySelector('video'); el = el.parentElement) {
      const cs = getComputedStyle(el);
      const fading = parseFloat(cs.opacity) < 1 || cs.visibility === 'hidden';
      if (!fading || pinned.has(el)) continue;
      pinned.set(el, ['opacity', 'visibility'].map((k) => [k, el.style.getPropertyValue(k), el.style.getPropertyPriority(k)]));
      el.style.setProperty('opacity', '1', 'important');
      el.style.setProperty('visibility', 'visible', 'important');
    }
  }
  function keepControlsAwake(on: boolean) {
    clearInterval(awakeTimer);
    awakeTimer = 0;
    if (on) {
      pokePlayer();
      pinControls();
      awakeTimer = setInterval(() => { if (!menu) { keepControlsAwake(false); return; } pokePlayer(); pinControls(); }, 250);
      return;
    }
    for (const [el, saved] of pinned) for (const [k, v, pri] of saved) { if (v) el.style.setProperty(k, v, pri); else el.style.removeProperty(k); }
    pinned.clear();
    pokePlayer(); // restart the player's own idle timer from now, so the bar fades normally after the menu closes
  }

  function openMenu(kind: MenuKind) {
    if (menu && menu.kind === kind) return;
    closeMenu();
    const btn = btnFor(kind);
    if (!btn) return;
    closeNativeMenus();
    const host = document.createElement('div');
    host.setAttribute('data-crr-ui', kind + '-menu');
    host.style.cssText = 'position:fixed;z-index:2147483647;';
    const anchor = ctlOf(btn);
    if (!anchor) return;
    host.style.setProperty('--f', getComputedStyle(anchor).fontFamily || 'Lato, "Helvetica Neue", Helvetica, Arial, sans-serif'); // the player's font
    const sr = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = MENU_CSS;
    const list = mk('div', 'm');
    list.setAttribute('role', 'menu');
    list.setAttribute('aria-label', kind === 'quality' ? 'Quality' : 'Settings');
    sr.append(style, list);
    for (const ev of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'dblclick', 'keydown', 'wheel']) {
      host.addEventListener(ev, (e) => { e.stopPropagation(); if (ev === 'keydown' && (e as KeyboardEvent).key === 'Escape') { closeMenu(); anchor.focus(); } });
    }
    const fs = document.fullscreenElement;
    (fs && fs.contains(btn) ? fs : (document.body || de())).append(host);
    // remember the button's own inline values so closing restores them exactly (not just removes ours)
    const saved = ['background-color', 'border-radius', 'opacity'].map((k) => [k, anchor.style.getPropertyValue(k), anchor.style.getPropertyPriority(k)]);
    menu = { host, list, kind, saved };
    host.addEventListener('mousemove', () => pokePlayer(), { passive: true });
    anchor.style.setProperty('background-color', MENU_BG, 'important');
    anchor.style.setProperty('opacity', '1', 'important');
    anchor.setAttribute('aria-expanded', 'true');
    setPathsFill(kind === 'quality' ? [qualityPath] : settingsPaths, HOVER_FILL);
    renderMenu();
    positionMenu();
    keepControlsAwake(true);
    const first = list.querySelector<HTMLElement>('.it[role="menuitemradio"][aria-checked="true"]') || list.querySelector<HTMLElement>('.it');
    if (first) first.focus({ preventScroll: true });
    if (kind === 'settings' && nativeGear()) { // read the current Autoplay Next state from the (hidden) native menu
      nativeAutoplay(false).then((st) => {
        if (st !== null && menu && menu.kind === 'settings') { autoplayState = st; rerenderKeepFocus(); }
      });
    }
  }

  function closeMenu() {
    if (!menu) return;
    const { kind, saved } = menu;
    menu.host.remove();
    menu = null;
    keepControlsAwake(false);
    const anchor = ctlOf(btnFor(kind));
    if (anchor) {
      for (const [k, v, pri] of saved) { if (v) anchor.style.setProperty(k, v, pri); else anchor.style.removeProperty(k); }
      anchor.setAttribute('aria-expanded', 'false');
    }
    if (kind === 'quality') paintQuality(); else if (!settingsHover) setPathsFill(settingsPaths, settingsBase);
  }
  function toggleMenu(kind: MenuKind) {
    const next = CRR_STATE_MACHINES.menuTransition(menu ? menu.kind : null, { type: 'toggle', kind });
    if (next === null) closeMenu(); else openMenu(next);
  }

  document.addEventListener('pointerdown', (e) => {
    if (!menu) return;
    const path = e.composedPath();
    const btn = btnFor(menu.kind);
    if (!path.includes(menu.host) && !(btn && path.includes(btn))) closeMenu();
  }, true);
  document.addEventListener('fullscreenchange', closeMenu);
  // the page re-lays out (window resize, or the sidebar pushing/unpushing the page): follow the button
  window.addEventListener('resize', () => {
    if (menu) requestAnimationFrame(() => { const b = menu && btnFor(menu.kind); if (b && b.isConnected) positionMenu(); else closeMenu(); });
  });
  document.addEventListener('crr-quality-info', () => paintQuality());
  if (globalThis.CRR_SETTINGS) CRR_SETTINGS.watch((s) => { curSettings = s; if (menu && menu.kind === 'settings') rerenderKeepFocus(); });

  // ---------- Crunchyroll's native settings menu (hidden; Autoplay Next is proxied) ----------
  // Their gear opens a menu with "Autoplay Next" and the quality options (which we replace). The gear is hidden and our
  // Settings button takes its place; to read or flip Autoplay Next we open their menu invisibly, use its switch, and
  // close it again.
  let gearEl: HTMLElement | null = null; // the stack child that holds their gear
  function nativeGear() {
    if (gearEl && gearEl.isConnected) return gearEl;
    gearEl = null;
    const stack = document.querySelector<HTMLElement>(STACK);
    if (!stack) return null;
    for (const c of stack.children) {
      if (!(c instanceof HTMLElement)) continue;
      if (isMine(c)) continue;
      const b = ctlOf(c);
      const label = [b && b.getAttribute('aria-label'), b && b.getAttribute('title'), c.getAttribute('data-testid'), b && b.getAttribute('data-testid')].join(' ');
      if (/setting/i.test(label)) { gearEl = c; break; }
    }
    return gearEl;
  }

  // Hide the native menu's popover root (the topmost ancestor that isn't part of the player layout).
  // Climb from the menu only while the parent is "popover only": it must not hold the gear button, any control row
  // or the video. (Crunchyroll mounts this popover inside the gear's own wrapper, right in the controls row, so a
  // naive climb would hide the whole control bar.)
  function hideNativePopover(m: HTMLElement, gearButton: HTMLElement) {
    const holdsPlayerUi = (el: HTMLElement) => el === document.body || el === de() || el.matches(STACK) || el.contains(gearButton) ||
      !!el.querySelector(STACK + ', video, button:not([role="switch"])');
    let root = m;
    while (root.parentElement && !holdsPlayerUi(root.parentElement)) root = root.parentElement;
    const saved = ['visibility', 'pointer-events'].map((k) => [k, root.style.getPropertyValue(k), root.style.getPropertyPriority(k)]);
    root.style.setProperty('visibility', 'hidden', 'important');
    root.style.setProperty('pointer-events', 'none', 'important');
    return () => { for (const [k, v, pri] of saved) { if (v) root.style.setProperty(k, v, pri); else root.style.removeProperty(k); } };
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let autoplayProbe: { phase: 'idle' } | { phase: 'probing'; promise: Promise<boolean | null> } = { phase: 'idle' };
  function nativeAutoplay(flip: boolean): Promise<boolean | null> { // -> Promise<boolean|null>; null = couldn't reach the native switch
    if (autoplayProbe.phase === 'probing') return autoplayProbe.promise.then(() => nativeAutoplay(flip));
    const gb = ctlOf(nativeGear());
    if (!gb) return Promise.resolve(null);
    const keepFocus = menu?.host.shadowRoot?.activeElement;
    const promise = (async () => {
      const nm = findNativeMenu();
      const wasOpen = !!(nm && nm.getClientRects().length);
      let unhide: (() => void) | null = null;
      const hideNow = () => { const m = findNativeMenu(); if (m && !unhide) unhide = hideNativePopover(m, gb); };
      const mo = new MutationObserver(hideNow); // hide it in the same frame it mounts (no flash)
      mo.observe(document.body || de(), { childList: true, subtree: true });
      try {
        if (!wasOpen) gb.click();
        hideNow();
        let sw: HTMLElement | null = null;
        for (let i = 0; i < 30 && !sw; i++) { // up to ~1s
          const m = findNativeMenu();
          sw = m ? [...m.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"], [role="switch"]')].find((x) => /autoplay/i.test(x.getAttribute('aria-label') || x.textContent || '')) ?? null : null;
          if (!sw) await sleep(33);
        }
        if (!sw) return null;
        const control = sw;
        const read = () => control.getAttribute('aria-checked') === 'true';
        if (flip) {
          const before = read();
          sw.click();
          for (let i = 0; i < 15 && read() === before; i++) await sleep(33);
        }
        return read();
      } finally {
        if (!wasOpen && findNativeMenu()) { gb.click(); await sleep(50); }
        if (!wasOpen) closeNativeMenu();
        mo.disconnect();
        if (unhide) { // un-hide once their menu is really gone (or no longer rendered), never while it's still showing
          for (let i = 0; i < 20; i++) { const m = findNativeMenu(); if (!m || !m.getClientRects().length) break; await sleep(50); }
          const m = findNativeMenu();
          if (!m || !m.getClientRects().length) unhide();
        }
        if (keepFocus instanceof HTMLElement && keepFocus.isConnected) keepFocus.focus({ preventScroll: true });
      }
    })().catch((): null => null).finally(() => { autoplayProbe = { phase: 'idle' }; });
    autoplayProbe = { phase: 'probing', promise };
    return promise;
  }

  // Our buttons: Comments FIRST in the bottom-right controls stack, Quality right after it, and our Settings where
  // their gear was (top frame only: quality.js only runs there).
  const footerReady = () => !!(footerBtn && footerBtn.isConnected && footerBtn.parentElement &&
    footerBtn.parentElement.firstElementChild === footerBtn &&
    (!TOP || (qualityBtn && qualityBtn.isConnected && footerBtn.nextElementSibling === qualityBtn &&
      settingsBtn && settingsBtn.isConnected && settingsBtn.parentElement === footerBtn.parentElement &&
      (nativeGear()?.hasAttribute('data-crr-hidden') !== false))));

  function ensureFooterButton() {
    if (footerReady()) return true;
    const stack = document.querySelector<HTMLElement>(STACK);
    if (!stack) return false;
    const gear = TOP ? nativeGear() : null;
    const tpl = [...stack.children].find((c): c is HTMLElement => c instanceof HTMLElement && !isMine(c) && c !== gear) || gear;
    if (!(footerBtn && footerBtn.isConnected && footerBtn.parentElement === stack)) {
      if (!tpl) return false;
      footerBtn = makeFooterButton(tpl);
    }
    if (stack.querySelector<HTMLElement>(':scope > *') !== footerBtn) stack.insertBefore(footerBtn, stack.querySelector<HTMLElement>(':scope > *')); // React re-ordered children
    if (TOP) {
      if (!(qualityBtn && qualityBtn.isConnected && qualityBtn.parentElement === stack)) {
        if (!tpl) return false;
        if (menu && menu.kind === 'quality') closeMenu();
        qualityBtn = makeQualityButton(tpl);
      }
      if (footerBtn.nextElementSibling !== qualityBtn) footerBtn.after(qualityBtn);
      if (!(settingsBtn && settingsBtn.isConnected && settingsBtn.parentElement === stack)) {
        if (menu && menu.kind === 'settings') closeMenu();
        const settingsTemplate = gear || tpl;
        if (!settingsTemplate) return false;
        settingsBtn = makeSettingsButton(settingsTemplate, !!gear);
        settingsBtn.style.removeProperty('display');
        settingsBtn.removeAttribute('data-crr-hidden');
      }
      if (gear) {
        if (gear.previousElementSibling !== settingsBtn) gear.before(settingsBtn);
        if (!gear.hasAttribute('data-crr-hidden')) { gear.setAttribute('data-crr-hidden', ''); gear.style.setProperty('display', 'none', 'important'); }
      } else if (stack.lastElementChild !== settingsBtn) stack.append(settingsBtn);
      paintQuality();
    }
    paint();
    return true;
  }

  // ---------- hide Crunchyroll's own quality setting ----------
  // Our HD menu replaces it (theirs is adaptive-only and would fight the forced quality). The entry is found by its
  // label inside a menu/settings container and hidden with display:none; nothing else in the menu is touched.
  let hidePending = false;
  const MENU_SCOPE = '[role="menu"], [role="dialog"], [role="listbox"], [data-testid*="setting" i], [class*="setting" i], [class*="menu" i]';
  const MENU_ROW = '[role="menuitem"], [role="menuitemradio"], [role="option"], li, button, [role="button"], a';
  // textContent glues sibling labels together ("Quality" + "Auto" -> "QualityAuto"); join text nodes with spaces
  function spacedText(el: Element) {
    const parts: string[] = [];
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n && parts.length < 12; n = w.nextNode()) parts.push(n.nodeValue || '');
    return parts.join(' ');
  }
  // Their quality options are a whole sub-menu: <div role="menu" aria-label="Quality"> with a "Quality" separator and
  // menuitemradio rows (Highest Available / Moderate / Data Saver). A stylesheet hides it, including after re-renders.
  const NATIVE_QUALITY_LABELS = ['Quality', 'Video Quality', 'Calidad', 'Qualidade', 'Qualité', 'Qualität', 'Qualità', 'Качество', 'الجودة', '画質'];
  let nativeStyle: HTMLStyleElement | null = null;
  function hideNativeQuality() {
    if (!TOP) return;
    if (!nativeStyle || !nativeStyle.isConnected) {
      nativeStyle = document.createElement('style');
      nativeStyle.id = 'crr-hide-native-quality';
      nativeStyle.textContent = NATIVE_QUALITY_LABELS.map((l) => `[role="menu"][aria-label="${l}" i]:not([data-crr-ui] *)`).join(',\n') + ' { display: none !important; }';
      (document.head || de()).append(nativeStyle);
    }
    if (!onWatch()) return;
    for (const el of document.querySelectorAll<HTMLElement>('[data-testid*="quality" i], ' + MENU_ROW)) {
      if (el.hasAttribute('data-crr-hidden') || el.closest('[data-crr-ui], [data-crr], [' + QMINE + '], [' + MINE + ']')) continue;
      const label = (el.getAttribute('aria-label') || spacedText(el)).replace(/\s+/g, ' ').trim();
      const byTestId = /quality/i.test(el.getAttribute('data-testid') || '');
      if (!byTestId && !(label.length < 48 && /^(video\s+)?quality\b/i.test(label))) continue;
      if (!el.closest(MENU_SCOPE)) continue;
      const row = el.closest<HTMLElement>(MENU_ROW) || el;
      if (row.querySelector('video') || row.matches(MENU_SCOPE + ', body, main')) continue; // never a whole menu/page
      row.setAttribute('data-crr-hidden', '');
      row.style.setProperty('display', 'none', 'important');
    }
  }

  // ---------- close ALL of Crunchyroll's open player menus (audio, speed, settings) ----------
  // Their trigger buttons in the control bar carry aria-expanded="true" while their menu is open; toggling the button
  // closes it the same way the user would. Escape on the menu is the fallback.
  function closeNativeMenus() {
    const stack = document.querySelector<HTMLElement>(STACK);
    if (stack) {
      for (const b of stack.querySelectorAll<HTMLElement>('[aria-expanded="true"]')) {
        if (b.closest('[' + MINE + '], [' + QMINE + '], [' + SMINE + ']')) continue;
        try { b.click(); } catch (e) { /* ignore */ }
      }
    }
    closeNativeMenu();
    const speed = findSpeedMenu();
    if (speed && speed.menu.getClientRects().length) escapeOn(speed.menu);
  }
  function escapeOn(el: Element) {
    const opts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
    const t = el.querySelector('[tabindex]') || el;
    t.dispatchEvent(new KeyboardEvent('keydown', opts));
    t.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  // ---------- extra playback speeds in Crunchyroll's speed menu ----------
  // Their "1x" menu offers a few speeds; we add the rest (0.25x-3x) as copies of their own rows, keep the check mark,
  // the selected-row highlight and the "1x" button label in sync with the real playback rate, and follow speed changes
  // made through their own rows (ratechange).
  // the speeds the menu offers; any of Crunchyroll's own rows not listed here (e.g. 0.75x) is hidden
  const EXTRA_SPEEDS = [0.5, 1, 1.25, 1.5, 1.75, 2, 2.5];
  const SPEED_ITEM = '[role="menuitemradio"], [role="menuitem"], [role="option"]';
  const fmtSpeed = (r: number) => String(+r.toFixed(2)) + 'x';
  function speedOf(el: Element) {
    const t = ((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '')).trim();
    const m = /(\d+(?:[.,]\d+)?)\s*[x×]/i.exec(t) || (/^\s*(\d(?:[.,]\d+)?)\s*$/.exec(el.textContent || ''));
    if (m) return parseFloat(m[1].replace(',', '.'));
    if (/^\s*normal\b/i.test(t)) return 1;
    return null;
  }
  // A menu (not ours) whose rows are speeds, or that is labelled as a speed menu.
  function findSpeedMenu() {
    for (const menuEl of document.querySelectorAll('[role="menu"], [role="listbox"]')) {
      if (menuEl.closest('[data-crr-ui]')) continue;
      const rows = [...menuEl.querySelectorAll<HTMLElement>(SPEED_ITEM)].filter((r) => !r.hasAttribute('data-crr-speed'));
      const native = rows.map((r): [HTMLElement, number | null] => [r, speedOf(r)]).filter(([, v]) => v != null && v > 0 && v <= 4);
      if (native.length >= 2 || (native.length && /speed/i.test(menuEl.getAttribute('aria-label') || ''))) return { menu: menuEl, native };
    }
    return null;
  }
  const speedButton = () => {
    const stack = document.querySelector<HTMLElement>(STACK);
    return stack && (stack.querySelector<HTMLElement>('[data-testid="playback-speed-button"]') ||
      [...stack.querySelectorAll('button')].find((b) => /speed/i.test(b.getAttribute('aria-label') || '')));
  };

  let selClasses: string[] | null = null; // classes their selected row has and the others don't (e.g. the light row background)
  function syncSpeedUi() {
    if (!TOP || !onWatch()) return;
    // the "1x" button shows the real rate (their label only knows their own speeds)
    const sb = speedButton();
    if (sb) {
      const want = fmtSpeed(rate);
      const tn = [...sb.childNodes].find((n) => n.nodeType === 3 && /\d/.test(n.nodeValue || ''));
      if (tn && (tn.nodeValue || '').trim() !== want) tn.nodeValue = want;
    }
    const found = findSpeedMenu();
    if (!found) return;
    const { menu: sm, native } = found;
    if (!selClasses) {
      const on = native.find(([r]) => r.getAttribute('aria-checked') === 'true');
      const off = native.find(([r]) => r.getAttribute('aria-checked') !== 'true');
      if (on && off) {
        const offSet = new Set(off[0].classList);
        selClasses = [...on[0].classList].filter((c) => !offSet.has(c));
      }
    }
    const tplRow = (native.find(([r]) => r.getAttribute('aria-checked') !== 'true') || native[0])[0];
    // add the missing speeds, in order
    const have = new Set(native.map(([, v]) => v));
    for (const v of EXTRA_SPEEDS) {
      if (have.has(v) || sm.querySelector(`[data-crr-speed="${v}"]`)) continue;
      const row = tplRow.cloneNode(true) as HTMLElement;
      row.setAttribute('data-crr-speed', String(v));
      row.removeAttribute('id');
      for (const el of row.querySelectorAll('[id]')) el.removeAttribute('id');
      row.setAttribute('aria-label', fmtSpeed(v));
      row.setAttribute('aria-checked', 'false');
      row.tabIndex = 0;
      // replace the label text (first text node that looks like a speed) and drop any check icon
      const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let replaced = false;
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (!replaced && /\d|normal/i.test(n.nodeValue || '')) { n.nodeValue = fmtSpeed(v); replaced = true; } else if (replaced) n.nodeValue = '';
      }
      if (!replaced) row.textContent = fmtSpeed(v);
      for (const svg of row.querySelectorAll('svg')) svg.remove();
      const pick = (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        setRate(v, true);
        syncSpeedUi();
        const b = speedButton();
        if (b && b.getAttribute('aria-expanded') === 'true') b.click(); else escapeOn(sm);
      };
      row.addEventListener('click', pick);
      row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') pick(e); });
      for (const ev of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) row.addEventListener(ev, (e) => e.stopPropagation());
      const after = [...sm.querySelectorAll<HTMLElement>(SPEED_ITEM)].map((r): [HTMLElement, number | null] => [r, r.hasAttribute('data-crr-speed') ? Number(r.getAttribute('data-crr-speed')) : speedOf(r)])
        .filter(([, x]) => x != null).find(([, x]) => x !== null && x > v);
      if (after) after[0].before(row); else {
        const last = [...sm.querySelectorAll<HTMLElement>(SPEED_ITEM)].pop();
        last?.after(row);
      }
    }
    // one check mark + highlight, on the row matching the real rate
    for (const r of sm.querySelectorAll<HTMLElement>(SPEED_ITEM)) {
      const v = r.hasAttribute('data-crr-speed') ? Number(r.getAttribute('data-crr-speed')) : speedOf(r);
      if (v == null) continue;
      const offered = EXTRA_SPEEDS.some((x) => Math.abs(x - v) < 0.001);
      if (!offered) { if (r.style.display !== 'none') r.style.setProperty('display', 'none', 'important'); continue; }
      const on = Math.abs(v - rate) < 0.001;
      if (r.getAttribute('aria-checked') !== String(on)) r.setAttribute('aria-checked', String(on));
      if (selClasses) for (const c of selClasses) if (r.classList.contains(c) !== on) r.classList.toggle(c, on);
      const theirs = [...r.querySelectorAll('svg')].filter((s) => !s.hasAttribute('data-crr-ck'));
      for (const s of theirs) { const disp = on ? '' : 'none'; if (s.style.display !== disp) s.style.display = disp; }
      let ours = r.querySelector<SVGSVGElement>('svg[data-crr-ck]');
      const needOurs = on && !theirs.length;
      if (needOurs && !ours) {
        ours = circleIcon(CHECK_PATH);
        ours.setAttribute('data-crr-ck', '');
        ours.style.cssText = 'display:block;width:24px;height:24px;color:#fff';
        const slot = r.lastElementChild && r.lastElementChild.tagName === 'DIV' && !r.lastElementChild.textContent.trim() ? r.lastElementChild : null;
        if (slot) slot.append(ours); else { ours.style.marginInlineStart = 'auto'; r.append(ours); }
      } else if (!needOurs && ours) ours.remove();
    }
  }

  function startFooterButton() {
    if (controlsReady()) return;
    if (!onWatch()) return; // only on watch pages
    controlsPhase = 'ready';

    let pending = false;
    const check = () => {
      pending = false;
      // Crunchyroll is a single-page app: do nothing once we've navigated away from a watch page
      if (!onWatch()) { closeMenu(); return; }
      ensureFooterButton();
      if (menu && !btnFor(menu.kind)?.isConnected) closeMenu();
      hideNativeQuality();
      syncSpeedUi();
    };
    new MutationObserver(() => {
      if (TOP && !hidePending) { hidePending = true; requestAnimationFrame(() => { hidePending = false; hideNativeQuality(); syncSpeedUi(); }); }
      if (pending || footerReady()) return;
      pending = true;
      requestAnimationFrame(check);
    }).observe(document, { childList: true, subtree: true });
    setInterval(check, 1500); // covers controls that mount without further DOM mutations
    check();
  }

  // ---------- double-click fullscreen ----------
  // The first click of a double-click is held back briefly so the player doesn't flash pause/play; a lone click
  // is replayed to the player after the delay. Controls, our own UI and the sidebar are never touched.
  const DBL_MS = 250;
  const CONTROLISH = 'button, a[href], input, select, textarea, [role="button"], [role="slider"], [role="menu"], [role="menuitem"], ' +
    '[role="menuitemradio"], [role="listbox"], [role="option"], [role="dialog"], [role="tab"], [contenteditable=""], [contenteditable="true"], ' +
    '[data-testid*="control" i], ' + STACK;
  const ourUi = (path: EventTarget[]) => path.some((n) => n instanceof Element && (n.hasAttribute('data-crr') || n.hasAttribute('data-crr-ui') || isMine(n)));

  // Returns the video if this mouse event landed on the bare video surface.
  function videoSurface(e: MouseEvent) {
    if (!dblClickFs || !controlsReady() || !onWatch()) return null;
    const v = mainVideo();
    if (!v) return null;
    const vr = v.getBoundingClientRect();
    if (vr.width < 50 || e.clientX < vr.left || e.clientX > vr.right || e.clientY < vr.top || e.clientY > vr.bottom) return null;
    const path = e.composedPath();
    if (ourUi(path)) return null;
    const big = vr.width * vr.height * 0.6; // a full-size overlay is the click surface, not a control
    for (const n of path) {
      if (!(n instanceof Element) || n === v || !n.matches(CONTROLISH)) continue;
      const r = n.getBoundingClientRect();
      if (r.width * r.height < big) return null;
    }
    return v;
  }

  let click: { phase: 'idle' } | { phase: 'waiting'; timer: number }
    | { phase: 'replayed' | 'undo-pending'; at: number; target: EventTarget; init: MouseEventInit } = { phase: 'idle' };
  let dispatchingReplay = false;
  function cancelClick() {
    if (click.phase === 'waiting') clearTimeout(click.timer);
    click = { phase: 'idle' };
  }
  const replay = (target: EventTarget, init: MouseEventInit) => {
    if (!(target instanceof Node) || !target.isConnected) return;
    dispatchingReplay = true;
    try { target.dispatchEvent(new MouseEvent('click', init)); } finally { dispatchingReplay = false; }
  };
  window.addEventListener('click', (e) => {
    if (dispatchingReplay || !e.isTrusted || e.button !== 0 || e.ctrlKey || e.shiftKey || e.metaKey || e.altKey) return;
    if (e.pointerType === 'touch' || e.pointerType === 'pen') return;
    if (!videoSurface(e)) return;
    if (click.phase === 'waiting' || e.detail >= 2) { // second click of a double-click: swallow it
      e.stopImmediatePropagation();
      e.preventDefault();
      if (click.phase === 'waiting') cancelClick();
      // A slow double-click needs to undo the first click if it was already replayed.
      else if (click.phase === 'replayed' && Date.now() - click.at < 1000) click = { ...click, phase: 'undo-pending' };
      return;
    }
    if (e.detail !== 1) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    const target = e.composedPath()[0];
    const init = {
      bubbles: true, cancelable: true, composed: true, view: window, detail: 1, button: 0, buttons: 0,
      clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY,
    };
    click = {
      phase: 'waiting',
      timer: setTimeout(() => {
        click = { phase: 'replayed', target, init, at: Date.now() };
        replay(target, init);
      }, DBL_MS),
    };
  }, true);

  function findFullscreenButton() {
    for (const el of document.querySelectorAll<HTMLElement>('button, [role="button"]')) {
      if (isMine(el) || el.closest('[' + MINE + '],[' + QMINE + ']')) continue;
      const label = [el.getAttribute('aria-label'), el.getAttribute('data-testid'), el.getAttribute('title')].join(' ');
      if (/full\s*-?screen/i.test(label)) return el;
    }
    return null;
  }

  function toggleFullscreen(v: HTMLVideoElement) {
    const btn = findFullscreenButton();
    if (btn) { btn.click(); return; }
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
    // the player container: the closest ancestor of the video that also holds the controls
    const stack = document.querySelector<HTMLElement>(STACK);
    let box = v.parentElement || v;
    if (stack) for (let n = v.parentElement; n && n !== document.body; n = n.parentElement) if (n.contains(stack)) { box = n; break; }
    try { const p = box.requestFullscreen(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* ignore */ }
  }

  window.addEventListener('dblclick', (e) => {
    if (!e.isTrusted || e.button !== 0 || (e as PointerEvent).pointerType === 'touch') return;
    const v = videoSurface(e);
    if (!v) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    const previous = click;
    cancelClick();
    if (previous.phase === 'undo-pending' && Date.now() - previous.at < 1500) replay(previous.target, previous.init);
    toggleFullscreen(v);
  }, true);

  // ---------- popup contract ----------
  function isPlayerSnapshot(value: unknown): value is PlayerSnapshot {
    if (!value || typeof value !== 'object') return false;
    const state = value as Partial<PlayerSnapshot>;
    return Array.isArray(state.available) && state.available.every((height: unknown) => typeof height === 'number')
      && (state.active === null || typeof state.active === 'number')
      && typeof state.quality === 'string' && typeof state.rate === 'number';
  }

  function localState(): PlayerSnapshot | null {
    const v = onWatch() ? mainVideo() : null;
    if (!v || !controlsReady()) return null;
    return { available: qualityInfo().available, active: v.videoHeight || null, quality: quality || 'auto', rate };
  }
  if (TOP) {
    let relay: { phase: 'unavailable' | 'expired' }
      | { phase: 'available'; state: ReturnType<typeof localState>; expiresAt: number } = { phase: 'unavailable' };
    window.addEventListener('message', (e: MessageEvent<unknown>) => {
      const d: unknown = e.data;
      if (!d || typeof d !== 'object' || !('type' in d) || d.type !== 'crr-player-state' || e.source === window) return;
      if (!/^https:\/\/([a-z0-9-]+\.)*crunchyroll\.com$/i.test(e.origin)) return;
      relay = 'state' in d && isPlayerSnapshot(d.state)
        ? { phase: 'available', state: d.state, expiresAt: Date.now() + 5000 }
        : { phase: 'unavailable' };
    });
    if (typeof globalThis.crrOnMessage === 'function') {
      crrOnMessage((msg) => {
        if (!msg || msg.type !== 'player-state') return undefined;
        const s = localState();
        if (s) return s;
        if (relay.phase === 'available' && Date.now() >= relay.expiresAt) relay = { phase: 'expired' };
        if (relay.phase === 'available' && onWatchTop()) return relay.state;
        return null;
      });
    }
  } else {
    // a player inside an iframe: report to the top frame, which answers the popup
    setInterval(() => {
      const s = localState();
      if (s) { try { window.top?.postMessage({ type: 'crr-player-state', state: s }, 'https://www.crunchyroll.com'); } catch (e) { /* ignore */ } }
    }, 2000);
  }
  function onWatchTop() { return /\/watch\//.test(location.pathname); }

  // ---------- video discovery ----------
  function scan() {
    document.querySelectorAll('video').forEach(attach);
  }

  scan();
  new MutationObserver(scan).observe(document, { childList: true, subtree: true });
})();
