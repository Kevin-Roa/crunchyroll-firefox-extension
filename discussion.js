// Shared discussion UI (r/anime threads + MyAnimeList card). Used inline below the
// Crunchyroll episode info (top frame) and as a sidebar inside the player iframe.
const createDiscussion = (() => {
  'use strict';
  // ---------- tiny helpers ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false && k !== ''));
  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const PAGE = 20; // top-level comments rendered per step

  async function send(msg) {
    const r = await browser.runtime.sendMessage(msg);
    if (r && r.error) throw new Error(r.error);
    return r;
  }

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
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
  function icon(name, size = 18) {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', size); s.setAttribute('height', size);
    s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', ICONS[name]); p.setAttribute('fill', 'currentColor');
    s.append(p);
    return s;
  }
  const iconBtn = (name, label, onclick, extra) =>
    h('button', { class: 'icon-btn' + (extra ? ' ' + extra : ''), type: 'button', title: label, 'aria-label': label, onclick }, icon(name));

  function ago(sec) {
    const d = Math.max(0, Date.now() / 1000 - sec);
    for (const [n, u] of [[31536000, 'y'], [2592000, 'mo'], [86400, 'd'], [3600, 'h'], [60, 'm']]) {
      if (d >= n) return Math.floor(d / n) + u + ' ago';
    }
    return 'just now';
  }
  const timeEl = (sec) => h('span', { title: new Date(sec * 1000).toLocaleString() }, ago(sec));
  const fmt = (n) => (Math.abs(n) >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n));

  async function saveSetting(patch) {
    try {
      const { settings } = await browser.storage.local.get('settings');
      await browser.storage.local.set({ settings: { ...(settings || {}), ...patch } });
    } catch (e) { /* non-critical */ }
  }

  // ---------- HTML sanitizer for Reddit bodies ----------
  const ALLOWED = new Set(['P', 'BR', 'STRONG', 'EM', 'B', 'I', 'DEL', 'S', 'SUP', 'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI',
    'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN', 'DIV']);
  const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'INPUT', 'BUTTON', 'IMG', 'SVG', 'LINK', 'META']);

  function cleanNode(n) {
    if (n.nodeType === 3) return document.createTextNode(n.textContent);
    if (n.nodeType !== 1) return null;
    if (DROP.has(n.tagName.toUpperCase())) return null;
    const kids = (el) => { for (const c of n.childNodes) { const x = cleanNode(c); if (x) el.append(x); } return el; };
    if (!ALLOWED.has(n.tagName)) return kids(document.createDocumentFragment());
    const el = document.createElement(n.tagName.toLowerCase());
    if (n.tagName === 'A') {
      let href = n.getAttribute('href') || '';
      if (href.startsWith('/')) href = 'https://www.reddit.com' + href;
      if (/^https?:\/\//i.test(href)) {
        el.href = href; el.target = '_blank'; el.rel = 'noopener noreferrer nofollow';
      }
    } else if (n.tagName === 'SPAN' && n.classList.contains('md-spoiler-text')) {
      el.className = 'spoiler'; el.setAttribute('role', 'button'); el.setAttribute('tabindex', '0'); el.title = 'Spoiler — click to reveal';
    }
    return kids(el);
  }

  function sanitize(html) {
    const doc = new DOMParser().parseFromString(html || '', 'text/html');
    const frag = document.createDocumentFragment();
    for (const n of doc.body.childNodes) { const c = cleanNode(n); if (c) frag.append(c); }
    return frag;
  }


  function create(opts = {}) {
    const S = { mode: opts.mode || 'inline', gen: 0, threadGen: 0, info: null, posts: null, cur: null, thread: null,
      sort: 'top', visible: PAGE, host: null, els: {}, shadow: null, settings: {}, malShown: false };

  // ---------- panel shell ----------
  function buildPanel() {
    const host = document.createElement('div');
    host.id = 'crr-host';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.append(h('style', { text: CRR_CSS }));

    const els = {};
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
      S.info = { ...S.info, title: els.series.value.trim(), episode: parseInt(els.ep.value, 10) || null };
      els.edit.hidden = true;
      reloadAll();
    };
    for (const i of [els.series, els.ep]) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    els.edit = h('div', { class: 'edit-row', hidden: true }, els.series, els.ep, h('button', { class: 'btn', type: 'button', onclick: go }, 'Search'));

    els.mal = h('div', { class: 'card mal-card' });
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
      els.body.append(els.ctx, els.edit, els.mal, els.eps, els.epsNote, els.post, els.tools, els.comments);
    }

    shadow.append(h('div', { class: 'crr' + (S.mode === 'sidebar' ? ' side' : '') }, h('div', { class: 'hdr' }, ...(S.mode === 'sidebar' ? [els.title, els.more, els.toggle] : [els.title, els.refresh, els.toggle])), els.body));

    // delegated spoiler reveal (click or keyboard)
    const reveal = (e) => {
      const sp = e.target.closest && e.target.closest('.spoiler');
      if (sp) { sp.classList.toggle('revealed'); e.preventDefault(); }
    };
    shadow.addEventListener('click', reveal);
    shadow.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') reveal(e); });

    if (S.mode === 'sidebar') {
      host.style.cssText = 'position:fixed;top:0;right:0;bottom:0;width:min(440px,100vw);z-index:2147483646;display:none;';
      // keep clicks/keys/scrolling inside the sidebar from reaching the video player's shortcuts
      for (const ev of ['keydown', 'keyup', 'keypress', 'click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'wheel', 'contextmenu']) {
        host.addEventListener(ev, (e) => e.stopPropagation());
      }
    }
    host.setAttribute('data-crr', '');
    S.host = host; S.els = els; S.shadow = shadow;
    return host;
  }

  function setCollapsed(c) {
    if (S.mode !== 'inline') return;
    S.els.body.hidden = c;
    S.els.toggle.setAttribute('aria-expanded', String(!c));
    saveSetting({ startCollapsed: c });
  }

  const note = (el, text, isErr) => fill(el, h('span', { class: isErr ? 'err' : 'muted', text }));

  function skeleton(el, rows = 3) {
    fill(el, ...Array.from({ length: rows }, () =>
      h('div', { class: 'sk-row' }, h('div', { class: 'sk sk-av' }),
        h('div', { class: 'sk-col' }, h('div', { class: 'sk sk-line', style: 'width:30%' }), h('div', { class: 'sk sk-line' }), h('div', { class: 'sk sk-line', style: 'width:70%' })))));
  }

  function emptyState(el, title, text, actionLabel, action) {
    fill(el, h('div', { class: 'empty' }, h('b', {}, title), text,
      actionLabel && h('div', {}, h('button', { class: 'btn', type: 'button', onclick: action }, actionLabel))));
  }

  // ---------- toast ----------
  let toastTimer;
  function toast(text, kind) {
    if (!S) return;
    S.shadow.querySelectorAll('.toast').forEach((t) => t.remove());
    if (S.toastHost) { S.toastHost.remove(); S.toastHost = null; }
    const t = h('div', { class: 'toast' + (kind ? ' ' + kind : ''), role: 'status' }, h('span', {}, text),
      h('button', { type: 'button', 'aria-label': 'Dismiss', onclick: () => (S.toastHost ? S.toastHost.remove() : t.remove()) }, '×'));
    // In fullscreen only the fullscreen element's subtree is rendered, so a toast living in the panel
    // (elsewhere on the page) would be invisible: give it its own host inside the fullscreen element.
    const fs = document.fullscreenElement;
    if (fs && !fs.contains(S.host)) {
      const host = h('div', { 'data-crr': '', style: 'position:fixed;right:0;bottom:0;width:0;height:0;z-index:2147483647;' });
      const sh = host.attachShadow({ mode: 'open' });
      sh.append(h('style', { text: CRR_CSS }), h('div', { class: 'crr', style: 'padding:0;border:0;background:none' }, t));
      fs.append(host);
      S.toastHost = host;
    } else {
      S.shadow.append(t);
    }
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.remove(); if (S.toastHost) { S.toastHost.remove(); S.toastHost = null; } }, 7000);
  }

  function describe(r) {
    switch (r.state) {
      case 'updated': return [`MyAnimeList updated: ${r.title} — ${r.episode}${r.total ? '/' + r.total : ''}${r.status === 'completed' ? ' (completed)' : ''}`, 'ok'];
      case 'rated': return [r.score ? `Rated ${r.title} ${r.score}/10 on MyAnimeList.` : `Cleared your rating for ${r.title}.`, 'ok'];
      case 'uptodate': return [`MyAnimeList already up to date for ${r.title || 'this series'}.`];
      case 'lowconfidence': return [`Couldn't confidently match this series on MAL (best guess: ${r.title}). Open the panel under the player to pick the right anime.`, 'bad'];
      case 'noepisode': return ["Couldn't detect the episode number — set it in the panel under the player.", 'bad'];
      case 'nomatch': return ['No MyAnimeList match found for this series.', 'bad'];
      case 'unconfigured': case 'disconnected': return ['Connect MyAnimeList in the extension settings.', 'bad'];
      case 'skipped': return [r.reason];
      default: return ['MyAnimeList update failed: ' + (r.reason || r.state), 'bad'];
    }
  }
  const say = (r) => { const [t, k] = describe(r); toast(t, k); };

  // ---------- context chips ----------
  function renderCtx() {
    const i = S.info || {};
    S.els.series.value = i.title || '';
    S.els.ep.value = i.episode || '';
    fill(S.els.ctx, 
      i.title ? h('span', { class: 'chip' }, i.title) : h('span', { class: 'muted' }, 'Detecting series…'),
      i.episode && h('span', { class: 'chip' }, 'Episode ' + i.episode),
      i.season && h('span', { class: 'chip' }, 'Season ' + i.season),
      h('button', { class: 'link', type: 'button', onclick: () => { S.els.edit.hidden = !S.els.edit.hidden; if (!S.els.edit.hidden) S.els.series.focus(); } }, 'Wrong series or episode?'));
  }

  // ---------- MAL card ----------
  // Stale-while-revalidate: show the locally cached copy immediately (even if outdated),
  // then refresh from the network and update the view if anything changed.
  async function swr(msg, apply, onMiss) {
    let shown = false;
    if (!msg.fresh) {
      let p = null;
      try { p = await send({ ...msg, peek: true }); } catch (e) { /* no cached copy */ }
      if (p && p.cached) {
        try { apply(p.data); shown = true; }
        catch (e) { console.error('[crr] rendering cached data failed', msg.type, e); }
      }
    }
    if (!shown && onMiss) onMiss();
    let data;
    try { data = await send(msg); }
    catch (e) { if (!shown) throw e; return; } // keep showing the cached copy if the network fails
    apply(data); // a render error must surface (caller shows it), never leave the loading state up silently
  }

  // Same shimmer placeholder style as the comments, shaped like the MAL card.
  function malSkeleton() {
    fill(S.els.mal,
      h('div', { class: 'sk', style: 'width:64px;height:92px;border-radius:4px;flex:none' }),
      h('div', { class: 'sk-col', style: 'flex:1;min-width:0' },
        h('div', { class: 'sk sk-line', style: 'width:45%' }), h('div', { class: 'sk sk-line' }), h('div', { class: 'sk sk-line', style: 'width:65%' })));
  }

  async function loadMal(fresh) {
    const gen = S.gen, el = S.els.mal;
    if (!S.info || !S.info.title) { malSkeleton(); return; }
    let sig = '';
    try {
      await swr({ type: 'mal-lookup', info: S.info, fresh: fresh === true },
        (r) => {
          if (gen !== S.gen) return;
          const s = JSON.stringify(r);
          if (s === sig) return;
          renderMal(r); sig = s; S.malShown = true; // only mark as shown once it actually rendered
        },
        () => { if (!S.malShown) malSkeleton(); });
    } catch (e) {
      console.error('[crr] MAL card failed', e);
      if (gen === S.gen) fill(el, h('span', { class: 'chip mal' }, 'MAL'), h('span', { class: 'err' }, e.message),
        h('button', { class: 'btn quiet', type: 'button', onclick: () => loadMal(true) }, 'Retry'));
    }
  }

  function renderMal(r) {
    const el = S.els.mal;
    const tag = h('span', { class: 'chip mal' }, 'MAL');
    const row = (...k) => fill(el, h('div', { class: 'state-row' }, tag, ...k));
    if (r.state === 'unconfigured' || r.state === 'disconnected') {
      row(h('span', { class: 'muted' }, r.state === 'unconfigured' ? 'Track episodes and rate this series on MyAnimeList.' : 'Connect MyAnimeList to track episodes and rate this series.'),
        h('span', { style: 'flex:1' }), h('button', { class: 'btn', type: 'button', onclick: () => send({ type: 'open-options' }) }, 'Set up'));
      return;
    }
    if (r.state === 'nomatch') {
      S.malNoMatch = true;
      row(h('span', { class: 'muted' }, 'No MyAnimeList match found.'), h('span', { style: 'flex:1' }),
        h('button', { class: 'btn', type: 'button', onclick: () => showPicker(S.els.mal) }, 'Find manually'));
      tryLinkMatch();
      return;
    }

    S.malNoMatch = false;
    const m = r.mapping, st = r.status;
    const watched = st ? st.num_episodes_watched : 0;
    const total = m.numEpisodes || 0;
    const pct = total ? Math.min(100, (watched / total) * 100) : 0;
    const label = st ? st.status.replace(/_/g, ' ') : 'not on your list';

    // star rating (1–10); click the current score again to clear it
    const RATING = ['', 'Appalling', 'Horrible', 'Very Bad', 'Bad', 'Average', 'Fine', 'Good', 'Very Good', 'Great', 'Masterpiece'];
    const cur = st ? st.score || 0 : 0;
    const lbl = h('div', { class: 'rate-lbl' });
    const showLbl = (n) => { lbl.textContent = n ? `${n}/10 · ${RATING[n]}` : 'Rate this series'; };
    const stars = h('div', { class: 'stars', role: 'group', 'aria-label': 'Your rating' });
    const paint = (n) => [...stars.children].forEach((b, i) => b.classList.toggle('on', i < n));
    for (let i = 1; i <= 10; i++) {
      stars.append(h('button', {
        type: 'button', title: `${i} — ${RATING[i]}`, 'aria-label': `Rate ${i} out of 10`,
        onmouseenter: () => { paint(i); showLbl(i); }, onfocus: () => { paint(i); showLbl(i); },
        onclick: async () => {
          const next = i === cur ? 0 : i;
          stars.style.opacity = '.5';
          try { say(await send({ type: 'mal-rate', info: S.info, score: next })); } catch (e) { toast(e.message, 'bad'); }
          loadMal();
        },
      }, icon('star', 17)));
    }
    stars.addEventListener('mouseleave', () => { paint(cur); showLbl(cur); });
    stars.addEventListener('focusout', () => { paint(cur); showLbl(cur); });
    paint(cur); showLbl(cur);

    const epNo = S.info.episode;
    const alreadyDone = st && epNo && watched >= epNo + (m.offset || 0);
    const markBtn = h('button', { class: 'btn primary', type: 'button', disabled: !epNo || alreadyDone, onclick: async () => {
      markBtn.disabled = true;
      try { say(await send({ type: 'mal-update', info: S.info })); } catch (e) { toast(e.message, 'bad'); }
      loadMal();
    } }, alreadyDone ? `Ep ${epNo} ✓ watched` : epNo ? `Mark ep ${epNo} watched` : 'Mark watched');

    const extra = h('div', { class: 'mal-extra', hidden: true });
    const offset = h('input', { class: 'n', type: 'number', value: String(m.offset || 0), style: 'width:76px', 'aria-label': 'Episode offset' });
    const manage = h('button', { class: 'btn quiet', type: 'button', 'aria-expanded': 'false', onclick: () => {
      extra.hidden = !extra.hidden; manage.setAttribute('aria-expanded', String(!extra.hidden));
    } }, 'Manage');
    extra.append(
      h('div', { class: 'field' }, h('label', {}, 'Episode offset'), offset,
        h('button', { class: 'btn quiet', type: 'button', onclick: async () => {
          await send({ type: 'mal-set-mapping', info: S.info, malId: m.malId, title: m.title, offset: parseInt(offset.value, 10) || 0 });
          toast('Offset saved.', 'ok'); loadMal();
        } }, 'Save'),
        h('span', { class: 'muted' }, 'MAL episode = Crunchyroll episode + offset (for seasons that restart numbering).')),
      h('div', { class: 'field' }, h('label', {}, 'Wrong anime?'), h('button', { class: 'btn quiet', type: 'button', onclick: () => {
        showPicker(extra);
      } }, 'Change match')));

    fill(el, 
      m.picture ? h('img', { class: 'poster', src: m.picture, alt: '' }) : null,
      h('div', { class: 'mal-main' },
        h('div', { class: 'mal-title' }, h('span', { class: 'chip mal' }, 'MAL'),
          h('a', { href: 'https://myanimelist.net/anime/' + m.malId, target: '_blank', rel: 'noopener' }, m.title),
          st && h('span', { class: 'chip' + (st.status === 'completed' ? ' ok' : '') }, label),
          !m.confirmed && h('span', { class: 'chip warn', title: 'Matched automatically — use Manage → Change match if wrong' }, 'auto-matched')),
        total ? h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': watched, 'aria-valuemax': total }, h('i', { style: `width:${pct}%` })) : null,
        h('div', { class: 'muted' }, st ? `${watched} / ${total || '?'} episodes watched` : 'Not on your list yet — marking an episode adds it.')),
      h('div', { class: 'mal-side' }, h('div', {}, stars, lbl), h('div', { class: 'actions' }, manage, markBtn)),
      extra);
  }

  // Only one picker at a time: pressing the button again closes/replaces it instead of stacking another.
  function showPicker(parent) {
    const had = S.picker && S.picker.parentNode === parent;
    if (S.picker) { S.picker.remove(); S.picker = null; }
    if (had) return;
    S.picker = pickerEl();
    parent.append(S.picker);
    const i = $('input', S.picker);
    if (i) i.focus();
  }

  // When Reddit loaded but MAL search found nothing, use the myanimelist.net/anime/<id> link in the post.
  async function tryLinkMatch() {
    const t = S.thread, r = S.posts;
    if (!S.malNoMatch || !t || !r || !S.info) return;
    const p = t.post;
    if (!r.exact.some((x) => x.id === p.id)) return; // only trust the episode thread for this series
    S.linkTried = S.linkTried || new Set();
    const k = (S.info.seriesId || S.info.title) + '|' + p.id;
    if (S.linkTried.has(k)) return;
    S.linkTried.add(k);
    const m = /https?:\/\/(?:www\.)?myanimelist\.net\/anime\/\d+/i.exec(p.html || '');
    if (!m) return;
    try {
      const res = await send({ type: 'mal-link-match', info: S.info, url: m[0] });
      if (res && res.ok) { toast('Matched MyAnimeList from the link in the Reddit post.', 'ok'); loadMal(true); }
    } catch (e) { /* fall back to manual search */ }
  }

  function pickerEl() {
    const input = h('input', { class: 't', value: S.info.title, placeholder: 'Title, or paste a myanimelist.net/anime/… link', style: 'flex:1;min-width:180px', 'aria-label': 'Search MyAnimeList by title or link' });
    const list = h('ul', { class: 'cands' });
    const wrap = h('div', {}, h('div', { class: 'field' }, input, h('button', { class: 'btn', type: 'button', onclick: run }, 'Search MAL')), list);
    async function run() {
      fill(list, h('li', { class: 'muted' }, 'Searching…'));
      try {
        const { results } = await send({ type: 'mal-search', q: input.value, info: S.info });
        fill(list, ...(results.length ? results.map((c) => {
          const pick = async () => { await send({ type: 'mal-set-mapping', info: S.info, malId: c.id, title: c.title, offset: 0 }); toast('Match saved.', 'ok'); loadMal(); };
          return h('li', { tabindex: '0', role: 'button', onclick: pick, onkeydown: (e) => { if (e.key === 'Enter') pick(); } },
            c.picture ? h('img', { src: c.picture, alt: '' }) : h('span', { class: 'poster', style: 'width:32px;height:46px' }),
            h('span', {}, c.title, h('br'), h('span', { class: 'muted' }, `${(c.mediaType || '').toUpperCase()} ${c.year || ''} · ${c.numEpisodes || '?'} eps`)));
        }) : [h('li', { class: 'muted' }, 'No results')]));
      } catch (e) { fill(list, h('li', { class: 'err' }, e.message)); }
    }
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    run();
    return wrap;
  }

  // ---------- thread discovery ----------
  async function loadThreads(fresh) {
    const gen = S.gen, { eps, epsNote, post, comments, tools } = S.els;
    post.hidden = true; fill(tools, ); fill(epsNote, ); fill(eps, );
    if (!S.info || !S.info.title) {
      emptyState(comments, 'Series not detected', 'Type the series title and episode above (use “Wrong series or episode?”).');
      return;
    }
    let sig = '', picked = null;
    const apply = (r) => {
      if (gen !== S.gen) return;
      const s = JSON.stringify([r.bestId, r.exact.map((p) => [p.id, p.numComments]), r.otherEps.map((p) => p.id), r.other.map((p) => p.id)]);
      if (s === sig) return;
      sig = s;
      S.posts = r;
      const first = r.bestId || (r.exact[0] || r.otherEps[0] || r.other[0] || {}).id;
      if (!first) {
        fill(comments, );
        emptyState(comments, 'No discussion found', `Nothing on r/anime matched “${S.info.title}”${S.info.episode ? ' episode ' + S.info.episode : ''}. The episode thread may not be up yet — or fix the title above.`, 'Search again', () => loadThreads(true));
      } else if (picked === first) {
        S.cur = allPosts().find((p) => p.id === first) || S.cur; // same thread is already showing: only refresh the picker
        renderNavigator();
      } else {
        picked = first;
        pickPost(first, fresh === true);
      }
    };
    try {
      await swr({ type: 'find-threads', title: S.info.title, episode: S.info.episode, season: S.info.season, fresh: fresh === true },
        apply, () => skeleton(comments, 3));
    } catch (e) {
      if (gen !== S.gen) return;
      fill(comments, );
      emptyState(comments, 'Couldn’t load discussion', e.message, 'Try again', () => loadThreads(true));
    }
  }

  function allPosts() { const r = S.posts; return [...r.exact, ...r.otherEps, ...r.other]; }

  function pickPost(id, fresh) {
    S.cur = allPosts().find((p) => p.id === id) || null;
    renderNavigator();
    loadThread(id, fresh === true);
  }

  function renderNavigator() {
    const r = S.posts, cur = S.cur;
    const eps = [...r.exact, ...r.otherEps].filter((p) => p.ep != null);
    const sameSeason = cur ? eps.filter((p) => p.season === cur.season).sort((a, b) => a.ep - b.ep) : [];
    const idx = cur ? sameSeason.findIndex((p) => p.id === cur.id) : -1;
    const prev = idx > 0 ? sameSeason[idx - 1] : null;
    const next = idx >= 0 && idx < sameSeason.length - 1 ? sameSeason[idx + 1] : null;

    const opt = (p) => h('option', { value: p.id, selected: cur && p.id === cur.id }, `${p.ep != null ? 'Ep ' + p.ep + ' · ' : ''}${p.title} (${fmt(p.numComments)})`);
    const group = (label, arr) => arr.length ? h('optgroup', { label }, arr.map(opt)) : null;
    const sel = h('select', { 'aria-label': 'Choose a thread', onchange: () => pickPost(sel.value) },
      group(`Episode ${S.info.episode || ''} discussion`, r.exact),
      group('Other episodes', r.otherEps),
      group('Other posts', r.other));

    fill(S.els.eps, 
      iconBtn('prev', prev ? `Episode ${prev.ep} discussion` : 'No earlier thread', () => pickPost(prev.id)),
      sel,
      iconBtn('next', next ? `Episode ${next.ep} discussion` : 'No later thread', () => pickPost(next.id)));
    S.els.eps.children[0].disabled = !prev;
    S.els.eps.children[2].disabled = !next;

    const later = cur && cur.ep != null && S.info.episode && cur.ep > S.info.episode;
    fill(S.els.epsNote, 
      later && h('span', { class: 'chip warn' }, '⚠ Later episode — comments may contain spoilers')
    );
  }

  // ---------- thread ----------
  async function loadThread(id, fresh) {
    const gen = ++S.threadGen, { post, tools, comments } = S.els;
    post.hidden = false;
    let sig = '';
    const apply = (t) => {
      if (gen !== S.threadGen) return;
      const same = !!S.thread && S.thread.post.id === t.post.id;
      const s = t.post.numComments + '|' + JSON.stringify(t.comments.map((c) => (c.kind === 'c' ? c.id + ':' + c.replies.length : 'm')));
      const changed = s !== sig;
      sig = s;
      S.thread = t;
      tryLinkMatch();
      if (!changed) return; // identical structure: keep the view (and any collapsed/expanded state) as is
      if (!same) S.visible = PAGE;
      renderThread();
    };
    const miss = () => {
      fill(post, h('div', { class: 'sk sk-line', style: 'width:60%;height:20px' }), h('div', { class: 'sk sk-line', style: 'width:35%' }));
      fill(tools, ); skeleton(comments, 4);
    };
    try {
      await swr({ type: 'get-thread', id, sort: S.sort, fresh: fresh === true }, apply, miss);
    } catch (e) {
      if (gen !== S.threadGen) return;
      post.hidden = true; fill(comments, );
      emptyState(comments, 'Couldn’t load this thread', e.message, 'Try again', () => loadThread(id, true));
    }
  }

  function renderThread() {
    const { post, tools } = S.els;
    const t = S.thread, p = t.post;
    const link = 'https://www.reddit.com' + p.permalink;
    const st = h('div', { class: 'selftext' }, sanitize(p.html));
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
          S.sort = v; saveSetting({ commentSort: v }); loadThread(p.id);
        } }, l)));
    fill(tools, 
      S.mode === 'sidebar' && h('div', { class: 'thread-name' }, S.cur && S.cur.ep != null ? `Episode ${S.cur.ep} discussion` : p.title),
      h('span', { class: 'count' }, `${fmt(p.numComments)} comments`), seg, h('span', { class: 'spacer' }),
      h('a', { href: link, target: '_blank', rel: 'noopener', class: 'muted' }, 'Open on Reddit ↗'));
    renderComments();
  }

  function renderComments() {
    const { comments } = S.els, t = S.thread, p = t.post;
    if (!t.comments.length) { emptyState(comments, 'No comments yet', 'Be the first to post on Reddit.'); return; }
    const shown = t.comments.slice(0, S.visible);
    fill(comments, ...shown.map((c) => commentEl(c, 0, p)));
    const left = t.comments.length - shown.length;
    if (left > 0) {
      comments.append(h('div', { class: 'show-more' }, h('button', { class: 'btn', type: 'button', onclick: () => { S.visible += PAGE; renderComments(); } },
        `Show ${Math.min(PAGE, left)} more of ${left} remaining`)));
    }
  }

  const hue = (s) => { let x = 0; for (const ch of s) x = (x * 31 + ch.charCodeAt(0)) % 360; return x; };
  const countKids = (c) => c.replies.reduce((n, r) => n + (r.kind === 'more' ? r.count || 0 : 1 + countKids(r)), 0);

  function commentEl(c, depth, post) {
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
    function toggle() {
      const col = wrap.classList.toggle('col');
      head.setAttribute('aria-expanded', String(!col));
    }
    const av = h('div', { class: 'av', style: `background:hsl(${hue(c.author)} 55% 62%)`, 'aria-hidden': 'true' }, (c.author || '?')[0].toUpperCase());
    wrap.append(av, h('div', { class: 'cmain' }, head, h('div', { class: 'cbody-wrap' }, h('div', { class: 'cbody' }, sanitize(c.html)))));
    if (c.replies.length) {
      const rail = h('button', { class: 'rail', type: 'button', 'aria-label': 'Collapse thread', title: 'Collapse thread', onclick: toggle });
      wrap.append(h('div', { class: 'kids' }, rail, c.replies.map((r) => commentEl(r, depth + 1, post))));
    }
    return wrap;
  }

  function moreEl(m, post) {
    const wrap = h('div', { class: 'more' });
    if (!m.children.length) {
      const pid = (m.parentId || '').replace(/^t\d_/, '');
      wrap.append(h('a', { href: `https://www.reddit.com${post.permalink}${pid}/`, target: '_blank', rel: 'noopener', class: 'muted' }, 'Continue this thread on Reddit ↗'));
      return wrap;
    }
    const n = m.count || m.children.length;
    const btn = h('button', { class: 'btn quiet', type: 'button' }, `Load ${n} more ${n === 1 ? 'reply' : 'replies'}`);
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = 'Loading…';
      try {
        const r = await send({ type: 'more-children', linkId: post.id, children: m.children, sort: S.sort, parentId: m.parentId, source: S.thread && S.thread.source });
        const parentC = wrap.closest('.c');
        const depth = parentC ? parseInt(parentC.className.match(/\bd(\d)/)[1], 10) + 1 : 0;
        const frag = document.createDocumentFragment();
        r.nodes.forEach((x) => frag.append(commentEl(x, depth, post)));
        if (r.remaining.length) frag.append(moreEl({ ...m, children: r.remaining, count: r.remaining.length }, post));
        wrap.replaceWith(frag);
      } catch (e) { btn.disabled = false; btn.textContent = e.message + ' — retry'; }
    });
    wrap.append(btn);
    return wrap;
  }


    async function refresh() {
      if (opts.getInfo) {
        try { const i = await opts.getInfo(); if (i && i.title) S.info = { ...i }; } catch (e) { /* keep old info */ }
      }
      reloadAll(true);
    }

    function reloadAll(fresh) {
      S.gen++;
      S.malShown = false;
      S.els.refresh.classList.add('spin');
      setTimeout(() => S.els.refresh.classList.remove('spin'), 900);
      renderCtx();
      loadMal(fresh === true);
      loadThreads(fresh === true);
    }

    browser.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'mal-changed' && S.info && S.info.title) loadMal();
    });

    buildPanel();
    skeleton(S.els.comments, 2);
    renderCtx();
    const ready = (async () => {
      try { S.settings = (await browser.storage.local.get('settings')).settings || {}; } catch (e) { /* defaults */ }
      S.sort = ['top', 'new', 'old', 'controversial'].includes(S.settings.commentSort) ? S.settings.commentSort : 'top';
      if (S.mode === 'inline' && S.settings.startCollapsed) { S.els.body.hidden = true; S.els.toggle.setAttribute('aria-expanded', 'false'); }
    })();

    return {
      host: S.host,
      ready,
      info: () => S.info,
      load: (info) => { S.info = info || { title: '', episode: null, season: null, seriesId: null }; reloadAll(); },
      reload: reloadAll,
      say,
      refreshMal: () => loadMal(),
      show: () => { S.host.style.display = 'block'; },
      hide: () => { S.host.style.display = 'none'; },
    };
  }

  return create;
})();

