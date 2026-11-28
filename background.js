// Background: Reddit + MyAnimeList logic. Content scripts talk to this via runtime messages.
'use strict';

const REDDIT = 'https://www.reddit.com';

browser.browserAction.onClicked.addListener(() => browser.runtime.openOptionsPage());

browser.runtime.onMessage.addListener((msg, sender) =>
  handle(msg, sender).catch((e) => ({ error: (e && e.message) || String(e) }))
);

// Both the inline panel (top frame) and the player sidebar (iframe) ask for the same data.
// Cache results and share in-flight requests so each thing is only fetched once.
// Results are also persisted in storage.local so the UI can show a (possibly outdated) copy immediately
// via { peek: true } and then revalidate.
const CACHE_MAX = 40, THREAD_MAX = 12;
let cacheChain = Promise.resolve();
const cacheGet = async (key) => {
  try { const k = 'c:' + key; return (await browser.storage.local.get(k))[k] || null; } catch (e) { return null; }
};
const cacheSet = (key, data) => (cacheChain = cacheChain.then(async () => {
  try {
    await browser.storage.local.set({ ['c:' + key]: { t: Date.now(), data } });
    const idx = ((await browser.storage.local.get('cIndex')).cIndex || []).filter((x) => x !== key);
    idx.push(key); // newest last
    const drop = [];
    while (idx.length > CACHE_MAX) drop.push(idx.shift());
    const threads = idx.filter((x) => x.startsWith('gt|'));
    while (threads.length > THREAD_MAX) { const old = threads.shift(); idx.splice(idx.indexOf(old), 1); drop.push(old); }
    await browser.storage.local.set({ cIndex: idx });
    if (drop.length) await browser.storage.local.remove(drop.map((x) => 'c:' + x));
  } catch (e) { /* cache is best-effort */ }
}));
const cacheDropPrefix = (prefix) => (cacheChain = cacheChain.then(async () => {
  try {
    const idx = (await browser.storage.local.get('cIndex')).cIndex || [];
    const gone = idx.filter((x) => x.startsWith(prefix));
    if (!gone.length) return;
    await browser.storage.local.set({ cIndex: idx.filter((x) => !x.startsWith(prefix)) });
    await browser.storage.local.remove(gone.map((x) => 'c:' + x));
  } catch (e) { /* ignore */ }
}));
const keyOf = (m) => {
  if (m.type === 'find-threads') return `ft|${m.title}|${m.episode}|${m.season}`;
  if (m.type === 'get-thread') return `gt|${m.id}|${m.sort}`;
  if (m.type === 'mal-lookup') return `ml|${m.info.seriesId}|${m.info.title}|${m.info.episode}|${m.info.season}`;
  return null;
};

const memo = new Map();
// `ttl` is ms or (data) => ms. Unless `fresh`, a result younger than its TTL is served from memory or from
// storage.local with NO network call - the main protection against rate limits, since the event page
// (and its memory) is unloaded often. The reload button passes fresh=true to force a refetch.
function cached(key, ttl, fresh, fn, { persistRead = true } = {}) {
  const ttlFor = (d) => (typeof ttl === 'function' ? ttl(d) : ttl);
  const hit = memo.get(key);
  if (!fresh && hit && (hit.v === undefined || Date.now() - hit.t < ttlFor(hit.v))) return hit.p;
  const entry = { t: Date.now(), v: undefined, p: null };
  entry.p = (async () => {
    if (!fresh && persistRead) {
      const d = await cacheGet(key);
      if (d && Date.now() - d.t < ttlFor(d.data)) { entry.t = d.t; entry.v = d.data; return d.data; }
    }
    const v = await fn();
    entry.t = Date.now(); entry.v = v;
    cacheSet(key, v);
    return v;
  })();
  memo.set(key, entry);
  entry.p.catch(() => { if (memo.get(key) === entry) memo.delete(key); });
  return entry.p;
}

