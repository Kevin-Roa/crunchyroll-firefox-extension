// Runs in the PAGE's own JavaScript context (MAIN-world content script, top frame, document_start).
//
// Forces a video resolution on Crunchyroll's adaptive player. Player-agnostic: fetch() and XMLHttpRequest are
// wrapped so that streaming manifests (DASH .mpd / HLS master playlists) can be read and, when a quality is
// forced, rewritten so only the chosen video resolution is left. Audio, subtitles, DRM data and media segments
// are never modified; every other request passes through untouched.
//
// Bridge to the extension (this world has no extension APIs):
//   in : <html data-crr-quality="auto|max|1080|..."> (set by player.js), with localStorage "crr-quality" as the
//        synchronous fallback at document_start; 'crr-quality-change' event on document when it changes.
//   out: <html data-crr-quality-info='{"available":[1080,720],"active":1080,"live":false}'> and a
//        'crr-quality-info' event on document whose detail is the same JSON string (strings cross worlds safely).
(() => {
  'use strict';

  // ===================== pure functions (no DOM globals; exercised by the node tests) =====================
  type XmlEnvironment = { DOMParser: typeof DOMParser; XMLSerializer: typeof XMLSerializer };
  type ManifestResult = { kind: 'dash' | 'hls'; text: string; available: number[]; chosen: number | null; changed: boolean };
  type Track = { height?: number; active?: boolean; language?: string; bandwidth?: number };
  type VideoQuality = { id: string; height?: number; bitrate?: number };
  type ShakaPlayer = { getVariantTracks(): Track[]; configure(settings: { abr: { enabled: boolean } }): void; selectVariantTrack(track: Track, clearBuffer: boolean): void; addEventListener(event: string, listener: () => void): void };
  type BitmovinPlayer = { getAvailableVideoQualities(): VideoQuality[]; setVideoQuality(id: string): void; on(event: string, listener: () => void): void };
  type LivePlayer = { kind: 'manifest'; player: null } | { kind: 'shaka'; player: ShakaPlayer } | { kind: 'bitmovin'; player: BitmovinPlayer };
  type XhrManifest = { url: string; get: boolean; done: boolean; text: string | null; ab?: ArrayBuffer; doc?: Document };
  const PURE = (() => {
    const QUALITIES = ['auto', 'max', '2160', '1080', '720', '480', '360', '240'];

    // 'auto' | 'max' | number
    function parseQuality(q: string | number | null) {
      q = String(q == null ? '' : q).trim().toLowerCase();
      if (!QUALITIES.includes(q)) return 'auto';
      return q === 'auto' || q === 'max' ? q : parseInt(q, 10);
    }

    // Closest height at or below the target, else the lowest one above it. null = leave everything.
    function pickHeight(heights: number[], quality: string | number) {
      const q = parseQuality(quality);
      const hs = [...new Set((heights || []).filter((h) => h > 0))].sort((a, b) => b - a);
      if (q === 'auto' || !hs.length) return null;
      if (q === 'max') return hs[0];
      const below = hs.find((h) => h <= q);
      return below != null ? below : hs[hs.length - 1];
    }

    const isDash = (text: string) => /<(?:[\w-]+:)?MPD[\s>]/.test(text.slice(0, 4096));
    const isHlsMaster = (text: string) => /^﻿?\s*#EXTM3U/.test(text) && text.includes('#EXT-X-STREAM-INF');

    // ---------- DASH ----------
    const kids = (el: Element, name: string) => {
      const out: Element[] = [];
      for (let n = el.firstElementChild; n; n = n.nextElementSibling) if ( (n.localName || n.nodeName.replace(/^.*:/, '')) === name) out.push(n);
      return out;
    };
    const attr = (el: Element, name: string) => (el.getAttribute(name) || '').trim();

    function isVideoSet(as: Element) {
      const reps = kids(as, 'Representation');
      const mimes = [attr(as, 'mimeType'), ...reps.map((r) => attr(r, 'mimeType'))].filter(Boolean);
      const ct = attr(as, 'contentType').toLowerCase();
      if (ct && ct !== 'video') return false;
      if (mimes.some((m) => !/^video\//i.test(m))) return false; // audio/, text/, image/, application/ (subs)
      for (const p of [...kids(as, 'EssentialProperty'), ...kids(as, 'SupplementalProperty')]) {
        if (/trickmode|thumbnail/i.test(attr(p, 'schemeIdUri'))) return false; // trick-play / thumbnails
      }
      if (ct === 'video' || mimes.length) return true;
      const codecs = [attr(as, 'codecs'), ...reps.map((r) => attr(r, 'codecs'))].join(',');
      return /(^|,)\s*(avc|hvc|hev|vp0?9|av01|dvh|dva)/i.test(codecs);
    }
    const repHeight = (rep: Element, as: Element) => parseInt(attr(rep, 'height') || attr(as, 'height'), 10) || 0;

    // env: { DOMParser, XMLSerializer } (the browser's, or a shim in tests)
    function filterDash(text: string, quality: string | number, env: XmlEnvironment) {
      const res: ManifestResult = { kind: 'dash', text, available: [], chosen: null, changed: false };
      let doc: Document;
      try { doc = new env.DOMParser().parseFromString(text, 'application/xml'); } catch (e) { return res; }
      const root = doc && doc.documentElement;
      if (!root || doc.getElementsByTagName('parsererror').length || (root.localName || root.nodeName.replace(/^.*:/, '')) !== 'MPD') return res;
      const all = new Set<number>();
      const plans: { period: Element; sets: Element[]; chosen: number | null }[] = [];
      for (const period of kids(root, 'Period')) {
        const sets = kids(period, 'AdaptationSet').filter(isVideoSet);
        const hs: number[] = [];
        for (const as of sets) for (const r of kids(as, 'Representation')) { const h = repHeight(r, as); if (h) { hs.push(h); all.add(h); } }
        plans.push({ period, sets, chosen: pickHeight(hs, quality) });
      }
      res.available = [...all].sort((a, b) => b - a);
      const q = parseQuality(quality);
      if (q === 'auto' || !res.available.length) return res;
      for (const { period, sets, chosen } of plans) {
        if (chosen == null) continue;
        res.chosen = res.chosen == null ? chosen : Math.max(res.chosen, chosen);
        for (const as of sets) {
          const reps = kids(as, 'Representation');
          let left = 0;
          for (const r of reps) {
            const h = repHeight(r, as);
            if (h && h !== chosen) { as.removeChild(r); res.changed = true; } else left++;
          }
          if (!left && reps.length) period.removeChild(as); // a whole set without the chosen height (another set has it)
          else if (left && res.changed) {
            // keep the set's declared ranges consistent with what's left
            for (const a of ['maxHeight', 'maxWidth', 'maxBandwidth', 'maxFrameRate', 'minHeight', 'minWidth', 'minBandwidth', 'minFrameRate']) {
              if (as.hasAttribute(a)) as.removeAttribute(a);
            }
          }
        }
      }
      if (!res.changed) return res;
      let out = new env.XMLSerializer().serializeToString(doc).replace(/^\s*<\?xml[^>]*\?>\s*/, '');
      const decl = /^﻿?\s*(<\?xml[^>]*\?>)/.exec(text);
      res.text = (decl ? decl[1] + '\n' : '') + out;
      return res;
    }

    // ---------- HLS (master playlist) ----------
    function filterHls(text: string, quality: string | number) {
      const res: ManifestResult = { kind: 'hls', text, available: [], chosen: null, changed: false };
      const nl = text.includes('\r\n') ? '\r\n' : '\n';
      const lines = text.split(/\r?\n/);
      const variants: { start: number; end: number; height: number }[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].startsWith('#'))) j++; // the URI line
        const m = /(?:^|,)RESOLUTION=(\d+)x(\d+)/i.exec(lines[i].slice(18));
        variants.push({ start: i, end: Math.min(j, lines.length - 1), height: m ? parseInt(m[2], 10) : 0 });
        i = j;
      }
      res.available = [...new Set(variants.map((v) => v.height).filter(Boolean))].sort((a, b) => b - a);
      const chosen = pickHeight(res.available, quality);
      if (chosen == null) return res;
      res.chosen = chosen;
      const drop = new Set();
      for (const v of variants) if (v.height && v.height !== chosen) for (let k = v.start; k <= v.end; k++) drop.add(k);
      if (!drop.size) return res;
      res.changed = true;
      res.text = lines.filter((_, k) => !drop.has(k)).join(nl);
      return res;
    }

    // Returns null when the text isn't a manifest we handle.
    function processManifest(text: string, quality: string | number, env: XmlEnvironment) {
      if (typeof text !== 'string' || !text) return null;
      if (isHlsMaster(text)) return filterHls(text, quality);
      if (isDash(text)) return filterDash(text, quality, env);
      return null;
    }

    // ---------- request classification (URL / content-type only, the body is never looked at here) ----------
    const NEVER = /licen[cs]e|widevine|playready|fairplay|\/drm\b|\/keys?\b|\.(m4s|mp4|m4v|m4a|ts|aac|webm|vtt|srt|ass|key|jpe?g|png|webp|js|css|json)(?:[?#]|$)/i;
    // 2 = certainly a manifest, 1 = maybe (read and check the first bytes), 0 = leave alone
    function classify(url: string, contentType: string | null) {
      url = String(url || '');
      const ct = String(contentType || '').toLowerCase();
      const path = url.replace(/[?#].*$/, '');
      if (/\.(mpd|m3u8)$/i.test(path)) return 2;
      if (NEVER.test(url)) return 0;
      if (/dash\+xml|mpegurl/.test(ct)) return 2;
      if (/^(text\/xml|application\/xml|text\/plain)\b/.test(ct)) return 1;
      return 0;
    }

    return { QUALITIES, parseQuality, pickHeight, isDash, isHlsMaster, filterDash, filterHls, processManifest, classify };
  })();

  if (typeof window === 'undefined' || typeof document === 'undefined') { // node tests
    if (typeof module === 'object' && module) module.exports = PURE;
    return;
  }
  if (window.__crrQuality) return;
  window.__crrQuality = true;

  const ENV = { DOMParser: window.DOMParser, XMLSerializer: window.XMLSerializer };
  const de = () => document.documentElement;
  let live: LivePlayer = { kind: 'manifest', player: null }; // a captured Shaka/Bitmovin instance (see the end of this file)

  // ---------- current setting ----------
  function currentQuality() {
    let q = de() && de().getAttribute('data-crr-quality');
    if (!q) { try { q = localStorage.getItem('crr-quality'); } catch (e) { /* storage blocked */ } }
    return PURE.parseQuality(q);
  }

  // ---------- reporting ----------
  const info: { available: number[]; active: number | null; live: boolean } = { available: [], active: null, live: false };
  function publish() {
    const json = JSON.stringify(info);
    try { if (de()) de().setAttribute('data-crr-quality-info', json); } catch (e) { /* ignore */ }
    try { document.dispatchEvent(new CustomEvent('crr-quality-info', { detail: json })); } catch (e) { /* ignore */ }
  }
  function report(res: ManifestResult) {
    if (!res || !res.available.length) return; // e.g. an audio-only playlist: keep what we had
    info.available = res.available;
    info.active = res.chosen; // height the manifest was limited to (null = adaptive)
    info.live = live.kind !== 'manifest';
    publish();
  }

  // Rewrites (or just inspects, in auto mode / when a live player API handles quality) a manifest text.
  function handleText(text: string) {
    let q = currentQuality();
    if (live.kind !== 'manifest') q = 'auto'; // the player API does the switching; keep every rendition available
    let res: ManifestResult | null = null;
    try { res = PURE.processManifest(text, q, ENV); } catch (e) { res = null; }
    if (res) report(res);
    return res && res.changed ? res.text : null;
  }

  // ---------- fetch ----------
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    const MAX = 8 * 1024 * 1024;
    const rebuild = (resp: Response, text: string) => {
      const headers = new Headers(resp.headers);
      headers.delete('content-length');
      headers.delete('content-encoding');
      const out = new Response(text, { status: resp.status, statusText: resp.statusText, headers });
      for (const k of ['url', 'type', 'redirected'] as const) {
        try { Object.defineProperty(out, k, { value: resp[k], configurable: true }); } catch (e) { /* ignore */ }
      }
      return out;
    };
    const inspect = async (resp: Response, reqUrl: string) => {
      try {
        if (!resp || !resp.ok || resp.type === 'opaque' || resp.bodyUsed) return resp;
        const level = PURE.classify(resp.url || reqUrl, resp.headers.get('content-type'));
        if (!level) return resp;
        const len = parseInt(resp.headers.get('content-length') || '', 10);
        if (len > MAX) return resp;
        const text = await resp.clone().text();
        const changed = handleText(text);
        return changed == null ? resp : rebuild(resp, changed);
      } catch (e) {
        return resp;
      }
    };
    const wrapped = function fetch(this: Window, input: RequestInfo | URL, init?: RequestInit) {
      const p = (Reflect.apply(origFetch, this, arguments) as Promise<Response>);
      try {
        let url = '', method = 'GET';
        if (typeof Request !== 'undefined' && input instanceof Request) { url = input.url; method = input.method; } else url = String(input);
        if (init && init.method) method = String(init.method);
        if (method.toUpperCase() !== 'GET') return p;
        return p.then((resp) => inspect(resp, url));
      } catch (e) {
        return p;
      }
    };
    try { window.fetch = wrapped; } catch (e) { /* non-writable: leave it */ }
  }

  // ---------- XMLHttpRequest ----------
  const XP = window.XMLHttpRequest && XMLHttpRequest.prototype;
  if (XP) {
    const d = (n: string) => Object.getOwnPropertyDescriptor(XP, n);
    const dResponse = d('response'), dText = d('responseText'), dXml = d('responseXML');
    const origOpen = XP.open;
    const meta = new WeakMap<XMLHttpRequest, XhrManifest>(); // xhr -> { url, get, done, text(rewritten) }
    const getResponse: ((this: XMLHttpRequest) => unknown) | undefined = dResponse?.get;
    const getText: ((this: XMLHttpRequest) => string) | undefined = dText?.get;
    const getXml: ((this: XMLHttpRequest) => Document | null) | undefined = dXml?.get;
    if (getResponse && getText && getXml && origOpen) {
      XP.open = function open(method, url): void {
        try { meta.set(this, { url: String(url), get: String(method).toUpperCase() === 'GET', done: false, text: null }); } catch (e) { /* ignore */ }
        Reflect.apply(origOpen, this, arguments);
      };
      // Decide once, when the request is complete, whether this response is a manifest and what it becomes.
      const resolve = (xhr: XMLHttpRequest) => {
        const m = meta.get(xhr);
        if (!m || !m.get || m.done) return m;
        if (xhr.readyState !== 4) return null;
        m.done = true;
        try {
          if (xhr.status < 200 || xhr.status > 299) return m;
          const level = PURE.classify(xhr.responseURL || m.url, xhr.getResponseHeader('content-type'));
          if (!level) return m;
          const rt = xhr.responseType;
          let text: string | null = null;
          if (rt === '' || rt === 'text') text = getText.call(xhr);
          else if (rt === 'arraybuffer') {
            const ab = getResponse.call(xhr);
            if (ab instanceof ArrayBuffer && ab.byteLength < 8 * 1024 * 1024) text = new TextDecoder().decode(ab);
          } else if (rt === 'document') {
            const doc = getResponse.call(xhr);
            if (doc instanceof Document) text = new XMLSerializer().serializeToString(doc);
          }
          if (text != null) m.text = handleText(text);
        } catch (e) { m.text = null; }
        return m;
      };
      function cache<K extends 'ab' | 'doc'>(m: XhrManifest, key: K, make: () => NonNullable<XhrManifest[K]>) {
        return m[key] ?? (m[key] = make());
      }
      Object.defineProperty(XP, 'response', {
        configurable: true, enumerable: dResponse?.enumerable,
        get(this: XMLHttpRequest) {
          const m = resolve(this);
          if (!m || m.text == null) return getResponse.call(this);
          const text = m.text;
          const rt = this.responseType;
          if (rt === '' || rt === 'text') return m.text;
          if (rt === 'arraybuffer') return cache(m, 'ab', () => new TextEncoder().encode(text).buffer);
          if (rt === 'document') return cache(m, 'doc', () => new DOMParser().parseFromString(text, 'application/xml'));
          return getResponse.call(this);
        },
      });
      Object.defineProperty(XP, 'responseText', {
        configurable: true, enumerable: dText?.enumerable,
        get(this: XMLHttpRequest) {
          const m = resolve(this);
          const rt = this.responseType;
          return m && m.text != null && (rt === '' || rt === 'text') ? m.text : getText.call(this);
        },
      });
      Object.defineProperty(XP, 'responseXML', {
        configurable: true, enumerable: dXml?.enumerable,
        get(this: XMLHttpRequest) {
          const m = resolve(this);
          const rt = this.responseType;
          if (!m || m.text == null || !(rt === '' || rt === 'document')) return getXml.call(this);
          if (rt === '' && !getXml.call(this)) return null;
          const text = m.text; // the browser didn't parse it as XML either
          return cache(m, 'doc', () => new DOMParser().parseFromString(text, 'application/xml'));
        },
      });
    }
  }

  // ---------- optional live player APIs (only if the page exposes Shaka or Bitmovin globally) ----------
  // With a live API, quality changes apply without reloading and the manifest is left complete.

  function liveHeights(): number[] {
    try {
      if (live.kind === 'shaka') return live.player.getVariantTracks().map((t) => t.height || 0);
      if (live.kind === 'bitmovin') return live.player.getAvailableVideoQualities().map((t) => t.height || 0);
    } catch (e) { /* ignore */ }
    return [];
  }

  function applyLive() {
    const current = live;
    if (current.kind === 'manifest') return;
    try {
      const q = currentQuality();
      const heights = liveHeights();
      const h = PURE.pickHeight(heights, q);
      if (current.kind === 'shaka') {
        const p = current.player;
        if (h == null) { p.configure({ abr: { enabled: true } }); } else {
          const tracks = p.getVariantTracks();
          const cur = tracks.find((t) => t.active) || {};
          const cands = tracks.filter((t) => t.height === h).sort((a, b) =>
            Number(b.language === cur.language) - Number(a.language === cur.language) || (b.bandwidth || 0) - (a.bandwidth || 0));
          if (cands[0]) { p.configure({ abr: { enabled: false } }); p.selectVariantTrack(cands[0], true); }
        }
      } else {
        const p = current.player;
        const qs = p.getAvailableVideoQualities();
        const pick = h == null ? null : qs.filter((x) => x.height === h).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
        p.setVideoQuality(pick ? pick.id : 'auto');
      }
      info.available = [...new Set(heights.filter(Boolean))].sort((a, b) => b - a);
      info.active = h;
      info.live = true;
      publish();
    } catch (e) { /* API mismatch: ignore */ }
  }

  function capture(next: Exclude<LivePlayer, { kind: 'manifest' }>) {
    if (live.player === next.player) return;
    live = next;
    try {
      if (next.kind === 'shaka') next.player.addEventListener('trackschanged', applyLive);
      else next.player.on('sourceloaded', applyLive);
    } catch (e) { /* ignore */ }
  }

  function hookPlayers() {
    let done = false;
    try {
      const S = window.shaka && window.shaka.Player;
      if (S && S.prototype && typeof S.prototype.load === 'function' && !S.prototype.__crrHooked) {
        const orig = S.prototype.load;
        S.prototype.load = function (): unknown { capture({ kind: 'shaka', player: this as ShakaPlayer }); return orig.apply(this, arguments); };
        S.prototype.__crrHooked = true;
        done = true;
      }
      const B = window.bitmovin && window.bitmovin.player && window.bitmovin.player.Player;
      if (B && B.prototype && typeof B.prototype.load === 'function' && !B.prototype.__crrHooked) {
        const orig = B.prototype.load;
        B.prototype.load = function (): unknown { capture({ kind: 'bitmovin', player: this as BitmovinPlayer }); return orig.apply(this, arguments); };
        B.prototype.__crrHooked = true;
        done = true;
      }
    } catch (e) { /* ignore */ }
    return done;
  }
  let hook: { phase: 'installing'; attempts: number } | { phase: 'installed' | 'expired' } = { phase: 'installing', attempts: 0 };
  const timer = setInterval(() => {
    if (hookPlayers()) hook = { phase: 'installed' };
    else if (hook.phase === 'installing' && ++hook.attempts > 60) hook = { phase: 'expired' };
    if (hook.phase !== 'installing') clearInterval(timer);
  }, 500);

  // ---------- setting changes from the extension ----------
  document.addEventListener('crr-quality-change', () => {
    if (live.kind !== 'manifest') applyLive();
    // without a live API, player.js reloads the stream so the next manifest request gets filtered
  });
})();