// Pushes the page sideways to make room for the 440px sidebar (instead of overlaying it). CSS only, no observers.
//
//  mode 'page' (top frame): <html> is narrowed and made a transformed box, which makes position:fixed
//    elements (the site header...) lay out against that narrower box instead of the full viewport.
//    The <body> becomes the scroll container so those fixed elements stay put while the page scrolls.
//
//  mode 'player' (player iframe, fullscreen): the same <html> trick, plus - if an element inside the
//    frame is the fullscreen element (it is rendered in the top layer and ignores <html> sizing) -
//    right padding on that element.
const crrSetPush = (() => {
  const W = 440;
  let pushed = false, fsEl = null, savedScroll = 0;
  const HTML_PROPS = ['width', 'height', 'transform', 'overflow'];
  const BODY_PROPS = ['height', 'overflow-y', 'overflow-x'];

  return (on, mode) => {
    const apply = !!on && window.innerWidth >= 760; // too narrow to push: the sidebar simply overlays
    if (apply === pushed) return;
    pushed = apply;
    const de = document.documentElement, body = document.body;
    if (apply) {
      fsEl = mode === 'player' ? document.fullscreenElement : null;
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
})();

// While <html> is pushed it is the containing block for fixed elements, so a fixed sidebar with right:0
// would sit inside the narrowed area. Measure and anchor it to the real right edge of the window.
// (The host must be displayed when this runs.)
const crrAnchorRight = (host) => {
  host.style.right = '0px';
  const gap = Math.round(window.innerWidth - host.getBoundingClientRect().right);
  if (gap > 2) host.style.right = -gap + 'px';
};

// Fullscreen: the player's own element (e.g. #player-container) is rendered in the browser's top layer, so
// resizing <html> has no effect on it. Instead shrink that element's direct children (the video layer and the
// controls layer are absolutely positioned at 100% x 100%) to make room for the sidebar.
const crrPushFullscreen = (() => {
  let el = null;
  const saved = [];
  const restore = () => {
    for (const [c, v, pri] of saved) { if (v) c.style.setProperty('width', v, pri); else c.style.removeProperty('width'); }
    saved.length = 0;
  };
  return (target) => {
    if (target === el) return;
    restore();
    el = target || null;
    if (el && window.innerWidth >= 760) {
      for (const c of el.children) {
        if (c.hasAttribute('data-crr') || !c.getBoundingClientRect().width) continue;
        saved.push([c, c.style.getPropertyValue('width'), c.style.getPropertyPriority('width')]);
        c.style.setProperty('width', 'calc(100% - 440px)', 'important');
      }
    }
    window.dispatchEvent(new Event('resize'));
    setTimeout(() => window.dispatchEvent(new Event('resize')), 260);
  };
})();
