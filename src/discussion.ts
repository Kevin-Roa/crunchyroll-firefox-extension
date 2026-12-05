// Shared discussion UI (r/anime threads + MyAnimeList / AniList cards). Used inline below the
// Crunchyroll episode info (top frame) and as a sidebar inside the player iframe.
const createDiscussion = (() => {
  'use strict';
  // ---------- tiny helpers ----------
  const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
  const fill = (el: Element, ...kids: (DomChild | DomChild[])[]) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false && k !== '').map((k) => k instanceof Node ? k : String(k)));
  const clean = (t: string) => (t || '').replace(/\s+/g, ' ').trim();
  const PAGE = 20; // top-level comments rendered per step

  const send = crrRequest;

  function saveMapping(key: Tracker, info: EpisodeContext, id: number, title: string, offset: number) {
    return send(key === 'mal'
      ? { type: 'mal-set-mapping', info, malId: id, title, offset }
      : { type: 'al-set-mapping', info, alId: id, title, offset });
  }

  function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: DomProps, ...kids: (DomChild | DomChild[])[]) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (typeof value === 'function') el.addEventListener(key.slice(2), value as EventListener);
      else if (key === 'class') el.className = String(value);
      else if (key === 'text') el.textContent = String(value);
      else el.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of kids.flat()) if (child != null && child !== false) el.append(child instanceof Node ? child : String(child));
    return el;
  }

  const ICONS = {
    refresh: 'M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z',
    chevron: 'M16.59 8.59 12 13.17 7.41 8.59 6 10l6 6 6-6z',
    prev: 'M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z',
    next: 'M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z',
    star: 'M12 17.27 18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z',
    more: 'M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z',
    close: 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    chat: 'M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm0 14H5.17L4 17.17V4h16v12z',
    edit: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
  };
  function icon(name: keyof typeof ICONS, size = 18) {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', String(size)); s.setAttribute('height', String(size));
    s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', ICONS[name]); p.setAttribute('fill', 'currentColor');
    s.append(p);
    return s;
  }
  const iconBtn = (name: keyof typeof ICONS, label: string, onclick: () => void, extra?: string) =>
    h('button', { class: 'icon-btn' + (extra ? ' ' + extra : ''), type: 'button', title: label, 'aria-label': label, onclick }, icon(name));

  function ago(sec: number) {
    const d = Math.max(0, Date.now() / 1000 - sec);
    for (const [n, u] of [[31536000, 'y'], [2592000, 'mo'], [86400, 'd'], [3600, 'h'], [60, 'm']] as const) {
      if (d >= n) return Math.floor(d / n) + u + ' ago';
    }
    return 'just now';
  }
  const timeEl = (sec: number) => h('span', { title: new Date(sec * 1000).toLocaleString() }, ago(sec));
  const fmt = (n: number) => (Math.abs(n) >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n));

  async function saveSetting(patch: Partial<Settings>) {
    try { await CRR_SETTINGS.save(patch); } catch (e) { /* non-critical */ }
  }

  // ---------- trackers ----------
  // Per-tracker differences for the shared card; message types are `${msg}-lookup`, `${msg}-update`, ...
  const AL_STATUS: Record<string, string> = { CURRENT: 'watching', PLANNING: 'plan to watch', COMPLETED: 'completed', DROPPED: 'dropped', PAUSED: 'paused', REPEATING: 'rewatching' };
  const TRACKERS = {
    mal: {
      tag: 'MAL', name: 'MyAnimeList', cls: 'mal', msg: 'mal', idKey: 'malId',
      link: /https?:\/\/(?:www\.)?myanimelist\.net\/anime\/\d+/i,
      url: (m: TrackerMapping) => 'https://myanimelist.net/anime/' + encodeURIComponent(String(m.malId)),
      hint: 'Title, or paste a myanimelist.net/anime/… link',
      view: (st: TrackerStatus | null) => st && { watched: st.num_episodes_watched || 0, label: String(st.status || '').replace(/_/g, ' '), completed: st.status === 'completed' && !st.is_rewatching, score: st.score || 0 },
    },
    anilist: {
      tag: 'AniList', name: 'AniList', cls: 'al', msg: 'al', idKey: 'alId',
      link: /https?:\/\/(?:www\.)?anilist\.co\/anime\/\d+/i,
      url: (m: TrackerMapping) => 'https://anilist.co/anime/' + encodeURIComponent(String(m.alId)),
      hint: 'Title, or paste an anilist.co/anime/… link',
      view: (st: TrackerStatus | null) => st && { watched: st.progress || 0, label: AL_STATUS[st.status] || String(st.status || '').toLowerCase(), completed: st.status === 'COMPLETED', score: st.score || 0 },
    },
  } as const;
  const TKEYS: Tracker[] = ['mal', 'anilist'];

  // ---------- HTML sanitizer for Reddit bodies ----------
  const ALLOWED = new Set(['P', 'BR', 'STRONG', 'EM', 'B', 'I', 'DEL', 'S', 'SUP', 'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI',
    'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN', 'DIV']);
  const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'INPUT', 'BUTTON', 'IMG', 'SVG', 'LINK', 'META']);

  function cleanNode(n: Node): Node | null {
    if (n.nodeType === 3) return document.createTextNode(n.textContent || '');
    if (!(n instanceof Element)) return null;
    if (DROP.has(n.tagName.toUpperCase())) return null;
    const kids = (el: HTMLElement | DocumentFragment) => { for (const c of n.childNodes) { const x = cleanNode(c); if (x) el.append(x); } return el; };
    if (!ALLOWED.has(n.tagName)) return kids(document.createDocumentFragment());
    const el = document.createElement(n.tagName.toLowerCase());
    if (n.tagName === 'A') {
      let href = n.getAttribute('href') || '';
      if (href.startsWith('/')) href = 'https://www.reddit.com' + href;
      if (/^https?:\/\//i.test(href)) {
        el.setAttribute('href', href); el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer nofollow');
      }
    } else if (n.tagName === 'SPAN' && n.classList.contains('md-spoiler-text')) {
      el.className = 'spoiler'; el.setAttribute('role', 'button'); el.setAttribute('tabindex', '0'); el.title = 'Spoiler — click to reveal';
    }
    return kids(el);
  }

  function sanitize(html: string) {
    const doc = new DOMParser().parseFromString(html || '', 'text/html');
    const frag = document.createDocumentFragment();
    for (const n of doc.body.childNodes) { const c = cleanNode(n); if (c) frag.append(c); }
    return frag;
  }


  type PanelElements = Record<'body' | 'ctx' | 'edit' | 'setup' | 'mal' | 'eps' | 'epsNote' | 'post' | 'tools' | 'comments' | 'menu' | 'top' | 'title', HTMLElement> & {
    series: HTMLInputElement;
    ep: HTMLInputElement;
    toggle: HTMLButtonElement;
    refresh: HTMLButtonElement;
    more: HTMLButtonElement;
    cards: Record<string, HTMLDivElement>;
  };

  function create(opts: { mode?: 'sidebar' | 'inline'; onClose?: () => void; getInfo?: () => Promise<EpisodeContext> } = {}) {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const S = { mode: opts.mode || 'inline', discovery: CRR_STATE_MACHINES.latestOperation(), threadLoad: CRR_STATE_MACHINES.latestOperation(),
      trackerLoads: { mal: CRR_STATE_MACHINES.latestOperation(), anilist: CRR_STATE_MACHINES.latestOperation() }, info: null as EpisodeContext | null, posts: null as DiscussionSearch | null, cur: null as DiscussionPost | null, thread: null as DiscussionThread | null,
      sort: 'top' as CommentSort, visible: PAGE, host, els: {} as PanelElements, shadow, settings: {} as Partial<typeof CRR_SETTINGS.DEFAULTS>, shown: {} as Partial<Record<Tracker, boolean>>, noMatch: {} as Partial<Record<Tracker, boolean>>, trackerResults: {} as Partial<Record<Tracker, TrackerLookup>>, picker: null as HTMLElement | null, linkTried: new Set<string>() };

  // ---------- panel shell ----------
  function buildPanel() {
    host.id = 'crr-host';
    shadow.append(h('style', { text: CRR_CSS }));

    const els = {} as PanelElements;
    els.body = h('div', { class: 'body' });
    els.toggle = iconBtn('chevron', 'Show or hide discussion', () => setCollapsed(!els.body.hidden), 'chev');
    els.toggle.setAttribute('aria-expanded', 'true');
    if (S.mode === 'sidebar') els.toggle = iconBtn('close', 'Close discussion', () => opts.onClose && opts.onClose());
    els.refresh = iconBtn('refresh', 'Reload discussion', () => refresh());
    els.title = h('h2', { onclick: () => { if (S.mode === 'inline') setCollapsed(!els.body.hidden); } }, S.mode === 'sidebar' ? 'Discussion' : 'Community Discussion');

    // detected series / episode chips + manual correction
    els.ctx = h('div', { class: 'ctx' });
    els.series = h('input', { class: 't', placeholder: 'Series title', 'aria-label': 'Series title' });
    els.ep = h('input', { class: 'n', type: 'number', min: '0', placeholder: 'Ep', 'aria-label': 'Episode number' });
    const go = () => {
      S.info = { seriesId: null, season: null, ...S.info, title: els.series.value.trim(), episode: parseInt(els.ep.value, 10) || null };
      els.edit.hidden = true;
      reloadAll();
    };
    for (const i of [els.series, els.ep]) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    els.edit = h('div', { class: 'edit-row', hidden: true }, els.series, els.ep, h('button', { class: 'btn', type: 'button', onclick: go }, 'Search'));

    // one card per configured tracker, or a single "set up tracking" call to action when there is none
    els.setup = h('div', { class: 'card setup-card', hidden: true }, h('div', { class: 'state-row' },
      h('span', { class: 'chip mal' }, 'MAL'), h('span', { class: 'chip al' }, 'AniList'),
      h('span', { class: 'muted' }, 'Track episodes and rate series on MyAnimeList or AniList.'), h('span', { style: 'flex:1' }),
      h('button', { class: 'btn', type: 'button', onclick: () => send({ type: 'open-options' }).catch(() => {}) }, 'Set up tracking')));
    els.cards = {};
    for (const k of TKEYS) els.cards[k] = h('div', { class: 'card mal-card tr-' + k, hidden: true });
    els.mal = h('div', { class: 'trackers' }, els.setup, TKEYS.map((k) => els.cards[k]));
    els.eps = h('div', { class: 'eps' });
    els.epsNote = h('div', { class: 'eps-note' });
    els.post = h('div', { class: 'card post' });
    els.tools = h('div', { class: 'tools' });
    els.comments = h('div', { class: 'comments', 'aria-live': 'polite' });
    if (S.mode === 'sidebar') {
      els.menu = h('div', { class: 'overflow', hidden: true },
        h('div', { class: 'ov-title' }, 'Series & episode'), els.ctx, els.edit,
        h('div', { class: 'ov-title' }, 'Thread'), els.eps, els.epsNote, els.post,
        h('div', { class: 'ov-actions' }, h('button', { class: 'btn quiet', type: 'button', onclick: () => { els.menu.hidden = true; els.more.setAttribute('aria-expanded', 'false'); refresh(); } }, 'Reload discussion')));
      els.more = iconBtn('more', 'More options', () => {
        els.menu.hidden = !els.menu.hidden;
        els.more.setAttribute('aria-expanded', String(!els.menu.hidden));
      });
      els.more.setAttribute('aria-expanded', 'false');
      els.body.append(els.menu, els.mal, els.tools, els.comments);
    } else {
      // series/episode chips and tracker cards sit above the "Community Discussion" heading and stay visible when
      // the discussion itself is collapsed
      els.top = h('div', { class: 'top' }, els.ctx, els.edit, els.mal);
      els.body.append(els.eps, els.epsNote, els.post, els.tools, els.comments);
    }

    const hdr = h('div', { class: 'hdr' }, ...(S.mode === 'sidebar' ? [els.title, els.more, els.toggle] : [els.title, els.refresh, els.toggle]));
    shadow.append(h('div', { class: 'crr' + (S.mode === 'sidebar' ? ' side' : '') }, els.top || null, hdr, els.body));

    // delegated spoiler reveal (click or keyboard)
    const reveal = (e: Event) => {
      const sp = e.target instanceof Element && e.target.closest('.spoiler');
      if (sp) { sp.classList.toggle('revealed'); e.preventDefault(); }
    };
    shadow.addEventListener('click', reveal);
    shadow.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') reveal(e); });

    if (S.mode === 'sidebar') {
      host.style.cssText = 'position:fixed;top:0;right:0;bottom:0;width:min(var(--crr-side-w,440px),100vw);z-index:2147483646;display:none;';
      // keep clicks/keys/scrolling inside the sidebar from reaching the video player's shortcuts
      for (const ev of ['keydown', 'keyup', 'keypress', 'click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'wheel', 'contextmenu']) {
        host.addEventListener(ev, (e) => e.stopPropagation());
      }
    }
    host.setAttribute('data-crr', '');
    S.host = host; S.els = els; S.shadow = shadow;
    return host;
  }

  function setCollapsed(c: boolean) {
    if (S.mode !== 'inline') return;
    S.els.body.hidden = c;
    S.els.toggle.setAttribute('aria-expanded', String(!c));
    saveSetting({ startCollapsed: c });
  }

  const note = (el: Element, text: string, isErr: boolean) => fill(el, h('span', { class: isErr ? 'err' : 'muted', text }));

  function skeleton(el: Element, rows = 3) {
    fill(el, ...Array.from({ length: rows }, () =>
      h('div', { class: 'sk-row' }, h('div', { class: 'sk sk-av' }),
        h('div', { class: 'sk-col' }, h('div', { class: 'sk sk-line', style: 'width:30%' }), h('div', { class: 'sk sk-line' }), h('div', { class: 'sk sk-line', style: 'width:70%' })))));
  }

  function emptyState(el: Element, title: string, text: string, actionLabel?: string, action?: () => void) {
    fill(el, h('div', { class: 'empty' }, h('b', {}, title), text,
      actionLabel && h('div', {}, h('button', { class: 'btn', type: 'button', onclick: action }, actionLabel))));
  }

  // ---------- toast ----------
  const toastDisplay = CRR_STATE_MACHINES.timedDisplay();
  function toast(text: string, kind?: string) {
    toastDisplay.dismiss();
    let container: HTMLElement | undefined;
    const t = h('div', { class: 'toast' + (kind ? ' ' + kind : ''), role: 'status' }, h('span', {}, text),
      h('button', { type: 'button', 'aria-label': 'Dismiss', onclick: toastDisplay.dismiss }, '×'));
    // In fullscreen only the fullscreen element's subtree is rendered, so a toast living in the panel
    // (elsewhere on the page) would be invisible: give it its own host inside the fullscreen element.
    const fs = document.fullscreenElement;
    if (fs && !fs.contains(S.host)) {
      const host = h('div', { 'data-crr': '', style: 'position:fixed;right:0;bottom:0;width:0;height:0;z-index:2147483647;' });
      const sh = host.attachShadow({ mode: 'open' });
      sh.append(h('style', { text: CRR_CSS }), h('div', { class: 'crr', style: 'padding:0;border:0;background:none' }, t));
      fs.append(host);
      container = host;
    } else {
      S.shadow.append(t);
    }
    toastDisplay.show(() => (container || t).remove(), 7000);
  }

  const TNAME = { mal: 'MyAnimeList', anilist: 'AniList' };
  function describe(r: TrackerResult): [string, string?] {
    if (r.state === 'multi') {
      const rs = r.results || [];
      // Same update on every tracker: one line.
      if (rs.length > 1 && rs.every((x) => ['updated', 'uptodate'].includes(x.state))) {
        const x = rs[0];
        return [`${rs.map((y) => TNAME[y.tracker || 'mal'] || y.tracker).join(' & ')} updated: ${x.title} — ${x.episode}${x.total ? '/' + x.total : ''}${x.status === 'completed' ? ' (completed)' : ''}`, 'ok'];
      }
      const parts = rs.map(describe);
      return [parts.map((p) => p[0]).join('\n'), parts.some((p) => p[1] === 'bad') ? 'bad' : parts.every((p) => p[1] === 'ok') ? 'ok' : undefined];
    }
    const name = TNAME[r.tracker || 'mal'] || 'MyAnimeList';
    switch (r.state) {
      case 'updated': return [`${name} updated: ${r.title} — ${r.episode}${r.total ? '/' + r.total : ''}${r.status === 'completed' ? ' (completed)' : ''}`, 'ok'];
      case 'rated': return [r.score ? `Rated ${r.title} ${r.score}/10 on ${name}.` : `Cleared your ${name} rating for ${r.title}.`, 'ok'];
      case 'uptodate': return [`${name} already up to date for ${r.title || 'this series'}.`];
      case 'lowconfidence': return [`Couldn't confidently match this series on ${name} (best guess: ${r.title}). Open the panel under the player to pick the right anime.`, 'bad'];
      case 'noepisode': return ["Couldn't detect the episode number — set it in the panel under the player.", 'bad'];
      case 'nomatch': return [`No ${name} match found for this series.`, 'bad'];
      case 'unconfigured': case 'disconnected': return [`Connect ${name} in the extension settings.`, 'bad'];
      case 'skipped': return [`${name}: ${r.reason}`];
      default: return [`${name} update failed: ` + (r.reason || r.state), 'bad'];
    }
  }
  const say = (r: TrackerResult) => { const [t, k] = describe(r); toast(t, k); };

  // ---------- context chips ----------
  function renderCtx() {
    const i = S.info;
    S.els.series.value = i?.title || '';
    S.els.ep.value = String(i?.episode || '');
    fill(S.els.ctx, 
      i?.title ? h('span', { class: 'chip' }, i?.title) : h('span', { class: 'muted' }, 'Detecting series…'),
      i?.episode && h('span', { class: 'chip' }, 'Episode ' + i?.episode),
      i?.season && h('span', { class: 'chip' }, 'Season ' + i?.season),
      h('button', { class: 'link', type: 'button', onclick: () => { S.els.edit.hidden = !S.els.edit.hidden; if (!S.els.edit.hidden) S.els.series.focus(); } }, 'Wrong series or episode?'));
  }

  // ---------- tracker cards (MyAnimeList, AniList) ----------
  // Stale-while-revalidate: show the locally cached copy immediately (even if outdated),
  // then refresh from the network and update the view if anything changed.
  function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: number;
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Request timed out. Please try again.')), ms); }),
    ]).finally(() => clearTimeout(timer));
  }

  async function swr<T>(msg: ExtensionRequest, apply: (value: T) => void, onMiss: () => void, isCurrent = () => true) {
    let request = CRR_STATE_MACHINES.requestInitial();
    const transition = (type: Parameters<typeof CRR_STATE_MACHINES.requestTransition>[1]['type']) => { request = CRR_STATE_MACHINES.requestTransition(request, { type }); };
    if (!msg.fresh) {
      let p: { cached?: boolean; data: T } | null = null;
      try { p = await withTimeout(browser.runtime.sendMessage({ ...msg, peek: true }) as Promise<{ cached?: boolean; data: T }>, 2000); } catch (e) { /* no cached copy */ }
      if (!isCurrent()) return;
      if (p && p.cached) {
        try { apply(p.data); transition('cache-hit'); }
        catch (e) { console.error('[crr] rendering cached data failed', msg.type, e); }
      }
    }
    if (!isCurrent()) return;
    if (request.phase === 'checking-cache') { transition('cache-miss'); if (onMiss) onMiss(); }
    let data: T;
    try { data = await withTimeout(send(msg), 20000) as T; }
    catch (e) { transition('failure'); if (request.phase === 'failed') throw e; return; } // keep showing the cached copy if the network fails
    if (!isCurrent()) return;
    apply(data); transition('success'); // a render error must surface (caller shows it), never leave the loading state up silently
  }

  const trackerConf = () => ({ mal: !!(S.settings && S.settings.clientId), anilist: !!(S.settings && S.settings.anilistClientId) });

  function cancelTrackerLoads() {
    for (const load of Object.values(S.trackerLoads)) load.cancel();
  }

  function loadTrackers(fresh = false) {
    const conf = trackerConf();
    S.els.setup.hidden = conf.mal || conf.anilist;
    for (const k of TKEYS) {
      S.els.cards[k].hidden = !conf[k];
      if (conf[k]) loadTracker(k, fresh);
      else if (S.picker && S.els.cards[k].contains(S.picker)) S.picker = null;
    }
  }

  // Same shimmer placeholder style as the comments, shaped like the card.
  function cardSkeleton(el: Element) {
    fill(el,
      h('div', { class: 'sk', style: 'width:52px;height:74px;border-radius:4px;flex:none' }),
      h('div', { class: 'sk-col', style: 'flex:1;min-width:0' },
        h('div', { class: 'sk sk-line', style: 'width:45%' }), h('div', { class: 'sk sk-line' }), h('div', { class: 'sk sk-line', style: 'width:65%' })));
  }

  async function loadTracker(key: Tracker, fresh = false) {
    const T = TRACKERS[key], el = S.els.cards[key];
    const load = S.trackerLoads[key], request = load.begin();
    const current = () => load.isCurrent(request);
    if (!S.info || !S.info.title) {
      load.settle(request, 'missing-context');
      fill(el, h('span', { class: 'muted' }, 'Series not detected. Use ?Wrong series or episode?? to enter it.'));
      return;
    }
    let sig = '';
    try {
      await swr<TrackerLookup>({ type: key === 'mal' ? 'mal-lookup' : 'al-lookup', info: S.info, fresh: fresh === true },
        (r) => {
          if (!current()) return;
          const s = JSON.stringify(r);
          if (s === sig) return;
          S.trackerResults[key] = r;
          renderCards(); sig = s; S.shown[key] = true; // only mark as shown once it actually rendered
        },
        () => { if (!S.shown[key]) cardSkeleton(el); }, current);
      load.settle(request, S.trackerResults[key]?.state || 'unavailable');
    } catch (e) {
      console.error('[crr] ' + T.name + ' card failed', e);
      if (load.settle(request, 'failed')) fill(el, h('div', { class: 'state-row' }, h('span', { class: 'chip ' + T.cls }, T.tag), h('span', { class: 'err' }, crrErrorText(e)),
        h('button', { class: 'btn quiet', type: 'button', onclick: () => loadTracker(key, true) }, 'Retry')));
    }
  }

  function renderCards() {
    const a = S.trackerResults.mal, b = S.trackerResults.anilist;
    const combined = !S.settings.splitTrackerCards && a && b && a.state === 'ok' && b.state === 'ok';
    for (const k of TKEYS) {
      const r = S.trackerResults[k];
      if (r && trackerConf()[k]) renderTracker(k, r, combined);
      S.els.cards[k].hidden = !trackerConf()[k] || (!!combined && k === 'anilist');
    }
  }

  async function connect(key: Tracker, btn: HTMLButtonElement) {
    btn.disabled = true; btn.textContent = 'Connecting…';
    try {
      await send({ type: 'tracker-login', tracker: key });
      toast(`Connected to ${TRACKERS[key].name}.`, 'ok');
      loadTracker(key, true);
    } catch (e) {
      toast(crrErrorText(e), 'bad');
      btn.disabled = false; btn.textContent = 'Connect';
    }
  }

  const RATING = ['', 'Appalling', 'Horrible', 'Very Bad', 'Bad', 'Average', 'Fine', 'Good', 'Very Good', 'Great', 'Masterpiece'];

  function renderTracker(key: Tracker, r: TrackerLookup, combined = false) {
    const T = TRACKERS[key], el = S.els.cards[key];
    const tag = combined ? null : h('span', { class: 'chip ' + T.cls }, T.tag);
    const row = (...k: DomChild[]) => fill(el, h('div', { class: 'state-row' }, tag, ...k));
    if (S.picker && el.contains(S.picker)) S.picker = null;
    if (r.state === 'unconfigured') {
      row(h('span', { class: 'muted' }, `Track episodes and rate this series on ${T.name}.`),
        h('span', { style: 'flex:1' }), h('button', { class: 'btn', type: 'button', onclick: () => send({ type: 'open-options' }) }, 'Set up'));
      return;
    }
    if (r.state === 'disconnected') {
      const btn = h('button', { class: 'btn', type: 'button', onclick: () => connect(key, btn) }, 'Connect');
      row(h('span', { class: 'muted' }, `Connect ${T.name} to track episodes and rate this series.`), h('span', { style: 'flex:1' }), btn);
      return;
    }
    if (r.state === 'nomatch') {
      S.noMatch[key] = true;
      row(h('span', { class: 'muted' }, `No ${T.name} match found.`), h('span', { style: 'flex:1' }),
        h('button', { class: 'btn', type: 'button', onclick: () => showPicker(el, key) }, 'Find manually'));
      tryLinkMatch(key);
      return;
    }

    S.noMatch[key] = false;
    if (r.state !== 'ok') return;
    const m = r.mapping, v = T.view(r.status);
    const watched = v ? v.watched : 0;
    const total = m.numEpisodes || 0;
    const pct = total ? Math.min(100, (watched / total) * 100) : 0;

    const context = S.info;
    if (!context) return;
    const episode = context;
    const write = CRR_STATE_MACHINES.latestOperation();
    async function updateCard(action: 'rate' | 'update', patch: { score?: number } = {}) {
      if (write.phase === 'saving' || S.info !== context) return;
      const operation = write.begin('saving');
      try {
        const keys = combined ? TKEYS : [key];
        const results = await Promise.all(keys.map(async (tracker) => {
          try {
            if (action === 'rate') return await send({ type: tracker === 'mal' ? 'mal-rate' : 'al-rate', info: episode, score: patch.score ?? 0 });
            return await send({ type: tracker === 'mal' ? 'mal-update' : 'al-update', info: episode });
          } catch (e) {
            return { tracker, state: 'error', reason: crrErrorText(e) };
          }
        }));
        write.settle(operation, 'settled');
        if (S.info !== context) return;
        say(combined ? { state: 'multi', results } : results[0]);
      } catch (e) {
        write.settle(operation, 'failed');
        if (S.info === context) toast(crrErrorText(e), 'bad');
      }
      if (S.info !== context) return;
      if (combined) loadTrackers(true); else loadTracker(key);
    }

    // star rating (1–10); click the current score again to clear it
    const cur = v ? v.score : 0;
    const lbl = h('div', { class: 'rate-lbl' });
    const showLbl = (n: number) => { lbl.textContent = n ? `${n}/10 · ${RATING[n]}` : 'Rate this series'; };
    const stars = h('div', { class: 'stars', role: 'group', 'aria-label': `Your rating on ${T.name}` });
    const paint = (n: number) => [...stars.children].forEach((b, i) => b.classList.toggle('on', i < n));
    for (let i = 1; i <= 10; i++) {
      stars.append(h('button', {
        type: 'button', title: `${i} — ${RATING[i]}`, 'aria-label': `Rate ${i} out of 10 on ${T.name}`,
        onmouseenter: () => { paint(i); showLbl(i); }, onfocus: () => { paint(i); showLbl(i); },
        onclick: async () => {
          if (write.phase === 'saving') return;
          const next = i === cur ? 0 : i;
          stars.style.opacity = '.5';
          await updateCard('rate', { score: next });
        },
      }, icon('star', S.mode === 'sidebar' ? 15 : 17)));
    }
    stars.addEventListener('mouseleave', () => { paint(cur); showLbl(cur); });
    stars.addEventListener('focusout', () => { paint(cur); showLbl(cur); });
    paint(cur); showLbl(cur);

    const epNo = context.episode;
    const doneFor = (k: Tracker, x: TrackerLookup | undefined) => { if (x?.state !== 'ok') return false; const view = TRACKERS[k].view(x.status); return view && epNo && (view.completed || view.watched >= (epNo || 0) + (x.mapping.offset || 0)); };
    const alreadyDone = doneFor(key, r) && (!combined || doneFor('anilist', S.trackerResults.anilist));
    const markBtn = h('button', { class: 'btn primary', type: 'button', disabled: !epNo || alreadyDone, title: combined ? 'Update both trackers' : `Update ${T.name} only`, onclick: async () => {
      if (write.phase === 'saving') return;
      markBtn.disabled = true;
      await updateCard('update');
    } }, alreadyDone ? `Ep ${epNo} ✓ watched` : epNo ? `Mark ep ${epNo} watched` : 'Mark watched');

    const extra = h('div', { class: 'mal-extra', hidden: true });
    let offsetPhase = 'editing';
    const offset = h('input', { class: 'n', type: 'number', value: String(m.offset || 0), style: 'width:76px', 'aria-label': `${T.name} episode offset` });
    const manage = h('button', { class: 'btn quiet', type: 'button', 'aria-expanded': 'false', onclick: () => {
      extra.hidden = !extra.hidden; manage.setAttribute('aria-expanded', String(!extra.hidden));
    } }, 'Manage');
    extra.append(
      h('div', { class: 'field' }, h('label', {}, 'Episode offset'), offset,
        h('button', { class: 'btn quiet', type: 'button', onclick: async () => {
          if (offsetPhase === 'saving' || S.info !== context) return;
          offsetPhase = 'saving';
          try {
            const id = m[T.idKey];
            if (id == null) throw new Error('The tracker match has no ID.');
            await saveMapping(key, context, id, m.title, parseInt(offset.value, 10) || 0);
            offsetPhase = 'saved';
            if (S.info === context) toast('Offset saved.', 'ok');
          } catch (e) {
            offsetPhase = 'failed';
            if (S.info === context) toast(crrErrorText(e), 'bad');
          }
          if (S.info === context) loadTracker(key);
        } }, 'Save'),
        h('span', { class: 'muted' }, `${T.tag} episode = Crunchyroll episode + offset (for seasons that restart numbering).`)),
      h('div', { class: 'field' }, h('label', {}, 'Wrong anime?'), h('button', { class: 'btn quiet', type: 'button', onclick: () => {
        showPicker(extra, key);
      } }, 'Change match')));

    fill(el,
      m.picture ? h('img', { class: 'poster', src: m.picture, alt: '' }) : null,
      h('div', { class: 'mal-main' },
        h('div', { class: 'mal-title' }, tag,
          h('a', { href: T.url(m), target: '_blank', rel: 'noopener' }, m.title),
          v && h('span', { class: 'chip' + (v.completed ? ' ok' : '') }, v.label)),
        total ? h('div', { class: 'progress', role: 'progressbar', 'aria-label': `${T.name} progress`, 'aria-valuenow': watched, 'aria-valuemin': 0, 'aria-valuemax': total }, h('i', { style: `width:${pct}%` })) : null,
        h('div', { class: 'muted' }, v ? `${watched} / ${total || '?'} episodes watched` : 'Not on your list yet — marking an episode adds it.')),
      h('div', { class: 'mal-side' }, h('div', {}, stars, lbl), h('div', { class: 'actions' }, manage, markBtn)),
      extra);
  }

  // Only one picker at a time: pressing the button again closes/replaces it instead of stacking another.
  function showPicker(parent: HTMLElement, key: Tracker) {
    const had = S.picker && S.picker.parentNode === parent;
    if (S.picker) { S.picker.remove(); S.picker = null; }
    if (had) return;
    const picker = pickerEl(key);
    if (!picker) return;
    S.picker = picker;
    parent.append(picker);
    const i = $('input', S.picker);
    if (i) i.focus();
  }

  // When Reddit loaded but the tracker search found nothing, use the myanimelist.net / anilist.co link in the post.
  async function tryLinkMatch(key: Tracker) {
    const T = TRACKERS[key], t = S.thread, r = S.posts;
    if (!S.noMatch[key] || !t || !r || !S.info) return;
    const p = t.post;
    if (!r.exact.some((x) => x.id === p.id)) return; // only trust the episode thread for this series
    S.linkTried = S.linkTried || new Set();
    const k = key + '|' + (S.info.seriesId || S.info.title) + '|' + p.id;
    if (S.linkTried.has(k)) return;
    S.linkTried.add(k);
    const m = T.link.exec(p.html || '');
    if (!m) return;
    try {
      const res = await send({ type: key === 'mal' ? 'mal-link-match' : 'al-link-match', info: S.info, url: m[0] });
      if (res && res.ok) { toast(`Matched ${T.name} from the link in the Reddit post.`, 'ok'); loadTracker(key, true); }
    } catch (e) { /* fall back to manual search */ }
  }
  const tryLinkMatches = () => TKEYS.forEach(tryLinkMatch);

  function pickerEl(key: Tracker) {
    const T = TRACKERS[key];
    const context = S.info;
    if (!context) return null;
    const episode = context;
    const input = h('input', { class: 't', value: context.title, placeholder: T.hint, style: 'flex:1;min-width:160px', 'aria-label': `Search ${T.name} by title or link` });
    const list = h('ul', { class: 'cands' });
    let pickerState: Parameters<typeof CRR_STATE_MACHINES.pickerTransition>[0] = { phase: 'idle', generation: 0 };
    const wrap = h('div', { class: 'picker' }, h('div', { class: 'field' }, input, h('button', { class: 'btn', type: 'button', onclick: run }, 'Search ' + T.tag)), list);
    async function run() {
      if (pickerState.phase === 'saving' || S.info !== context) return;
      pickerState = CRR_STATE_MACHINES.pickerTransition(pickerState, { type: 'search' });
      const generation = pickerState.generation;
      fill(list, h('li', { class: 'muted' }, 'Searching…'));
      try {
        const { results } = await send({ type: key === 'mal' ? 'mal-search' : 'al-search', q: input.value, info: episode });
        if (generation !== pickerState.generation || S.picker !== wrap) return;
        pickerState = CRR_STATE_MACHINES.pickerTransition(pickerState, { type: 'results', generation });
        fill(list, ...(results.length ? results.map((c) => {
          const pick = async () => {
            if (S.picker !== wrap || S.info !== context || pickerState.phase !== 'results') return;
            pickerState = { ...pickerState, phase: 'saving' };
            try {
              await saveMapping(key, episode, c.id, c.title, 0);
              toast('Match saved.', 'ok');
            } catch (e) { toast(crrErrorText(e), 'bad'); }
            if (S.picker === wrap && S.info === context) {
              pickerState = { ...pickerState, phase: 'results' };
              loadTracker(key);
            }
          };
          return h('li', { tabindex: '0', role: 'button', onclick: pick, onkeydown: (e) => { if ((e as KeyboardEvent).key === 'Enter') pick(); } },
            c.picture ? h('img', { src: c.picture, alt: '' }) : h('span', { class: 'poster', style: 'width:32px;height:46px' }),
            h('span', {}, c.title, h('br'), h('span', { class: 'muted' }, `${(c.mediaType || '').toUpperCase()} ${c.year || ''} · ${c.numEpisodes || '?'} eps`)));
        }) : [h('li', { class: 'muted' }, 'No results')]));
      } catch (e) {
        if (generation !== pickerState.generation || S.picker !== wrap) return;
        pickerState = CRR_STATE_MACHINES.pickerTransition(pickerState, { type: 'error', generation });
        fill(list, h('li', { class: 'err' }, crrErrorText(e)));
      }
    }
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    run();
    return wrap;
  }

  // ---------- thread discovery ----------
  async function loadThreads(fresh: boolean) {
    const context = S.info;
    const request = S.discovery.begin(), { eps, epsNote, post, comments, tools } = S.els;
    const current = () => S.discovery.isCurrent(request);
    post.hidden = true; fill(tools, ); fill(epsNote, ); fill(eps, );
    if (!context?.title) {
      S.discovery.settle(request, 'missing-context');
      emptyState(comments, 'Series not detected', 'Type the series title and episode above (use “Wrong series or episode?”).');
      return;
    }
    let sig = '';
    let picked: string | null = null;
    const apply = (r: DiscussionSearch) => {
      if (!current()) return;
      const s = JSON.stringify([r.bestId, r.exact.map((p) => [p.id, p.numComments]), r.otherEps.map((p) => p.id), r.other.map((p) => p.id)]);
      if (s === sig) return;
      sig = s;
      S.posts = r;
      const first = r.bestId || (r.exact[0] || r.otherEps[0] || r.other[0] || {}).id;
      if (!first) {
        fill(comments, );
        emptyState(comments, 'No discussion found', `Nothing on r/anime matched “${context.title}”${context.episode ? ' episode ' + context.episode : ''}. The episode thread may not be up yet — or fix the title above.`, 'Search again', () => loadThreads(true));
      } else if (picked === first) {
        S.cur = allPosts().find((p) => p.id === first) || S.cur; // same thread is already showing: only refresh the picker
        renderNavigator();
      } else {
        picked = first;
        pickPost(first, fresh === true);
      }
    };
    try {
      await swr({ type: 'find-threads', title: context.title, episode: context.episode, season: context.season, fresh: fresh === true },
        apply, () => skeleton(comments, 3), current);
      S.discovery.settle(request, picked ? 'found' : 'empty');
    } catch (e) {
      if (!S.discovery.settle(request, 'failed')) return;
      fill(comments, );
      emptyState(comments, 'Couldn’t load discussion', crrErrorText(e), 'Try again', () => loadThreads(true));
    }
  }

  function allPosts() { const r = S.posts; return r ? [...r.exact, ...r.otherEps, ...r.other] : []; }

  function pickPost(id: string, fresh = false) {
    S.cur = allPosts().find((p) => p.id === id) || null;
    renderNavigator();
    loadThread(id, fresh === true);
  }

  function renderNavigator() {
    const r = S.posts, cur = S.cur;
    if (!r) return;
    const eps = [...r.exact, ...r.otherEps].filter((p) => p.ep != null);
    const sameSeason = cur ? eps.filter((p) => p.season === cur.season).sort((a, b) => (a.ep || 0) - (b.ep || 0)) : [];
    const idx = cur ? sameSeason.findIndex((p) => p.id === cur.id) : -1;
    const prev = idx > 0 ? sameSeason[idx - 1] : null;
    const next = idx >= 0 && idx < sameSeason.length - 1 ? sameSeason[idx + 1] : null;

    const opt = (p: DiscussionPost) => h('option', { value: p.id, selected: cur && p.id === cur.id }, `${p.ep != null ? 'Ep ' + p.ep + ' · ' : ''}${p.title} (${fmt(p.numComments)})`);
    const group = (label: string, arr: DiscussionPost[]) => arr.length ? h('optgroup', { label }, arr.map(opt)) : null;
    const sel = h('select', { 'aria-label': 'Choose a thread', onchange: () => pickPost(sel.value) },
      group(`Episode ${S.info?.episode || ''} discussion`, r.exact),
      group('Other episodes', r.otherEps),
      group('Other posts', r.other));

    fill(S.els.eps, 
      iconBtn('prev', prev ? `Episode ${prev.ep} discussion` : 'No earlier thread', () => { if (prev) pickPost(prev.id); }),
      sel,
      iconBtn('next', next ? `Episode ${next.ep} discussion` : 'No later thread', () => { if (next) pickPost(next.id); }));
    (S.els.eps.children[0] as HTMLButtonElement).disabled = !prev;
    (S.els.eps.children[2] as HTMLButtonElement).disabled = !next;

    const episode = S.info?.episode;
    const later = cur && cur.ep != null && episode && cur.ep > episode;
    fill(S.els.epsNote, 
      later && h('span', { class: 'chip warn' }, '⚠ Later episode — comments may contain spoilers')
    );
  }

  // ---------- thread ----------
  async function loadThread(id: string, fresh = false) {
    const request = S.threadLoad.begin(), { post, tools, comments } = S.els;
    const current = () => S.threadLoad.isCurrent(request);
    post.hidden = false;
    let sig = '';
    const apply = (t: DiscussionThread) => {
      if (!current()) return;
      const same = !!S.thread && S.thread.post.id === t.post.id;
      const s = t.post.numComments + '|' + JSON.stringify(t.comments.map((c) => (c.kind === 'c' ? c.id + ':' + c.replies.length : 'm')));
      const changed = s !== sig;
      sig = s;
      S.thread = t;
      tryLinkMatches();
      if (!changed) return; // identical structure: keep the view (and any collapsed/expanded state) as is
      if (!same) S.visible = PAGE;
      renderThread();
    };
    const miss = () => {
      fill(post, h('div', { class: 'sk sk-line', style: 'width:60%;height:20px' }), h('div', { class: 'sk sk-line', style: 'width:35%' }));
      fill(tools, ); skeleton(comments, 4);
    };
    try {
      await swr({ type: 'get-thread', id, sort: S.sort, fresh: fresh === true }, apply, miss, current);
      S.threadLoad.settle(request, 'ready');
    } catch (e) {
      if (!S.threadLoad.settle(request, 'failed')) return;
      post.hidden = true; fill(comments, );
      emptyState(comments, 'Couldn’t load this thread', crrErrorText(e), 'Try again', () => loadThread(id, true));
    }
  }

  function renderThread() {
    const { post, tools } = S.els;
    const t = S.thread;
    if (!t) return;
    const p = t.post;
    const link = 'https://www.reddit.com' + p.permalink;
    const st = h('div', { class: 'selftext' }, sanitize(p.html || ''));
    const more = h('button', { class: 'link', type: 'button', onclick: () => {
      st.classList.toggle('open'); more.textContent = st.classList.contains('open') ? 'Show less' : 'Read more';
    } }, 'Read more');
    fill(post, 
      h('h3', {}, h('a', { href: link, target: '_blank', rel: 'noopener' }, p.title)),
      h('div', { class: 'meta' }, h('span', {}, 'u/' + p.author), h('span', {}, `▲ ${fmt(p.score)}`), h('span', {}, `${fmt(p.numComments)} comments`), timeEl(p.created),
        p.flair && h('span', { class: 'chip' }, p.flair)),
      p.html && st, p.html && more);

    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Sort comments' },
      [['top', 'Top'], ['new', 'New'], ['old', 'Old'], ['controversial', 'Controversial']].map(([v, l]) =>
        h('button', { type: 'button', 'aria-pressed': String(S.sort === v), onclick: () => {
          if (S.sort === v) return;
          S.sort = v as CommentSort; saveSetting({ commentSort: v }); loadThread(p.id);
        } }, l)));
    fill(tools, 
      S.mode === 'sidebar' && h('div', { class: 'thread-name' }, S.cur && S.cur.ep != null ? `Episode ${S.cur.ep} discussion` : p.title),
      h('span', { class: 'count' }, `${fmt(p.numComments)} comments`), seg, h('span', { class: 'spacer' }),
      h('a', { href: link, target: '_blank', rel: 'noopener', class: 'muted' }, 'Open on Reddit ↗'));
    renderComments();
  }

  function renderComments() {
    const { comments } = S.els, t = S.thread;
    if (!t) return;
    const p = t.post;
    if (!t.comments.length) { emptyState(comments, 'No comments yet', 'Be the first to post on Reddit.'); return; }
    const shown = t.comments.slice(0, S.visible);
    fill(comments, ...shown.map((c) => commentEl(c, 0, p)));
    const left = t.comments.length - shown.length;
    if (left > 0) {
      comments.append(h('div', { class: 'show-more' }, h('button', { class: 'btn', type: 'button', onclick: () => { S.visible += PAGE; renderComments(); } },
        `Show ${Math.min(PAGE, left)} more of ${left} remaining`)));
    }
  }

  const hue = (s: string) => { let x = 0; for (const ch of s) x = (x * 31 + ch.charCodeAt(0)) % 360; return x; };
  const countKids = (c: DiscussionComment): number => c.replies.reduce((n, r) => n + (r.kind === 'more' ? r.count || 0 : 1 + countKids(r)), 0);

  function commentEl(c: DiscussionNode, depth: number, post: DiscussionPost) {
    if (c.kind === 'more') return moreEl(c, post);
    const wrap = h('div', { class: 'c d' + Math.min(depth, 9) });
    const n = countKids(c);
    const hid = h('span', { class: 'hid' }, n ? `· ${n} ${n === 1 ? 'reply' : 'replies'} hidden` : '· collapsed');
    const head = h('button', { class: 'ch', type: 'button', 'aria-expanded': 'true', onclick: () => toggle() },
      h('span', { class: 'au' }, c.author),
      c.isSubmitter && h('span', { class: 'badge' }, 'OP'),
      c.distinguished === 'moderator' && h('span', { class: 'badge mod' }, 'MOD'),
      c.stickied && h('span', { class: 'badge pin' }, 'PINNED'),
      c.flair && h('span', {}, c.flair),
      h('span', { class: 'score' + (c.score >= 100 ? ' hot' : '') }, c.scoreHidden ? '· score hidden' : `· ▲ ${fmt(c.score)}`),
      h('span', {}, '·'), timeEl(c.created), hid);
    let expanded = true;
    function toggle() {
      expanded = !expanded;
      wrap.classList.toggle('col', !expanded);
      head.setAttribute('aria-expanded', String(expanded));
    }
    const av = h('div', { class: 'av', style: `background:hsl(${hue(c.author)} 55% 62%)`, 'aria-hidden': 'true' }, (c.author || '?')[0].toUpperCase());
    wrap.append(av, h('div', { class: 'cmain' }, head, h('div', { class: 'cbody-wrap' }, h('div', { class: 'cbody' }, sanitize(c.html)))));
    if (c.replies.length) {
      const rail = h('button', { class: 'rail', type: 'button', 'aria-label': 'Collapse thread', title: 'Collapse thread', onclick: toggle });
      wrap.append(h('div', { class: 'kids' }, rail, c.replies.map((r) => commentEl(r, depth + 1, post))));
    }
    return wrap;
  }

  function moreEl(m: DiscussionMore, post: DiscussionPost) {
    const wrap = h('div', { class: 'more' });
    if (!m.children.length) {
      const pid = (m.parentId || '').replace(/^t\d_/, '');
      wrap.append(h('a', { href: `https://www.reddit.com${post.permalink}${pid}/`, target: '_blank', rel: 'noopener', class: 'muted' }, 'Continue this thread on Reddit ↗'));
      return wrap;
    }
    const n = m.count || m.children.length;
    const replies = CRR_STATE_MACHINES.latestOperation();
    const btn = h('button', { class: 'btn quiet', type: 'button' }, `Load ${n} more ${n === 1 ? 'reply' : 'replies'}`);
    btn.addEventListener('click', async () => {
      if (replies.phase === 'loading') return;
      const operation = replies.begin();
      btn.disabled = true; btn.textContent = 'Loading…';
      try {
        const r = await send({ type: 'more-children', linkId: post.id, children: m.children, sort: S.sort, parentId: m.parentId, source: S.thread?.source || 'reddit' });
        if (!wrap.isConnected || !replies.isCurrent(operation)) return;
        const parentC = wrap.closest('.c');
        const depth = parentC ? Number(parentC.className.match(/\bd(\d)/)?.[1] || 0) + 1 : 0;
        const frag = document.createDocumentFragment();
        r.nodes.forEach((x) => frag.append(commentEl(x, depth, post)));
        if (r.remaining.length) frag.append(moreEl({ ...m, children: r.remaining, count: r.remaining.length }, post));
        wrap.replaceWith(frag);
        replies.settle(operation, 'expanded');
      } catch (e) { if (!replies.settle(operation, 'failed')) return; btn.disabled = false; btn.textContent = crrErrorText(e) + ' — retry'; }
    });
    wrap.append(btn);
    return wrap;
  }


    async function refresh() {
      if (opts.getInfo) {
        try { const i = await opts.getInfo(); if (i?.title) S.info = { ...i }; } catch (e) { /* keep old info */ }
      }
      reloadAll(true);
    }

    function reloadAll(fresh = false) {
      S.discovery.cancel(); S.threadLoad.cancel();
      cancelTrackerLoads();
      S.shown = {}; S.trackerResults = {};
      S.els.refresh.classList.add('spin');
      setTimeout(() => S.els.refresh.classList.remove('spin'), 900);
      renderCtx();
      loadTrackers(fresh === true);
      loadThreads(fresh === true);
    }

    const stopMessages = crrOnMessage((msg) => {
      if (msg && msg.type === 'mal-changed' && S.info && S.info.title) { cancelTrackerLoads(); S.trackerResults = {}; loadTrackers(true); }
      return undefined; // broadcast, no answer
    });

    // Logins / client IDs can change from the popup or the settings page: reload the tracker cards
    // (fresh, so the background's short-lived lookup cache is bypassed). Token refreshes are ignored.
    let trackerTimer = 0;
    const authSig = (a: Partial<AuthToken> | undefined) => (a && (a.access_token || a.refresh_token) ? 'on:' + (a.user || '') : 'off');
    const onStorage = (ch: StorageChanges, area: string) => {
      if (area !== 'local') return;
      let changed = !!ch.trackerRevision;
      if (ch.settings) {
        const n: Settings = { ...CRR_SETTINGS.DEFAULTS, ...(ch.settings.newValue || {}) };
        changed = changed || n.clientId !== S.settings.clientId || n.anilistClientId !== S.settings.anilistClientId || n.splitTrackerCards !== S.settings.splitTrackerCards;
        S.settings = n;
      }
      for (const k of ['malAuth', 'anilistAuth']) if (ch[k] && authSig(ch[k].oldValue) !== authSig(ch[k].newValue)) changed = true;
      if (!changed || !S.info || !S.info.title) return;
      clearTimeout(trackerTimer);
      trackerTimer = setTimeout(() => { cancelTrackerLoads(); S.shown = {}; S.trackerResults = {}; loadTrackers(true); }, 150);
    };
    browser.storage.onChanged.addListener(onStorage);

    buildPanel();
    skeleton(S.els.comments, 2);
    renderCtx();
    const ready = (async () => {
      try { S.settings = await CRR_SETTINGS.get(); } catch (e) { S.settings = { ...CRR_SETTINGS.DEFAULTS }; }
      S.sort = ['top', 'new', 'old', 'controversial'].includes(S.settings.commentSort || '') ? S.settings.commentSort as CommentSort : 'top';
      if (S.mode === 'inline' && S.settings.startCollapsed) { S.els.body.hidden = true; S.els.toggle.setAttribute('aria-expanded', 'false'); }
    })();

    return {
      host: S.host,
      ready,
      dispose() {
        stopMessages();
        browser.storage.onChanged.removeListener(onStorage);
        clearTimeout(trackerTimer);
        S.discovery.cancel();
        S.threadLoad.cancel();
        cancelTrackerLoads();
        S.info = null;
        toastDisplay.dismiss();
        S.host.remove();
      },
      info: () => S.info,
      load: (info: EpisodeContext | null) => { S.info = info || { title: '', episode: null, season: null, seriesId: null }; reloadAll(); },
      reload: reloadAll,
      say,
      refreshMal: () => loadTrackers(),
      refreshTrackers: () => loadTrackers(),
      show: () => { S.host.style.display = 'block'; },
      hide: () => { S.host.style.display = 'none'; },
    };
  }

  return create;
})();