const MIN = 60e3, HOUR = 3600e3;
// Reddit data is live, archive data is static: cache archive results much longer. Empty searches
// ("episode thread not up yet") are only trusted for a few minutes.
const findTtl = (d) => (!d.bestId ? 5 * MIN : d.source === 'archive' ? 6 * HOUR : 30 * MIN);
const threadTtl = (d) => {
  const ageDays = (Date.now() / 1000 - d.post.created) / 86400;
  if (d.source === 'archive') return ageDays > 2 ? 24 * HOUR : 30 * MIN;
  return ageDays > 7 ? HOUR : 3 * MIN;
};
function invalidateMal() {
  for (const k of [...memo.keys()]) if (k.startsWith('ml|')) memo.delete(k);
  cacheDropPrefix('ml|');
}
async function malChanged(sender) {
  invalidateMal();
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId != null) browser.tabs.sendMessage(tabId, { type: 'mal-changed' }).catch(() => {});
}

async function handle(msg, sender) {
  if (msg.peek) {
    const key = keyOf(msg);
    const hit = key && (await cacheGet(key));
    return hit ? { cached: true, t: hit.t, data: hit.data } : { miss: true };
  }
  switch (msg.type) {
    case 'find-threads':
      return cached(keyOf(msg), findTtl, msg.fresh, () => findThreads(msg.title, msg.episode, msg.season));
    case 'get-thread':
      return cached(keyOf(msg), threadTtl, msg.fresh, () => getThread(msg.id, msg.sort));
    case 'more-children': return moreChildren(msg.linkId, msg.children, msg.sort, msg.parentId, msg.source);
    case 'mal-lookup':
      // short-lived and cheap: never wait on storage reads (which can queue behind big thread writes)
      return cached(keyOf(msg), 60e3, msg.fresh, () => malLookup(msg.info), { persistRead: false });
    case 'mal-link-match': {
      // exact match from a myanimelist.net/anime/<id> link found in the Reddit post
      const id = malIdFrom(msg.url);
      if (!id) return { ok: false };
      const c = await malById(id);
      await malSetMapping({ info: msg.info, malId: c.id, title: c.title, offset: 0 });
      await malChanged(sender);
      return { ok: true };
    }
    case 'mal-search': return { results: await malSearch(msg.q, msg.info) };
    case 'mal-set-mapping': { const r = await malSetMapping(msg); await malChanged(sender); return r; }
    case 'mal-update': { const r = await malUpdate(msg.info, { auto: false }); await malChanged(sender); return r; }
    case 'mal-rate': { const r = await malRate(msg.info, msg.score); await malChanged(sender); return r; }
    case 'episode-finished': return onEpisodeFinished(sender);
    case 'get-page-info': {
      const info = await browser.tabs.sendMessage(sender.tab.id, { type: 'get-info' }, { frameId: 0 }).catch(() => null);
      return { info };
    }
    case 'open-options': await browser.runtime.openOptionsPage(); return {};
  }
  return {};
}

// ---------- text helpers ----------

const STOP = new Set(['the', 'a', 'an', 'of', 'no', 'wa', 'ga', 'to', 'ni', 'wo', 'de', 'and', 'in', 'season', 'part', 'cour']);

function norm(s) {
  return (s || '')
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokens(s) {
  return norm(s).split(' ').filter((t) => t && !STOP.has(t));
}

function dice(a, b) {
  const A = new Set(tokens(a));
  const B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const t of A) if (B.has(t)) n++;
  let score = (2 * n) / (A.size + B.size);
  const na = norm(a), nb = norm(b);
  if (na && nb && (na === nb)) score = 1;
  else if (na && nb && (na.includes(nb) || nb.includes(na))) score = Math.max(score, 0.8);
  return score;
}

function seasonOf(text) {
  const m = (text || '').match(/season\s*(\d+)/i) || (text || '').match(/(\d+)(?:st|nd|rd|th)\s+season/i);
  return m ? parseInt(m[1], 10) : null;
}

// ---------- Reddit ----------

// Reddit blocks anonymous/non-browser requests (403). Requests from here carry the
// user's reddit.com cookies, and we strip the moz-extension Origin header that
// would otherwise mark them as non-browser traffic.
browser.webRequest.onBeforeSendHeaders.addListener(
  (d) => ({ requestHeaders: d.requestHeaders.filter((h) => h.name.toLowerCase() !== 'origin') }),
  { urls: ['*://www.reddit.com/*', '*://old.reddit.com/*'], tabId: -1 },
  ['blocking', 'requestHeaders']
);

