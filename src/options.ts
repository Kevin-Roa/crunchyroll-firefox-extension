(() => {
  // Settings page. Every control saves immediately (like the toolbar popup) through CRR_SETTINGS.save().
  // Tracker sign-in is owned by the background: this page only saves the client ID and sends
  // tracker-login / tracker-logout / tracker-status messages.
  'use strict';
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const DEFAULT_ACCENT = '#f47521';
  const QUALITIES = [['auto', 'Auto'], ['max', 'Best'], ['2160', '2160p'], ['1080', '1080p'], ['720', '720p'], ['480', '480p'], ['360', '360p'], ['240', '240p']];
  const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
  const SORTS = [['top', 'Top'], ['new', 'New'], ['old', 'Old'], ['controversial', 'Controversial']];
  const PRESETS = [['', 'Crunchyroll orange', DEFAULT_ACCENT], ['#e5484d', 'Red'], ['#ec4899', 'Pink'], ['#a855f7', 'Purple'], ['#3b82f6', 'Blue'], ['#06b6d4', 'Cyan'], ['#22c55e', 'Green'], ['#eab308', 'Yellow']];
  const TRACKERS = { mal: { name: 'MyAnimeList', idKey: 'clientId', input: 'clientId' }, anilist: { name: 'AniList', idKey: 'anilistClientId', input: 'anilistClientId' } } as const;
  const KEEP_ON_RESET = ['clientId', 'anilistClientId'] as const;
  const ENUMS: Record<string, string[]> = { quality: QUALITIES.map((q) => q[0]), commentSort: SORTS.map((s) => s[0]) };

  let S = { ...CRR_SETTINGS.DEFAULTS };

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
  const errOf = crrErrorText;
  function debounce<T extends unknown[]>(fn: (...args: T) => void, ms: number) { let t: number; return (...a: T) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

  const flashDisplay = CRR_STATE_MACHINES.timedDisplay();
  function flash(text: string, kind?: string) {
    flashDisplay.dismiss();
    const f = $('flash');
    f.textContent = text;
    f.className = 'flash' + (kind ? ' ' + kind : '');
    if (kind !== 'err') flashDisplay.show(() => { f.textContent = ''; }, 1800);
  }
  async function save(patch: Partial<Settings>, quiet = false) {
    try {
      S = await CRR_SETTINGS.save(patch);
      if (!quiet) flash('Saved', 'ok');
      return true;
    } catch (e) {
      flash('Could not save: ' + errOf(e), 'err');
      return false;
    }
  }
  const bg = crrRequest;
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
  function rangeFill(input: HTMLInputElement) { input.style.setProperty('--p', ((input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min))) * 100 + '%'); }

  // ---------- radio groups ----------
  function buildRadios(container: HTMLElement, name: string, items: readonly (readonly string[])[], onPick: (value: string) => void) {
    container.replaceChildren(...items.map(([value, label, title]) => {
      const input = el('input', { type: 'radio', name, value });
      input.addEventListener('change', () => { if (input.checked) onPick(value); });
      return el('label', { title }, input, el('span', { text: label }));
    }));
  }
  function checkRadio(name: string, value: string | number) {
    for (const r of document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`)) r.checked = r.value === String(value);
  }
  buildRadios($('quality'), 'quality', QUALITIES, (v) => save({ quality: v }));
  buildRadios($('ratePresets'), 'rate', RATES.map((r) => [String(r), r + '×', `${r}× speed`]), (v) => save({ playbackRate: Number(v) }));
  buildRadios($('commentSort'), 'commentSort', SORTS, (v) => save({ commentSort: v }));

  // ---------- bound controls ----------
  for (const input of document.querySelectorAll<HTMLInputElement>('input.switch[data-setting]')) {
    input.addEventListener('change', () => save({ [input.dataset.setting as keyof Settings]: input.checked }));
  }

  const rate = $<HTMLInputElement>('rateSlider');
  const showRate = (v: number) => { $('rateVal').textContent = (+v).toFixed(2).replace(/\.?0+$/, '') + '×'; rangeFill(rate); };
  const saveRate = debounce((v: number) => save({ playbackRate: v }), 200);
  rate.addEventListener('input', () => { const v = Math.round(rate.valueAsNumber * 100) / 100; showRate(v); checkRadio('rate', v); saveRate(v); });

  const thr = $<HTMLInputElement>('threshold');
  const saveThr = debounce((v: number) => save({ threshold: v }), 250);
  thr.addEventListener('input', () => { $('thresholdVal').textContent = thr.value + '%'; rangeFill(thr); saveThr(Number(thr.value)); });

  const hotkey = $<HTMLInputElement>('hotkey');
  hotkey.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' || e.key === 'Escape' || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    if (e.key === 'Backspace' || e.key === 'Delete') { hotkey.value = ''; save({ hotkey: '' }); return; }
    if (e.key.length !== 1 || e.key === ' ') return;
    hotkey.value = e.key.toLowerCase();
    save({ hotkey: hotkey.value });
  });
  hotkey.addEventListener('input', () => {
    const v = hotkey.value.trim().slice(0, 1).toLowerCase();
    hotkey.value = v;
    save({ hotkey: v });
  });

  for (const [, T] of Object.entries(TRACKERS)) {
    const input = $<HTMLInputElement>(T.input);
    const persist = () => { const v = input.value.trim(); if (v !== S[T.idKey]) save({ [T.idKey]: v }); };
    input.addEventListener('input', debounce(persist, 500));
    input.addEventListener('change', persist);
  }

  // ---------- theme ----------
  const color = $<HTMLInputElement>('themeColor');
  $('swatches').replaceChildren(...PRESETS.map(([value, label, show]) => {
    const b = el('button', { class: 'swatch', type: 'button', role: 'radio', 'aria-label': label, title: label, 'data-value': value });
    b.style.setProperty('--c', show || value);
    b.addEventListener('click', () => save({ themeColor: value }));
    return b;
  }));
  $('swatches').addEventListener('keydown', (e) => {
    const items = [...$('swatches').querySelectorAll<HTMLButtonElement>(':scope > button')];
    const i = items.findIndex((item) => item === document.activeElement);
    if (i < 0 || !['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const next = items[(i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length];
    next.focus();
    next.click();
  });
  color.addEventListener('input', debounce(() => save({ themeColor: color.value }), 150));
  $('themeReset').addEventListener('click', () => save({ themeColor: '' }));
  function renderTheme() {
    const cur = (S.themeColor || '').toLowerCase();
    let matched = false;
    for (const b of $('swatches').querySelectorAll<HTMLButtonElement>(':scope > button')) {
      const on = (b.dataset.value || '').toLowerCase() === cur;
      matched ||= on;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    if (!matched) $('swatches').querySelector('button')!.tabIndex = 0;
    if (document.activeElement !== color) color.value = /^#[0-9a-f]{6}$/i.test(cur) ? cur : DEFAULT_ACCENT;
    $('themeState').textContent = !cur ? 'Default orange' : matched ? '' : 'Custom color ' + cur;
    $<HTMLButtonElement>('themeReset').disabled = !cur;
  }

  // ---------- render settings ----------
  const sideW = $<HTMLInputElement>('sidebarWidth');
  const saveSideW = debounce((v: number) => save({ sidebarWidth: v }), 200);
  sideW.addEventListener('input', () => { $('sidebarWidthVal').textContent = sideW.value + 'px'; rangeFill(sideW); saveSideW(Number(sideW.value)); });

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
    for (const T of Object.values(TRACKERS)) if (active !== $<HTMLInputElement>(T.input)) $<HTMLInputElement>(T.input).value = S[T.idKey] || '';
    if (active !== sideW) { sideW.value = String(S.sidebarWidth); $('sidebarWidthVal').textContent = S.sidebarWidth + 'px'; rangeFill(sideW); }
    renderTheme();
  }

  // ---------- trackers ----------
  const accountRefresh = CRR_STATE_MACHINES.latestOperation();
  async function refreshTrackers() {
    const operation = accountRefresh.begin();
    let st: TrackerAccounts | null = null;
    try { st = await crrRequest({ type: 'tracker-status' }); } catch { st = null; }
    if (!accountRefresh.settle(operation, st ? 'ready' : 'unavailable')) return;
    for (const key of Object.keys(TRACKERS) as Tracker[]) {
      const T = TRACKERS[key];
    const box = document.querySelector(`.box[data-tracker="${key}"]`);
      const s = (st && st[key]) || null;
      const configured = s ? !!s.configured : !!S[T.idKey];
      const connected = !!(s && s.connected);
      if (!box) continue;
      const status = box.querySelector('[data-role=status]');
      if (!status?.firstElementChild) continue;
      status.className = 'status' + (connected ? ' on' : configured ? '' : ' warn');
      status.firstElementChild!.textContent = connected ? (s.user ? `Connected as ${s.user}` : 'Connected')
        : !s && st !== null && configured ? 'Status unavailable'
        : configured ? 'Not connected' : 'Needs a client ID';
      const connect = box.querySelector<HTMLButtonElement>('[data-role=connect]');
      if (connect) connect.textContent = connected ? 'Reconnect' : `Connect ${T.name}`;
      box.querySelector<HTMLButtonElement>('[data-role=connect]')?.classList.toggle('primary', !connected);
      const disconnect = box.querySelector<HTMLButtonElement>('[data-role=disconnect]');
      if (disconnect) disconnect.hidden = !connected;
    }
  }

  for (const key of Object.keys(TRACKERS) as Tracker[]) {
    const T = TRACKERS[key];
    const box = document.querySelector(`.box[data-tracker="${key}"]`);
    if (!box) continue;
    const msg = box.querySelector('[data-role=msg]');
    const say = (t: string, kind?: string) => { if (!msg) return; msg.textContent = t; msg.className = 'flash' + (kind ? ' ' + kind : ''); };
    const code = box.querySelector('[data-role=redirect]');
    if (!code) continue;
    try { code.textContent = browser.identity.getRedirectURL(); } catch { code.textContent = '(unavailable in this browser)'; }

    box.querySelector('[data-role=copy]')?.addEventListener('click', async (e) => {
      try { await navigator.clipboard.writeText(code.textContent || ''); (e.target as HTMLElement).textContent = 'Copied'; } catch { (e.target as HTMLElement).textContent = 'Select & copy'; }
      setTimeout(() => { (e.target as HTMLElement).textContent = 'Copy'; }, 1500);
    });

    const connect = box.querySelector<HTMLButtonElement>('[data-role=connect]');
    const disconnect = box.querySelector<HTMLButtonElement>('[data-role=disconnect]');
    if (!connect || !disconnect) continue;
    let accountPhase: 'idle' | 'connecting' | 'disconnecting' = 'idle';
    const setAccountPhase = (phase: 'idle' | 'connecting' | 'disconnecting') => {
      accountPhase = phase;
      connect.disabled = disconnect.disabled = phase !== 'idle';
    }
    connect.addEventListener('click', async () => {
      const id = $<HTMLInputElement>(T.input).value.trim();
      if (!id) { say(`Paste your ${T.name} Client ID first.`, 'err'); $<HTMLInputElement>(T.input).focus(); return; }
      if (accountPhase !== 'idle') return;
      setAccountPhase('connecting');
      try {
        if (!(await save({ [T.idKey]: id }, true))) throw new Error('Could not save the client ID.'); // the background reads the client ID from settings
        say(`Waiting for ${T.name}…`);
        const r = await bg({ type: 'tracker-login', tracker: key });
        if (!(r && r.ok)) throw new Error(`${T.name} sign-in isn't available in this version yet.`);
        say(`Connected to ${T.name}.`, 'ok');
      } catch (e) {
        say(errOf(e), 'err');
      }
      setAccountPhase('idle');
      refreshTrackers();
    });

    disconnect.addEventListener('click', async () => {
      if (accountPhase !== 'idle') return;
      setAccountPhase('disconnecting');
      try {
        await bg({ type: 'tracker-logout', tracker: key });
        say('Disconnected from ' + T.name + '.', 'ok');
      } catch (e) {
        say(errOf(e), 'err');
      } finally {
        setAccountPhase('idle');
        refreshTrackers();
      }
    });
  }

  // ---------- backup ----------
  function sanitize(obj: Record<string, unknown>) { // keep only known keys with the right type and range
    const D = CRR_SETTINGS.DEFAULTS;
    const out: Record<string, string | number | boolean> = {};
    for (const [key, def] of Object.entries(D)) {
      const value = obj[key];
      if (typeof value === 'number' && typeof def === 'number' && Number.isFinite(value)) {
        if (key === 'threshold') out[key] = Math.min(100, Math.max(50, Math.round(value)));
        else if (key === 'playbackRate') out[key] = Math.min(3, Math.max(0.25, value));
        else if (key === 'sidebarWidth') out[key] = Math.min(720, Math.max(320, Math.round(value)));
        else out[key] = value;
      } else if (typeof value === 'string' && typeof def === 'string') {
        if (ENUMS[key] && !ENUMS[key].includes(value)) continue;
        if (key === 'themeColor' && value && !/^#[0-9a-f]{6}$/i.test(value)) continue;
        out[key] = key === 'hotkey' ? value.slice(0, 1).trim().toLowerCase() : value.trim();
      } else if (typeof value === 'boolean' && typeof def === 'boolean') {
        out[key] = value;
      }
    }
    return out;
  }

  const backup = CRR_STATE_MACHINES.latestOperation();
  $('export').addEventListener('click', async () => {
    if (backup.phase === 'exporting' || backup.phase === 'importing') return;
    const operation = backup.begin('exporting');
    try {
      const settings = sanitize(await CRR_SETTINGS.get());
      const data = {
        app: 'cr-discussions',
        version: browser.runtime.getManifest().version,
        exported: new Date().toISOString(),
        settings,
      };
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const link = el('a', { href: url, download: 'cr-discussions-settings-' + new Date().toISOString().slice(0, 10) + '.json' });
      try {
        document.body.append(link);
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
      backup.settle(operation, 'exported');
      flash('Exported', 'ok');
    } catch (error) {
      backup.settle(operation, 'failed');
      flash('Export failed: ' + errOf(error), 'err');
    }
  });

  $('import').addEventListener('click', () => $<HTMLInputElement>('importFile').click());
  $<HTMLInputElement>('importFile').addEventListener('change', async (e) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || backup.phase === 'exporting' || backup.phase === 'importing') return;
    const operation = backup.begin('importing');
    try {
      if (file.size > 100000) throw new Error('That file is too large to be a settings export.');
      const json: unknown = JSON.parse(await file.text());
      const root = json && typeof json === 'object' && !Array.isArray(json) ? json as Record<string, unknown> : null;
      const nested = root?.settings;
      const src = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested as Record<string, unknown> : root;
      const patch = src ? sanitize(src) : {};
      if (!Object.keys(patch).length) throw new Error('No settings found in that file.');
      if (!(await save(patch, true))) {
        backup.settle(operation, 'failed');
        return;
      }
      backup.settle(operation, 'imported');
      flash(`Imported ${Object.keys(patch).length} settings`, 'ok');
      refreshTrackers();
    } catch (err) {
      backup.settle(operation, 'failed');
      flash('Import failed: ' + (err instanceof SyntaxError ? 'not a valid JSON file.' : errOf(err)), 'err');
    }
  });

  let resetPhase: 'idle' | 'armed' = 'idle';
  let resetTimer: number | null = null;
  $('reset').addEventListener('click', async () => {
    const btn = $('reset');
    const previous = resetPhase;
    resetPhase = CRR_STATE_MACHINES.resetTransition(resetPhase, 'click');
    if (previous === 'idle') {
      btn.textContent = 'Click again to reset';
      resetTimer = setTimeout(() => { resetPhase = CRR_STATE_MACHINES.resetTransition(resetPhase, 'timeout'); resetTimer = null; btn.textContent = 'Reset to defaults'; }, 4000);
      return;
    }
    clearTimeout(resetTimer ?? undefined);
    resetTimer = null;
    btn.textContent = 'Reset to defaults';
    const keep = Object.fromEntries(KEEP_ON_RESET.map((k) => [k, S[k]]));
    try {
      await CRR_SETTINGS.save({ ...CRR_SETTINGS.DEFAULTS, ...keep });
      flash('Settings reset to defaults', 'ok');
    } catch (e) { flash('Reset failed: ' + errOf(e), 'err'); }
  });

  // ---------- start ----------
  let settingsPhase = 'hydrating';
  CRR_SETTINGS.watch((s) => {
    S = s;
    render();
    if (settingsPhase === 'hydrating') {
      settingsPhase = 'ready';
      refreshTrackers();
    }
  });
  // pick up logins finished elsewhere (e.g. from the popup) when the tab regains focus
  window.addEventListener('focus', refreshTrackers);
})();