// Sidebar width (settings.sidebarWidth). Exposed as --crr-side-w on <html> for the sidebar host; the push helpers
// below read crrSideWidth() and re-apply themselves when it changes.
let crrSideW = 440;
const crrSideWidth = () => crrSideW;
if (globalThis.CRR_SETTINGS) {
  CRR_SETTINGS.watch((s) => {
    const w = Math.min(720, Math.max(320, Math.trunc(s.sidebarWidth) || 440));
    if (w === crrSideW && document.documentElement.style.getPropertyValue('--crr-side-w')) return;
    crrSideW = w;
    document.documentElement.style.setProperty('--crr-side-w', w + 'px');
    document.dispatchEvent(new CustomEvent('crr-side-width'));
  });
}

// Pushes the page sideways to make room for the sidebar (instead of overlaying it). CSS only, no observers.
//
//  mode 'page' (top frame): <html> is narrowed and made a transformed box, which makes position:fixed
//    elements (the site header...) lay out against that narrower box instead of the full viewport.
//    The <body> becomes the scroll container so those fixed elements stay put while the page scrolls.
//
//  mode 'player' (player iframe, fullscreen): the same <html> trick, plus - if an element inside the
//    frame is the fullscreen element (it is rendered in the top layer and ignores <html> sizing) -
//    right padding on that element.
const crrSetPush = (() => {
  let fsEl: HTMLElement | SVGElement | null = null;
  let pushed = false, savedScroll = 0, W = 0, lastMode: 'page' | 'player' = 'page';
  const HTML_PROPS = ['width', 'height', 'transform', 'overflow'];
  const BODY_PROPS = ['height', 'overflow-y', 'overflow-x'];

  const set = (on: boolean, mode: 'page' | 'player') => {
    lastMode = mode;
    const apply = !!on && window.innerWidth >= 760; // too narrow to push: the sidebar simply overlays
    if (apply === pushed && (!apply || W === crrSideWidth())) return;
    if (apply && pushed) set(false, mode); // width changed while open: undo, then push again with the new width
    pushed = apply;
    W = crrSideWidth();
    const de = document.documentElement, body = document.body;
    if (apply) {
      fsEl = mode === 'player' && (document.fullscreenElement instanceof HTMLElement || document.fullscreenElement instanceof SVGElement) ? document.fullscreenElement : null;
      if (fsEl) {
        fsEl.style.setProperty('padding-right', W + 'px', 'important');
        fsEl.style.setProperty('box-sizing', 'border-box', 'important');
      }
      if (!fsEl || fsEl !== de) {
        savedScroll = window.scrollY;
        de.style.setProperty('width', `calc(100% - ${W}px)`, 'important');
        de.style.setProperty('height', '100%', 'important');
        de.style.setProperty('transform', 'translateZ(0)', 'important');
        de.style.setProperty('overflow', 'hidden', 'important');
        if (mode === 'page' && body) {
          body.style.setProperty('height', '100%', 'important');
          body.style.setProperty('overflow-y', 'auto', 'important');
          body.style.setProperty('overflow-x', 'hidden', 'important');
          body.scrollTop = savedScroll;
        }
      }
    } else {
      if (fsEl) { fsEl.style.removeProperty('padding-right'); fsEl.style.removeProperty('box-sizing'); fsEl = null; }
      const y = mode === 'page' && body ? body.scrollTop : 0;
      for (const p of HTML_PROPS) de.style.removeProperty(p);
      if (body) for (const p of BODY_PROPS) body.style.removeProperty(p);
      if (mode === 'page') window.scrollTo(0, y);
    }
    // let the page / player re-measure itself
    window.dispatchEvent(new Event('resize'));
    setTimeout(() => window.dispatchEvent(new Event('resize')), 260);
  };
  document.addEventListener('crr-side-width', () => { if (pushed) set(true, lastMode); });
  return set;
})();