// Transport 1 (primary): a hidden reddit.com tab (see redditproxy.js). Same-origin fetches from a real
// reddit.com page carry first-party cookies and a browser fingerprint, so they are not blocked like
// anonymous background requests are. Transport 2 (only if the tab can't be used): direct fetch.
// All Reddit traffic goes through one queue, spaced >= 1.1s apart, with Retry-After honoured on 429.
const PROXY_URL = REDDIT + '/robots.txt';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let proxyTabId = null, lastRedditAt = 0, redditQueue = Promise.resolve();

async function ensureProxyTab() {
  if (proxyTabId != null) {
    try { await browser.tabs.get(proxyTabId); return proxyTabId; } catch (e) { proxyTabId = null; }
  }
  let tab = (await browser.tabs.query({ url: PROXY_URL }))[0]; // survives event-page restarts
  if (!tab) tab = await browser.tabs.create({ url: PROXY_URL, active: false });
  proxyTabId = tab.id;
  try { await browser.tabs.hide(tab.id); } catch (e) { /* hiding is cosmetic */ }
  return tab.id;
}

let proxyBadUntil = 0; // after the tab fails to answer once, skip it for 2 minutes instead of waiting again
async function viaTab(url) {
  if (Date.now() < proxyBadUntil) throw new Error('proxy tab recently failed');
  const id = await ensureProxyTab();
  const deadline = Date.now() + 10e3;
  let lastErr;
  while (Date.now() < deadline) { // content script isn't listening until the tab finishes loading
    try { return await browser.tabs.sendMessage(id, { type: 'reddit-proxy', url }); }
    catch (e) { lastErr = e; await sleep(400); }
  }
  console.warn('[crr] reddit proxy tab never answered:', lastErr && lastErr.message);
  proxyBadUntil = Date.now() + 120e3;
  proxyTabId = null;
  try { await browser.tabs.remove(id); } catch (e) { /* already gone */ }
  throw new Error('proxy tab unavailable');
}

async function viaDirect(url) {
  try {
    const res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
    return { status: res.status, retry: parseInt(res.headers.get('retry-after'), 10) || 0, body: res.ok ? await res.text() : '' };
  } catch (e) { return { status: 0 }; }
}

async function rjOnce(url) {
  const gap = 1100 - (Date.now() - lastRedditAt);
  if (gap > 0) await sleep(gap);
  let last = 0;
  for (let i = 0; i < 3; i++) {
    let r;
    let how = 'tab';
    try { r = await viaTab(url); } catch (e) { how = 'direct'; r = await viaDirect(url); }
    lastRedditAt = Date.now();
    last = r.status;
    console.log('[crr] reddit', how, r.status, r.error || '', url);
    if (r.detail) console.log('[crr] reddit response body:', r.detail);
    if (r.status === 200) {
      try { return JSON.parse(r.body); } catch (e) { last = 1; break; }
    }
    if (r.status !== 429) break;
    await sleep(Math.min(20, r.retry || 5) * 1000);
  }
  if (last === 429) throw new Error('Reddit is rate limiting requests. Try again in a minute.');
  throw new Error('Reddit blocked the request (HTTP ' + last + '). Log in to reddit.com in this Firefox profile, then hit reload.');
}

const rj = (url) => (redditQueue = redditQueue.then(() => rjOnce(url), () => rjOnce(url)));

async function searchSub(q) {
  const u = new URL(REDDIT + '/r/anime/search.json');
  u.search = new URLSearchParams({ q, restrict_sr: '1', sort: 'relevance', t: 'all', limit: '100', raw_json: '1' }).toString();
  const j = await rj(u.href);
  return (j.data.children || []).map((c) => c.data);
}

// ---- Archive fallback (Arctic Shift): public Reddit archive, used when reddit.com blocks us ----
const ARCHIVE = 'https://arctic-shift.photon-reddit.com';
let redditDownUntil = 0; // after a Reddit failure, go straight to the archive for a few minutes

