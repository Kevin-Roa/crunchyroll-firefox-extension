(() => {
  // Toolbar popup: quick controls for the current episode, player, trackers and discussion panel.
  // Every control saves immediately through CRR_SETTINGS.save(); content scripts react via storage.onChanged.
  'use strict';
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const DEFAULT_ACCENT = '#f47521';
  const QUALITIES = [['auto', 'Auto'], ['max', 'Best'], ['2160', '2160p'], ['1080', '1080p'], ['720', '720p'], ['480', '480p'], ['360', '360p'], ['240', '240p']];
  const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
  const SORTS = [['top', 'Top'], ['new', 'New'], ['old', 'Old'], ['controversial', 'Controversial']];
  const PRESETS = [['', 'Crunchyroll orange', DEFAULT_ACCENT], ['#e5484d', 'Red'], ['#ec4899', 'Pink'], ['#a855f7', 'Purple'], ['#3b82f6', 'Blue'], ['#06b6d4', 'Cyan'], ['#22c55e', 'Green'], ['#eab308', 'Yellow']];
  const TRACKERS = { mal: { msg: 'mal', name: 'MyAnimeList', short: 'MAL', url: (id: number) => 'https://myanimelist.net/anime/' + id }, anilist: { msg: 'al', name: 'AniList', short: 'AL', url: (id: number) => 'https://anilist.co/anime/' + id } } as const;

  let S = { ...CRR_SETTINGS.DEFAULTS };
  let tabId: number | null = null;
  let info: EpisodeContext | null = null; // { title, episode, season, seriesId } of the active Crunchyroll tab
  let player: PlayerSnapshot | null = null; // { available, active, quality, rate }

  // ---------- helpers ----------
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, props?: DomProps, ...kids: (Node | string | null)[]) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (typeof v === 'function') e.addEventListener(k.slice(2), v as EventListener);
      else if (k === 'class') e.className = String(v);
      else if (k === 'text') e.textContent = String(v);
        else e.setAttribute(k, v === true ? '' : String(v));
    }
    for (const k of kids) if (k != null) e.append(k);
    return e;
  }
  const save = (patch: Partial<Settings>) => CRR_SETTINGS.save(patch) .catch((e: unknown) => console.error('save failed', e));
  const errOf = crrErrorText;

  const bg = crrRequest;
  async function toTab<K extends 'get-info' | 'player-state'>(msg: { type: K }): Promise<ExtensionReply<K> | null> { // top frame of the active tab; null when there's no content script there
    if (tabId == null) return null;
    try { return (await browser.tabs.sendMessage(tabId, msg, { frameId: 0 })) ?? null; } catch { return null; }
  }
  function debounce<T extends unknown[]>(fn: (...args: T) => void, ms: number) { let t: number; return (...a: T) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
  const lsGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };

  function applyAccent(hex: string) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '') || /^#?([0-9a-f]{6})$/i.exec(DEFAULT_ACCENT);
    if (!m) return;
    const n = parseInt(m[1], 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
    const lift = (c: number) => Math.round(c + (255 - c) * 0.18);
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const st = document.documentElement.style;
    st.setProperty('--accent', '#' + m[1]);
    st.setProperty('--accent-2', `rgb(${lift(r)}, ${lift(g)}, ${lift(b)})`);
    st.setProperty('--on-accent', lum > 0.42 ? '#000' : '#fff');
  }
  function rangeFill(input: HTMLInputElement) {
    const p = ((input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min))) * 100;
    input.style.setProperty('--p', p + '%');
  }

  // ---------- tabs ----------
  const TAB_IDS = ['now', 'player', 'tracking', 'discussion', 'appearance'];
  let selectedTab = 'player';
  function selectTab(name: string, focus = false) {
    if (!TAB_IDS.includes(name)) return;
    selectedTab = name;
    for (const t of TAB_IDS) {
      const on = t === name;
      const tab = $('tab-' + t);
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      $('panel-' + t).hidden = !on;
      if (on && focus) tab.focus();
    }
    $('main').scrollTop = 0;
    if (name !== 'now') lsSet('popupTab', name);
    if (name === 'player') refreshPlayer();
    if (name === 'tracking') refreshTrackers();
  }
  for (const t of TAB_IDS) {
    const tab = $('tab-' + t);
    tab.addEventListener('click', () => selectTab(t));
    tab.addEventListener('keydown', (e) => {
      const i = TAB_IDS.indexOf(t);
      let j: number | null = null;
      if (e.key === 'ArrowRight') j = (i + 1) % TAB_IDS.length;
      else if (e.key === 'ArrowLeft') j = (i - 1 + TAB_IDS.length) % TAB_IDS.length;
      else if (e.key === 'Home') j = 0;
      else if (e.key === 'End') j = TAB_IDS.length - 1;
      if (j != null) { e.preventDefault(); selectTab(TAB_IDS[j], true); }
    });
  }

  // ---------- radio groups ----------
  function buildRadios(container: HTMLElement, name: string, items: readonly (readonly string[])[], onPick: (value: string) => void) {
    container.replaceChildren(...items.map(([value, label, title]) => {
      const input = el('input', { type: 'radio', name, value });
      input.addEventListener('change', () => { if (input.checked) onPick(value); });
      return el('label', { title, 'data-value': value }, input, el('span', { text: label }));
    }));
  }
  function checkRadio(name: string, value: string | number) {
    for (const r of document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`)) r.checked = r.value === String(value);
  }

  buildRadios($('quality'), 'quality', QUALITIES, (v) => { save({ quality: v }); setTimeout(refreshPlayer, 900); });
  buildRadios($('ratePresets'), 'rate', RATES.map((r) => [String(r), r + '×', `${r}× speed`]), (v) => save({ playbackRate: Number(v) }));
  buildRadios($('commentSort'), 'commentSort', SORTS, (v) => save({ commentSort: v }));

  // ---------- simple bound controls ----------
  for (const input of document.querySelectorAll<HTMLInputElement>('input.switch[data-setting]')) {
    input.addEventListener('change', () => save({ [input.dataset.setting as keyof Settings]: input.checked }));
  }

  const rate = $<HTMLInputElement>('rateSlider');
  const showRate = (v: number) => { $('rateVal').textContent = (+v).toFixed(2).replace(/\.?0+$/, '') + '×'; rangeFill(rate); };
  const saveRate = debounce((v: number) => save({ playbackRate: v }), 150);
  rate.addEventListener('input', () => { const v = Math.round(rate.valueAsNumber * 100) / 100; showRate(v); checkRadio('rate', v); saveRate(v); });

  const thr = $<HTMLInputElement>('threshold');
  const saveThr = debounce((v: number) => save({ threshold: v }), 200);
  thr.addEventListener('input', () => { $('thresholdVal').textContent = thr.value + '%'; rangeFill(thr); saveThr(Number(thr.value)); });

  const sideW = $<HTMLInputElement>('sidebarWidth');
  const saveSideW = debounce((v: number) => save({ sidebarWidth: v }), 200);
  sideW.addEventListener('input', () => { $('sidebarWidthVal').textContent = sideW.value + 'px'; rangeFill(sideW); saveSideW(Number(sideW.value)); });

  const hotkey = $<HTMLInputElement>('hotkey');
  hotkey.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' || e.key === 'Escape' || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    if (e.key === 'Backspace' || e.key === 'Delete') { hotkey.value = ''; save({ hotkey: '' }); return; }
    if (e.key.length !== 1 || e.key === ' ') return;
    hotkey.value = e.key.toLowerCase();
    save({ hotkey: hotkey.value });
  });
  hotkey.addEventListener('input', () => { // paste / IME fallback
    const v = hotkey.value.trim().slice(0, 1).toLowerCase();
    hotkey.value = v;
    save({ hotkey: v });
  });

  // render all settings-backed controls (skips the control being dragged/typed in)
  function render() {
    const active = document.activeElement;
    applyAccent(S.themeColor);
    for (const input of document.querySelectorAll<HTMLInputElement>('input.switch[data-setting]')) input.checked = !!S[input.dataset.setting as keyof Settings];
    checkRadio('quality', S.quality);
    checkRadio('rate', Number(S.playbackRate));
    checkRadio('commentSort', S.commentSort);
    if (active !== rate) { rate.value = String(S.playbackRate); showRate(S.playbackRate); }
    if (active !== thr) { thr.value = String(S.threshold); $('thresholdVal').textContent = S.threshold + '%'; rangeFill(thr); }
    if (active !== hotkey) hotkey.value = S.hotkey || '';
    if (active !== sideW) { sideW.value = String(S.sidebarWidth); $('sidebarWidthVal').textContent = S.sidebarWidth + 'px'; rangeFill(sideW); }
    renderTheme();
    renderQuality();
  }

  // ---------- player ----------
  function renderQuality() {
    const avail = player?.available || [];
    const activeH = player && player.active != null ? Number(player.active) : null;
    for (const label of $('quality').querySelectorAll<HTMLLabelElement>(':scope > label')) {
      const v = label.dataset.value || '';
      const h = /^\d+$/.test(v) ? Number(v) : null;
      const na = !!(avail && avail.length && h != null && !avail.includes(h));
      label.classList.toggle('na', na);
      label.classList.toggle('live', h != null && h === activeH);
      label.title = na ? `${v}p isn't offered for this video` : h === activeH ? `Playing ${v}p` : '';
    }
    if (!player) {
      $('qualityNow').textContent = '';
      $('qualityHint').textContent = 'Applies to every episode. Open an episode to see which qualities it offers.';
      return;
    }
    $('qualityNow').textContent = activeH ? `Playing ${activeH}p` : '';
    const top = avail && avail.length ? Math.max(...avail) : null;
    const want = /^\d+$/.test(S.quality) ? Number(S.quality) : null;
    let hint = top ? `This video goes up to ${top}p.` : 'Waiting for the player to load its qualities.';
    if (want && top && !avail.includes(want)) hint += ` ${want}p isn't offered, so the closest lower one is used.`;
    $('qualityHint').textContent = hint;
  }
  const playerRefresh = CRR_STATE_MACHINES.latestOperation();
  async function refreshPlayer() {
    const operation = playerRefresh.begin();
    const r = await toTab({ type: 'player-state' });
    if (!playerRefresh.settle(operation, r ? 'ready' : 'unavailable')) return;
    player = r && Array.isArray(r.available) ? r : null;
    renderQuality();
  }

  // ---------- now playing ----------
  function trackerCard(key: Tracker, res: TrackerLookup | { state: 'error'; error: string }, combined = false, other: TrackerLookup | null = null) {
    const T = TRACKERS[key];
    const card = el('div', { class: 'tcard' });
    const flash = el('p', { class: 'flash', role: 'status' });
    const badge = combined ? null : el('span', { class: 'badge sm ' + key, 'aria-hidden': 'true', text: T.short });

    if (res.state !== 'ok') {
      const text = {
        unconfigured: `Connect ${T.name} to track your progress.`,
        disconnected: `Connect ${T.name} to track your progress.`,
        nomatch: `No ${T.name} match found. Pick the anime in the discussion panel.`,
        error: res.state === 'error' ? res.error : '',
      }[res.state] || `${T.name} is unavailable right now.`;
      const sub = el('span', { class: 't-sub', text });
      card.append(el('div', { class: 't-top' }, badge, el('div', { class: 't-name' }, el('b', { text: T.name }), sub)));
      if (res.state === 'unconfigured' || res.state === 'disconnected') {
        card.append(el('button', { class: 'btn sm block quiet', type: 'button', text: 'Set up in Tracking', onclick: () => selectTab('tracking', true) }));
      }
      return card;
    }

    const m = res.mapping;
    const st = res.status || null;
    const id = m.malId ?? m.alId;
    const total = m.numEpisodes || 0;
    const watched = st ? (st.num_episodes_watched ?? st.progress ?? 0) : 0;
    const score = st && st.score ? st.score : 0;
    const status = st && st.status ? String(st.status).replace(/_/g, ' ').toLowerCase() : 'not on your list';

    const title = id ? el('a', { href: T.url(id), target: '_blank', rel: 'noopener', text: m.title || T.name, title: m.title || '' }) : el('b', { text: m.title || T.name });
    card.append(el('div', { class: 't-top' }, badge, el('div', { class: 't-name' }, title, el('span', { class: 't-sub', text: status.charAt(0).toUpperCase() + status.slice(1) }))));
    const bar = el('i');
    bar.style.width = total ? Math.min(100, (watched / total) * 100) + '%' : (watched ? '100%' : '0');
    card.append(el('div', { class: 'progress', role: 'progressbar', 'aria-label': `${T.name} progress`, 'aria-valuemin': '0', 'aria-valuemax': String(total || watched || 1), 'aria-valuenow': String(watched) }, bar));
    const eps = el('span', {}, el('b', { text: String(watched) }), ` / ${total || '?'} episodes`);
    card.append(el('div', { class: 't-meta' }, eps, el('span', { text: score ? `Score ${score}` : 'Not rated' })));

    const context = info;
    const ep = context?.episode;
    if (ep && context) {
      const done = (r: TrackerLookup | null) => { if (r?.state !== 'ok') return false; const st = r.status; return (st?.num_episodes_watched ?? st?.progress ?? 0) >= ep + (r.mapping?.offset || 0); };
      const watchedHere = done(res) && (!combined || done(other));
      const btn = el('button', { class: 'btn primary block', type: 'button', disabled: watchedHere, text: watchedHere ? `Episode ${ep} watched` : `Mark episode ${ep} watched` });
      let updatePhase = watchedHere ? 'watched' : 'idle';
      btn.addEventListener('click', async () => {
        if (updatePhase !== 'idle') return;
        updatePhase = 'saving';
        btn.disabled = true;
        flash.className = 'flash';
        flash.textContent = 'Updating…';
        try {
          const update = (tracker: Tracker) => bg({ type: tracker === 'mal' ? 'mal-update' : 'al-update', info: context });
          const r: TrackerResult = combined ? {
            state: 'multi',
            results: await Promise.all((['mal', 'anilist'] as const).map(tracker =>
              update(tracker).catch((e: unknown) => ({ tracker, state: 'error', reason: errOf(e) })))),
          } : await update(key);
          if (!r || !r.state) throw new Error(`${T.name} didn't answer. Try again.`);
          if (r.state === 'multi') { const ok = (r.results || []).every(x => x.state === 'updated' || x.state === 'uptodate'); flash.className = 'flash ' + (ok ? 'ok' : 'err'); flash.textContent = ok ? 'MyAnimeList and AniList are up to date.' : (r.results || []).map(x => `${TRACKERS[x.tracker || key].name}: ${x.reason || x.state}`).join('; '); }
          else if (r.state === 'updated') { flash.className = 'flash ok'; flash.textContent = `Updated: episode ${r.episode}${r.total ? ' / ' + r.total : ''}.`; }
          else if (r.state === 'uptodate') { flash.className = 'flash ok'; flash.textContent = 'Already up to date.'; }
          else { flash.className = 'flash err'; flash.textContent = r.reason || `Not updated (${r.state}).`; }
          updatePhase = 'settled';
          setTimeout(refreshNowTrackers, 600);
        } catch (e) {
          flash.className = 'flash err';
          flash.textContent = errOf(e);
          updatePhase = 'idle';
          btn.disabled = false;
        }
      });
      card.append(btn);
    }
    card.append(flash);
    return card;
  }

  const trackerRefresh = CRR_STATE_MACHINES.latestOperation();
  async function refreshNowTrackers() {
    if (!info) return;
    const operation = trackerRefresh.begin();
    const box = $('npTrackers');
    const context = info;
    const results = await Promise.all((Object.keys(TRACKERS) as Tracker[]).map(async (key): Promise<[Tracker, TrackerLookup | { state: 'error'; error: string }]> => {
      try {
        const r = await bg({ type: key === 'mal' ? 'mal-lookup' : 'al-lookup', info: context });
        return [key, r];
      } catch (e) { return [key, { state: 'error', error: errOf(e) }]; }
    }));
    if (!trackerRefresh.settle(operation, 'ready')) return;
    const both = results[0][1].state === 'ok' && results[1][1].state === 'ok';
    if (both && !S.splitTrackerCards) { box.replaceChildren(trackerCard('mal', results[0][1], true, results[1][1] as TrackerLookup)); return; }
    const cards = results.filter(Boolean)
      // hide trackers the user never set up, unless none are set up at all
      .filter(([key, r], _, all) => r.state !== 'unconfigured' || all.every(([, x]) => x.state === 'unconfigured') && key === 'mal')
      .map(([key, r]) => trackerCard(key, r));
    box.replaceChildren(...cards);
  }

  function renderNow() {
    const on = !!info;
    $('npEmpty').hidden = on;
    $('npBox').hidden = !on;
    const tab = $('tab-now');
    tab.querySelector('.dot')?.remove();
    if (!info) return;
    tab.append(el('span', { class: 'dot', 'aria-hidden': 'true' }));
    $('npTitle').textContent = info.title || 'Unknown series';
    const parts: string[] = [];
    if (info.season && info.season > 1) parts.push('Season ' + info.season);
    if (info.episode) parts.push('Episode ' + info.episode);
    $('npEp').textContent = parts.join(' · ') || 'Episode not detected';
    $('subtitle').textContent = info.title ? `Watching ${info.title}` : $('subtitle').textContent;
  }

  $<HTMLInputElement>('sidebarOpen').addEventListener('change', (e) => { browser.storage.local.set({ sidebarOpen: (e.currentTarget as HTMLInputElement).checked }).catch(() => {}); });

  // ---------- tracking ----------
  const accountRefresh = CRR_STATE_MACHINES.latestOperation();
  async function refreshTrackers() {
    const operation = accountRefresh.begin();
    let st: TrackerAccounts | null = null;
    try { st = await crrRequest({ type: 'tracker-status' }); } catch { st = null; }
    if (!accountRefresh.settle(operation, st ? 'ready' : 'unavailable')) return;
    for (const key of (Object.keys(TRACKERS) as Tracker[])) {
      const row = document.querySelector(`.acct[data-tracker="${key}"]`);
      const s = (st && st[key]) || null;
      const configured = s ? !!s.configured : !!(key === 'mal' ? S.clientId : S.anilistClientId);
      const connected = !!(s && s.connected);
      if (!row) continue;
      const status = row.querySelector('[data-role=status]');
      const btn = row.querySelector<HTMLButtonElement>('[data-role=btn]');
      if (!status?.firstElementChild || !btn) continue;
      status.className = 'status' + (connected ? ' on' : configured ? '' : ' warn');
      status.firstElementChild!.textContent = !s && st !== null && configured ? 'Status unavailable'
        : connected ? (s.user ? `Connected as ${s.user}` : 'Connected')
        : configured ? 'Not connected' : 'Needs a client ID';
      btn.disabled = activeAccountActions.has(key);
      btn.textContent = connected ? 'Disconnect' : configured ? 'Connect' : 'Set up';
      btn.className = 'btn sm' + (connected ? ' quiet' : '');
      btn.onclick = () => trackerAction(key, connected ? 'logout' : configured ? 'login' : 'setup', btn);
    }
  }

  const activeAccountActions = new Map<Tracker, 'connecting' | 'disconnecting'>();
  async function trackerAction(key: Tracker, action: 'login' | 'logout' | 'setup', btn: HTMLButtonElement) {
    if (activeAccountActions.has(key)) return;
    const flash = $('trackFlash');
    const name = TRACKERS[key].name;
    if (action === 'setup') { browser.runtime.openOptionsPage(); window.close(); return; }
    activeAccountActions.set(key, action === 'login' ? 'connecting' : 'disconnecting');
    btn.disabled = true;
    flash.className = 'flash';
    flash.textContent = action === 'login' ? `Opening ${name} sign-in…` : `Disconnecting ${name}…`;
    try {
      const r = await bg({ type: action === 'login' ? 'tracker-login' : 'tracker-logout', tracker: key });
      if (action === 'login' && !(r && r.ok)) throw new Error(`${name} sign-in isn't available yet.`);
      flash.className = 'flash ok';
      flash.textContent = action === 'login' ? `Connected to ${name}.` : `Disconnected from ${name}.`;
    } catch (e) {
      flash.className = 'flash err';
      flash.textContent = errOf(e);
    }
    activeAccountActions.delete(key);
    await refreshTrackers();
    if (info) refreshNowTrackers();
  }

  // ---------- theme ----------
  const custom = el('input', { type: 'color', 'aria-label': 'Custom color' });
  custom.addEventListener('input', debounce(() => save({ themeColor: custom.value }), 120));
  $('swatches').replaceChildren(
    ...PRESETS.map(([value, label, show]) => {
      const b = el('button', { class: 'swatch', type: 'button', role: 'radio', 'aria-label': label, title: label, 'data-value': value });
      b.style.setProperty('--c', show || value);
      b.addEventListener('click', () => save({ themeColor: value }));
      return b;
    }),
    el('label', { class: 'swatch custom', title: 'Custom color…' }, custom),
  );
  $('swatches').addEventListener('keydown', (e) => { // arrow keys move between swatches
    const items = [...$('swatches').querySelectorAll<HTMLElement>('.swatch:not(.custom), input[type=color]')];
    const i = items.findIndex((item) => item === document.activeElement);
    if (i < 0 || !['ArrowRight', 'ArrowLeft'].includes(e.key)) return;
    e.preventDefault();
    items[(i + (e.key === 'ArrowRight' ? 1 : items.length - 1)) % items.length].focus();
  });
  function renderTheme() {
    const cur = (S.themeColor || '').toLowerCase();
    let matched = false;
    for (const b of $('swatches').querySelectorAll<HTMLButtonElement>('.swatch[data-value]')) {
      const on = (b.dataset.value || '').toLowerCase() === cur;
      matched ||= on;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    custom.parentElement?.classList.toggle('on', !matched);
    if (document.activeElement !== custom) custom.value = /^#[0-9a-f]{6}$/i.test(cur) ? cur : DEFAULT_ACCENT;
    if (!matched) $('swatches').querySelector<HTMLButtonElement>('.swatch[data-value=""]')!.tabIndex = 0;
    $('themeReset').hidden = !cur;
  }
  $('themeReset').addEventListener('click', () => save({ themeColor: '' }));

  // ---------- footer ----------
  const openOptions = () => { browser.runtime.openOptionsPage(); window.close(); };
  $('openOptions').addEventListener('click', openOptions);

  // ---------- start ----------
  CRR_SETTINGS.watch((s) => { S = s; render(); });
  browser.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.sidebarOpen) $<HTMLInputElement>('sidebarOpen').checked = !!ch.sidebarOpen.newValue;
    if (ch.trackerRevision && info) refreshNowTrackers();
  });

  (async () => {
    const last = lsGet('popupTab');
    selectTab(last && TAB_IDS.includes(last) && last !== 'now' ? last : 'player');
    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      tabId = tab?.id ?? null;
    } catch { tabId = null; }
    const r = await toTab({ type: 'get-info' });
    info = r && (r.title || r.episode) ? r : null;
    renderNow();
    if (info) {
      selectTab('now');
      browser.storage.local.get('sidebarOpen').then((x) => { $<HTMLInputElement>('sidebarOpen').checked = !!x.sidebarOpen; }).catch(() => {});
      refreshNowTrackers();
    }
    refreshPlayer();
    refreshTrackers();
    setInterval(() => { if (selectedTab === 'player') refreshPlayer(); }, 2000);
  })();
})();