// While <html> is pushed it is the containing block for fixed elements, so a fixed sidebar with right:0
// would sit inside the narrowed area. Measure and anchor it to the real right edge of the window.
// (The host must be displayed when this runs.)
const crrAnchorRight = (host: HTMLElement) => {
  host.style.right = '0px';
  const gap = Math.round(window.innerWidth - host.getBoundingClientRect().right);
  if (gap > 2) host.style.right = -gap + 'px';
};

// Fullscreen: the player's own element (e.g. #player-container) is rendered in the browser's top layer, so
// resizing <html> has no effect on it. Instead shrink that element's direct children (the video layer and the
// controls layer are absolutely positioned at 100% x 100%) to make room for the sidebar.
const crrPushFullscreen = (() => {
  let el: Element | null = null;
  const saved: [HTMLElement | SVGElement, string, string][] = [];
  const restore = () => {
    for (const [c, v, pri] of saved) { if (v) c.style.setProperty('width', v, pri); else c.style.removeProperty('width'); }
    saved.length = 0;
  };
  let w = 0;
  const set = (target: Element | null) => {
    if (target === el && w === crrSideWidth()) return;
    restore();
    w = crrSideWidth();
    el = target || null;
    if (el && window.innerWidth >= 760) {
      for (const c of el.children) {
        if (!(c instanceof HTMLElement || c instanceof SVGElement) || c.hasAttribute('data-crr') || !c.getBoundingClientRect().width) continue;
        saved.push([c, c.style.getPropertyValue('width'), c.style.getPropertyPriority('width')]);
        c.style.setProperty('width', `calc(100% - ${w}px)`, 'important');
      }
    }
    window.dispatchEvent(new Event('resize'));
    setTimeout(() => window.dispatchEvent(new Event('resize')), 260);
  };
  document.addEventListener('crr-side-width', () => { if (el) set(el); });
  return set;
})();