// The archive answers 422 "Timeout. Maybe slow down" with an x-ratelimit-reset header (seconds until its
// window reopens). Every call goes through one queue; after a rejection we sleep for exactly that long
// instead of retrying quickly (quick retries just extend the penalty).
let archiveQueue = Promise.resolve(), archiveNextAt = 0;

async function ajOnce(path, params) {
  const u = new URL(ARCHIVE + path);
  u.search = new URLSearchParams(params).toString();
  let err = 'unknown error';
  for (let i = 0; i < 3; i++) {
    const wait = archiveNextAt - Date.now();
    // Don't leave the UI spinning: if the archive wants a long pause, report it instead of sleeping through it.
    if (wait > 20e3) throw new Error(`The archive is rate limiting requests. Try again in ${Math.ceil(wait / 1000)}s.`);
    if (wait > 0) await sleep(wait);
    archiveNextAt = Date.now() + 800; // baseline spacing between calls
    try {
      const res = await fetch(u, { credentials: 'omit' });
      const reset = parseInt(res.headers.get('x-ratelimit-reset'), 10);
      const left = parseInt(res.headers.get('x-ratelimit-remaining'), 10);
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.data !== undefined && j.data !== null) {
        if (left === 0 && reset > 0) archiveNextAt = Date.now() + Math.min(reset, 60) * 1000 + 250;
        return j.data;
      }
      err = j.error || 'HTTP ' + res.status;
      console.warn('[crr] archive', res.status, err, 'reset in', reset);
      archiveNextAt = Date.now() + (reset > 0 ? Math.min(reset, 60) * 1000 + 250 : 4000 * (i + 1));
    } catch (e) { err = e.message; archiveNextAt = Date.now() + 4000 * (i + 1); }
  }
  throw new Error(err);
}

const aj = (path, params) => (archiveQueue = archiveQueue.then(() => ajOnce(path, params), () => ajOnce(path, params)));

async function redditCandidates(title, episode) {
  const short = title.split(/\s[:\-–—]\s|:/)[0].trim();
  const queries = [...new Set([
    episode ? `${title} episode ${episode} discussion` : `${title} discussion`,
    `${short} discussion`,
    title,
  ])];
  // One at a time (the queue serializes them anyway); if the first one fails Reddit is unreachable, so
  // stop right away and let the caller fall back instead of repeating the same failure.
  const out = [];
  for (const q of queries) {
    try { out.push(...(await searchSub(q))); }
    catch (e) { if (!out.length) throw e; break; }
  }
  return out;
}

async function archiveCandidates(title) {
  const data = await aj('/api/posts/search', {
    subreddit: 'anime', author: 'AutoLovepon', title, limit: '100', sort: 'desc',
    fields: 'id,title,author,score,num_comments,created_utc,link_flair_text',
  });
  return data.map((p) => ({ ...p, permalink: `/r/anime/comments/${p.id}/` }));
}

// Reddit's .json endpoints are blocked on some networks ("blocked by network security", even in the address
// bar), so the archive is the default source. Reddit is only tried when the "Try Reddit first" setting is on.
const redditEnabled = async () => !!(await MAL.getSettings()).useReddit;

async function findThreads(title, episode, season) {
  let list = null, source = 'reddit', redditErr = null;
  if (Date.now() >= redditDownUntil && (await redditEnabled())) {
    try { list = await redditCandidates(title, episode); }
    catch (e) { redditErr = e; redditDownUntil = Date.now() + 5 * 60e3; }
  }
  if (!list) {
    source = 'archive';
    try { list = await archiveCandidates(title); }
    catch (e) { throw new Error(redditErr ? `Reddit failed (${redditErr.message}) and the archive failed: ${e.message}` : `The archive failed: ${e.message}`); }
  }
  const r = rankPosts(list, title, episode, season);
  r.source = source;
  return r;
}

function rankPosts(list, title, episode, season) {
  const byId = new Map();
  for (const p of list) byId.set(p.id, p);

  const want = tokens(title);
  const posts = [];
  for (const p of byId.values()) {
    const have = new Set(tokens(p.title));
    let hit = 0;
    for (const t of want) if (have.has(t)) hit++;
    const overlap = want.length ? hit / want.length : 0;
    if (overlap < (want.length > 2 ? 0.6 : 1)) continue;
    const epm = p.title.match(/episode\s*0*(\d+)\b/i);
    const isDiscussion = /discussion/i.test(p.title) || /episode/i.test(p.link_flair_text || '');
    posts.push({
      id: p.id,
      title: p.title,
      author: p.author,
      score: p.score,
      numComments: p.num_comments,
      created: p.created_utc,
      permalink: p.permalink,
      flair: p.link_flair_text || '',
      ep: epm && isDiscussion ? parseInt(epm[1], 10) : null,
      season: seasonOf(p.title) || 1,
      overlap,
    });
  }

  const wantSeason = season || 1;
  const seasonRank = (p) => (p.season === wantSeason ? 0 : 1);
  const exact = posts.filter((p) => p.ep === episode).sort((a, b) =>
    seasonRank(a) - seasonRank(b) || b.overlap - a.overlap || b.numComments - a.numComments);
  const otherEps = posts.filter((p) => p.ep != null && p.ep !== episode).sort((a, b) =>
    seasonRank(a) - seasonRank(b) || a.ep - b.ep);
  const other = posts.filter((p) => p.ep == null).sort((a, b) => b.numComments - a.numComments);

  return { bestId: exact[0] ? exact[0].id : null, exact, otherEps, other };
}

function mapComment(c) {
  if (c.kind === 'more') {
    return { kind: 'more', id: c.data.id, count: c.data.count, children: c.data.children, parentId: c.data.parent_id };
  }
  if (c.kind !== 't1') return null;
  const d = c.data;
  return {
    kind: 'c',
    id: d.id,
    author: d.author,
    html: d.body_html || '',
    score: d.score,
    scoreHidden: d.score_hidden,
    created: d.created_utc,
    isSubmitter: d.is_submitter,
    distinguished: d.distinguished,
    stickied: d.stickied,
    flair: d.author_flair_text || '',
    permalink: d.permalink,
    replies: d.replies && d.replies.data ? d.replies.data.children.map(mapComment).filter(Boolean) : [],
  };
}

function sortTree(nodes, sort) {
  const key = { new: (c) => -c.created, old: (c) => c.created, controversial: (c) => c.score }[sort] || ((c) => -(c.score || 0));
  nodes.sort((a, b) => (a.kind === 'more') - (b.kind === 'more') || (a.kind === 'more' ? 0 : key(a) - key(b)));
  for (const n of nodes) if (n.kind === 'c') sortTree(n.replies, sort);
  return nodes;
}

function mapPost(p) {
  return {
    id: p.id, title: p.title, author: p.author, score: p.score, numComments: p.num_comments,
    created: p.created_utc, permalink: p.permalink || `/r/anime/comments/${p.id}/`,
    html: p.selftext_html || '', flair: p.link_flair_text || '',
  };
}

async function getThread(id, sort) {
  if (Date.now() >= redditDownUntil && (await redditEnabled())) {
    try {
      const u = new URL(`${REDDIT}/comments/${encodeURIComponent(id)}.json`);
      u.search = new URLSearchParams({ sort: sort || 'top', limit: '500', raw_json: '1' }).toString();
      const [postL, comL] = await rj(u.href);
      return { source: 'reddit', post: mapPost(postL.data.children[0].data), comments: comL.data.children.map(mapComment).filter(Boolean) };
    } catch (e) { redditDownUntil = Date.now() + 5 * 60e3; }
  }
  const [posts, tree] = await Promise.all([
    aj('/api/posts/ids', { ids: id, md2html: 'true' }),
    aj('/api/comments/tree', { link_id: 't3_' + id, limit: '1500', md2html: 'true' }),
  ]);
  if (!posts.length) throw new Error('Post not found in the archive.');
  return {
    source: 'archive',
    post: mapPost(posts[0]),
    comments: sortTree(tree.map(mapComment).filter(Boolean), sort || 'top'),
  };
}

async function moreChildren(linkId, children, sort, parentId, source) {
  const batch = children.slice(0, 100);
  if (source === 'archive') {
    const isPost = !parentId || parentId.startsWith('t3_');
    const params = { link_id: 't3_' + linkId, limit: '2000', start_breadth: '1000', start_depth: '50', md2html: 'true' };
    if (!isPost) params.parent_id = parentId;
    const tree = (await aj('/api/comments/tree', params)).map(mapComment).filter(Boolean);
    const siblings = isPost ? tree : (tree[0] && tree[0].replies) || [];
    const want = new Set(batch);
    return {
      nodes: sortTree(siblings.filter((n) => n.kind === 'c' && want.has(n.id)), sort || 'top'),
      remaining: children.slice(100),
    };
  }
  const u = new URL(REDDIT + '/api/morechildren.json');
  u.search = new URLSearchParams({
    api_type: 'json',
    link_id: 't3_' + linkId,
    children: batch.join(','),
    sort: sort || 'top',
    raw_json: '1',
  }).toString();
  const j = await rj(u.href);
  const things = (j.json && j.json.data && j.json.data.things) || [];
  const nodes = things.map((t) => ({ raw: t.data, node: mapComment(t) })).filter((x) => x.node);
  const byName = new Map();
  for (const { raw, node } of nodes) if (node.kind === 'c') byName.set('t1_' + node.id, node);
  const roots = [];
  for (const { raw, node } of nodes) {
    const parent = byName.get(raw.parent_id);
    if (parent) parent.replies.push(node);
    else roots.push(node);
  }
  return { nodes: roots, remaining: children.slice(100) };
}

// ---------- MyAnimeList ----------

const mapKey = (info) => info.seriesId || 'title:' + norm(info.title);

async function getMap() {
  return (await browser.storage.local.get('malMap')).malMap || {};
}

const malIdFrom = (s) => {
  const m = /myanimelist\.net\/anime\/(\d+)/i.exec(s || '');
  return m ? m[1] : null;
};

async function malById(id) {
  const n = await MAL.api('/anime/' + id, { query: { fields: 'num_episodes,media_type,start_season,main_picture' } });
  return {
    id: n.id,
    title: n.title,
    numEpisodes: n.num_episodes,
    mediaType: n.media_type,
    year: n.start_season && n.start_season.year,
    picture: n.main_picture && n.main_picture.medium,
    score: 1,
  };
}

async function malSearch(q, info) {
  const linkId = malIdFrom(q) || (/^\s*\d{1,7}\s*$/.test(q || '') ? String(q).trim() : null);
  if (linkId) {
    try { return [await malById(linkId)]; } catch (e) { return []; }
  }
  let query = (q || '').trim().slice(0, 64);
  if (query.length < 3) query = (query + '   ').slice(0, 3);
  const fields = 'alternative_titles,num_episodes,media_type,start_season,main_picture';
  let data = await MAL.api('/anime', { query: { q: query, limit: '10', fields } });
  let items = (data.data || []).map((d) => d.node);
  if (!items.length) {
    const short = query.split(/\s[:\-–—]\s|:/)[0].trim();
    if (short && short !== query && short.length >= 3) {
      data = await MAL.api('/anime', { query: { q: short, limit: '10', fields } });
      items = (data.data || []).map((d) => d.node);
    }
  }
  const ref = (info && info.title) || q;
  const season = info && info.season;
  return items
    .map((n) => {
      const names = [n.title, n.alternative_titles && n.alternative_titles.en, ...((n.alternative_titles && n.alternative_titles.synonyms) || [])].filter(Boolean);
      let score = Math.max(...names.map((x) => dice(ref, x)));
      const s = Math.max(...names.map((x) => seasonOf(x) || 1));
      if (season && season > 1) score += s === season ? 0.1 : -0.1;
      else if (s > 1) score -= 0.1;
      if (n.media_type === 'tv') score += 0.02;
      return {
        id: n.id,
        title: n.title,
        numEpisodes: n.num_episodes,
        mediaType: n.media_type,
        year: n.start_season && n.start_season.year,
        picture: n.main_picture && n.main_picture.medium,
        score: Math.min(1, Math.max(0, score)),
      };
    })
    .sort((a, b) => b.score - a.score);
}

async function malLookupInternal(info) {
  const s = await MAL.getSettings();
  if (!s.clientId) return { state: 'unconfigured' };
  if (!(await MAL.isLoggedIn())) return { state: 'disconnected' };
  const key = mapKey(info);
  const map = await getMap();
  let m = map[key];
  let score = 1;
  if (!m) {
    const cands = await malSearch(info.title, info);
    if (!cands.length) return { state: 'nomatch', key };
    const best = cands[0];
    score = best.score;
    m = { malId: best.id, title: best.title, offset: 0, confirmed: false };
  }
  const d = await MAL.api('/anime/' + m.malId, { query: { fields: 'num_episodes,my_list_status,main_picture' } });
  return {
    state: 'ok',
    key,
    score,
    mapping: { ...m, numEpisodes: d.num_episodes, picture: d.main_picture && (d.main_picture.medium || d.main_picture.large) },
    status: d.my_list_status || null,
  };
}

async function malLookup(info) {
  return malLookupInternal(info);
}

async function malSetMapping({ info, malId, title, offset }) {
  const map = await getMap();
  map[mapKey(info)] = { malId, title, offset: offset || 0, confirmed: true };
  await browser.storage.local.set({ malMap: map });
  return {};
}

async function malUpdate(info, { auto }) {
  if (!info || !info.episode) return { state: 'noepisode' };
  const lk = await malLookupInternal(info);
  if (lk.state !== 'ok') return { state: lk.state };
  if (auto && !lk.mapping.confirmed && lk.score < 0.75) {
    return { state: 'lowconfidence', title: lk.mapping.title };
  }
  let ep = info.episode + (lk.mapping.offset || 0);
  if (ep < 1) return { state: 'skipped', reason: 'Episode offset puts this before episode 1.' };
  const total = lk.mapping.numEpisodes || 0;
  if (total > 0) ep = Math.min(ep, total);

  const cur = lk.status;
  if (cur && cur.status === 'completed' && !cur.is_rewatching) return { state: 'uptodate', title: lk.mapping.title };
  if (cur && cur.num_episodes_watched >= ep && cur.status !== 'plan_to_watch') {
    return { state: 'uptodate', title: lk.mapping.title };
  }

  const status = total > 0 && ep >= total ? 'completed' : 'watching';
  await MAL.api(`/anime/${lk.mapping.malId}/my_list_status`, {
    method: 'PUT',
    form: { status, num_watched_episodes: String(ep) },
  });

  await persistGuess(lk);
  return { state: 'updated', title: lk.mapping.title, episode: ep, total, status };
}

async function persistGuess(lk) {
  if (lk.mapping.confirmed) return;
  const map = await getMap();
  map[lk.key] = { ...lk.mapping, confirmed: false };
  delete map[lk.key].numEpisodes;
  delete map[lk.key].picture;
  await browser.storage.local.set({ malMap: map });
}

async function malRate(info, score) {
  const lk = await malLookupInternal(info);
  if (lk.state !== 'ok') return { state: lk.state };
  const form = { score: String(score) };
  if (!lk.status) form.status = 'watching';
  await MAL.api(`/anime/${lk.mapping.malId}/my_list_status`, { method: 'PUT', form });
  await persistGuess(lk);
  return { state: 'rated', title: lk.mapping.title, score };
}

async function onEpisodeFinished(sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null) return {};
  const s = await MAL.getSettings();
  if (!s.autoUpdate) return {};
  let result;
  try {
    const info = await browser.tabs.sendMessage(tabId, { type: 'get-info' }, { frameId: 0 });
    result = await malUpdate(info, { auto: true });
    await malChanged(sender);
  } catch (e) {
    result = { state: 'error', reason: e.message || String(e) };
  }
  if (result.state === 'uptodate' || result.state === 'unconfigured' || result.state === 'disconnected') return {};
  try {
    await browser.tabs.sendMessage(tabId, { type: 'toast', result });
  } catch (e) { /* tab gone */ }
  return {};
}
