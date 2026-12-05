// Background: Reddit, MyAnimeList and AniList logic. Content scripts, the popup and the options page talk
// to this via runtime messages. Runs as a service worker in Chrome and as an event page in Firefox
// (see scripts/build.mjs).
'use strict';

// Chrome service worker: load the shared helpers. (Firefox lists them in background.scripts instead.)
if (typeof importScripts === 'function') importScripts('compat.js', 'state-machines.js', 'settings.js', 'mal.js', 'anilist.js');

type RedditPost = { id: string; title: string; author: string; score: number; num_comments: number; created_utc: number; permalink: string; link_flair_text?: string; selftext_html?: string };
type RedditComment = { id: string; author: string; body_html?: string; score: number; score_hidden: boolean; created_utc: number; is_submitter: boolean; distinguished?: string; stickied: boolean; author_flair_text?: string; permalink?: string; parent_id: string; name?: string; replies?: RedditListing<RedditNode> | '' };
type RedditNode = { kind: 'more'; data: { id: string; count: number; children: string[]; parent_id: string; name?: string } } | { kind: 't1'; data: RedditComment };
type RedditListing<T> = { data: { children: T[] } };
type MalAnime = { id: number; title: string; num_episodes: number; media_type: string; start_season?: { year: number }; main_picture?: { medium?: string; large?: string }; alternative_titles?: { en?: string; synonyms?: string[] }; my_list_status?: TrackerStatus };
type AniListMedia = { id: number; title?: Partial<Record<'userPreferred' | 'romaji' | 'english' | 'native', string>>; synonyms?: string[]; episodes?: number; format?: string; seasonYear?: number; coverImage?: { medium?: string; large?: string }; siteUrl?: string; mediaListEntry?: TrackerStatus };
type AniListEntry = { Media?: AniListMedia };
type AniListSearch = { Page?: { media?: AniListMedia[] } };

const REDDIT = 'https://www.reddit.com';

crrOnMessage((msg, sender) => (msg && typeof msg.type === 'string' ? handle(msg, sender) : undefined));

// Both the inline panel (top frame) and the player sidebar (iframe) ask for the same data.
// Cache results and share in-flight requests so each thing is only fetched once.
// Results are also persisted in storage.local so the UI can show a (possibly outdated) copy immediately
// via { peek: true } and then revalidate.
const CACHE_MAX = 40, THREAD_MAX = 12;
let cacheChain = Promise.resolve();
type CachedValue<T> = { t: number; data: T };
const cacheGet = async <T = unknown>(key: string): Promise<CachedValue<T> | null> => {
  try { const k = 'c:' + key; return (await browser.storage.local.get(k))[k] || null; } catch (e) { return null; }
};
const cacheSet = (key: string, data: unknown) => (cacheChain = cacheChain.then(async () => {
  try {
    await browser.storage.local.set({ ['c:' + key]: { t: Date.now(), data } });
    const idx: string[] = (((await browser.storage.local.get('cIndex')).cIndex || []) as string[]).filter((x) => x !== key);
    idx.push(key); // newest last
    const drop: string[] = [];
    while (idx.length > CACHE_MAX) drop.push(...idx.splice(0, 1));
    const threads = idx.filter((x) => x.startsWith('gt|'));
    while (threads.length > THREAD_MAX) { const [old] = threads.splice(0, 1); idx.splice(idx.indexOf(old), 1); drop.push(old); }
    await browser.storage.local.set({ cIndex: idx });
    if (drop.length) await browser.storage.local.remove(drop.map((x) => 'c:' + x));
  } catch (e) { /* cache is best-effort */ }
}));
const cacheDropPrefix = (prefix: string) => (cacheChain = cacheChain.then(async () => {
  try {
    const idx: string[] = (await browser.storage.local.get('cIndex')).cIndex || [];
    const gone = idx.filter((x) => x.startsWith(prefix));
    if (!gone.length) return;
    await browser.storage.local.set({ cIndex: idx.filter((x) => !x.startsWith(prefix)) });
    await browser.storage.local.remove(gone.map((x) => 'c:' + x));
  } catch (e) { /* ignore */ }
}));
const keyOf = (m: ExtensionRequest) => {
  if (m.type === 'find-threads') return `ft|${m.title}|${m.episode}|${m.season}`;
  if (m.type === 'get-thread') return `gt|${m.id}|${m.sort}`;
  if (m.type === 'mal-lookup') return `ml|${m.info.seriesId}|${m.info.title}|${m.info.episode}|${m.info.season}`;
  if (m.type === 'al-lookup') return `al|${m.info.seriesId}|${m.info.title}|${m.info.episode}|${m.info.season}`;
  return null;
};

type CacheEntry<T> = { phase: 'loading' | 'ready'; t: number; v?: T; p: Promise<T> };
const memo = new Map<string, CacheEntry<unknown>>();
let trackerCacheGeneration = 0;
// `ttl` is ms or (data) => ms. Unless `fresh`, a result younger than its TTL is served from memory or from
// storage.local with NO network call - the main protection against rate limits, since the event page
// (and its memory) is unloaded often. The reload button passes fresh=true to force a refetch.
function cached<T>(key: string | null, ttl: number | ((data: T) => number), fresh: boolean | undefined, fn: () => Promise<T>, { persistRead = true } = {}): Promise<T> {
  if (key === null) return fn();
  const ttlFor = (d: T) => (typeof ttl === 'function' ? ttl(d) : ttl);
  const hit = memo.get(key) as CacheEntry<T> | undefined;
  if (hit && (hit.phase === 'loading' || (!fresh && hit.phase === 'ready' && hit.v !== undefined && Date.now() - hit.t < ttlFor(hit.v)))) return hit.p;
  const generation = trackerCacheGeneration;
  const cacheKey = key;
  const entry: CacheEntry<T> = { phase: 'loading', t: Date.now(), p: Promise.resolve().then(() => load(cacheKey)) };
  async function load(cacheKey: string) {
    if (!fresh && persistRead) {
      const d = await cacheGet<T>(cacheKey);
      if (d && Date.now() - d.t < ttlFor(d.data)) { entry.t = d.t; entry.v = d.data; entry.phase = 'ready'; return d.data; }
    }
    const v = await fn();
    entry.t = Date.now(); entry.v = v; entry.phase = 'ready';
    if ((!cacheKey.startsWith('ml|') && !cacheKey.startsWith('al|')) || generation === trackerCacheGeneration) cacheSet(cacheKey, v);
    return v;
  }
  memo.set(key, entry);
  entry.p.catch(() => { if (memo.get(key) === entry) memo.delete(key); });
  return entry.p;
}

const MIN = 60e3, HOUR = 3600e3;
// Reddit data is live, archive data is static: cache archive results much longer. Empty searches
// ("episode thread not up yet") are only trusted for a few minutes.
const findTtl = (d: DiscussionSearch) => (!d.bestId ? 5 * MIN : d.source === 'archive' ? 6 * HOUR : 30 * MIN);
const threadTtl = (d: DiscussionThread) => {
  const ageDays = (Date.now() / 1000 - d.post.created) / 86400;
  if (d.source === 'archive') return ageDays > 2 ? 24 * HOUR : 30 * MIN;
  return ageDays > 7 ? HOUR : 3 * MIN;
};
// Tracker lookups (MAL "ml|", AniList "al|") are cached briefly; drop them whenever logins, matches or
// list entries change so open panels show the new state.
function invalidateTrackers() {
  trackerCacheGeneration++;
  for (const k of [...memo.keys()]) if (k.startsWith('ml|') || k.startsWith('al|')) memo.delete(k);
  cacheDropPrefix('ml|');
  return cacheDropPrefix('al|');
}
const invalidateMal = invalidateTrackers;
// Notify every open view, including the toolbar popup (which has no sender.tab).
async function malChanged() {
  await invalidateTrackers();
  await browser.storage.local.set({ trackerRevision: Date.now() + ':' + Math.random() });
}

// Logins can also happen from the options page / popup: drop cached lookups when a login or a client ID
// changes (open panels watch the same storage keys and reload themselves).
browser.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local') return;
  const flip = (c?: browser.storage.StorageChange) => c && !!(c.oldValue && (c.oldValue.access_token || c.oldValue.refresh_token)) !== !!(c.newValue && (c.newValue.access_token || c.newValue.refresh_token));
  const ids = (c?: browser.storage.StorageChange) => c && JSON.stringify([(c.oldValue || {}).clientId, (c.oldValue || {}).anilistClientId]) !== JSON.stringify([(c.newValue || {}).clientId, (c.newValue || {}).anilistClientId]);
  if (flip(ch.malAuth) || flip(ch.anilistAuth) || ids(ch.settings)) invalidateTrackers();
});

const TRACKERS = { mal: MAL, anilist: ANILIST };
// Serialize tracker mutations per service. Lookups remain shared and read-only.
const trackerCommands = {
  mal: CRR_STATE_MACHINES.serialQueue(),
  anilist: CRR_STATE_MACHINES.serialQueue(),
};

function changeTracker<T>(name: Tracker, effect: () => Promise<T>) {
  return trackerCommands[name].enqueue(async () => {
    const result = await effect();
    await malChanged();
    return result;
  });
}

function changeAccount(name: Tracker, action: 'login' | 'logout') {
  const tracker = trackerApi(name);
  return changeTracker(name, async () => {
    await tracker[action]();
    return { ok: true };
  });
}
function trackerApi(name: Tracker) {
  const t = Object.prototype.hasOwnProperty.call(TRACKERS, name) ? TRACKERS[name] : null;
  if (!t) throw new Error('Unknown tracker: ' + name);
  return t;
}

async function handle(msg: ExtensionRequest, sender: browser.runtime.MessageSender) {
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

    // ---- tracker accounts (popup / options / panel) ----
    case 'tracker-status': {
      const [mal, anilist] = await Promise.all([MAL.status(), ANILIST.status()]);
      return { mal, anilist };
    }
    case 'tracker-login':
      // Runs here (not in the popup) so the auth window survives the popup closing.
      return changeAccount(msg.tracker, 'login');
    case 'tracker-logout':
      return changeAccount(msg.tracker, 'logout');

    // ---- MyAnimeList ----
    case 'mal-lookup':
      // short-lived and cheap: never wait on storage reads (which can queue behind big thread writes)
      return cached(keyOf(msg), 60e3, msg.fresh, () => malLookup(msg.info), { persistRead: false });
    case 'mal-link-match': {
      // exact match from a myanimelist.net/anime/<id> link found in the Reddit post
      const id = malIdFrom(msg.url);
      if (!id) return { ok: false };
      const c = await malById(id);
      return changeTracker('mal', async () => {
        await malSetMapping({ info: msg.info, malId: c.id, title: c.title, offset: 0 });
        return { ok: true };
      });
    }
    case 'mal-search': return { results: await malSearch(msg.q, msg.info) };
    case 'mal-set-mapping': return changeTracker('mal', () => malSetMapping(msg));
    case 'mal-update': return changeTracker('mal', () => malUpdate(msg.info, { auto: false }));
    case 'mal-rate': return changeTracker('mal', () => malRate(msg.info, msg.score));

    // ---- AniList (same shapes as the MAL messages; ids are AniList media ids) ----
    case 'al-lookup':
      return cached(keyOf(msg), 60e3, msg.fresh, () => alLookup(msg.info), { persistRead: false });
    case 'al-link-match': {
      const id = alIdFrom(msg.url);
      if (!id) return { ok: false };
      const c = await alById(id);
      if (!c) return { ok: false };
      return changeTracker('anilist', async () => {
        await alSetMapping({ info: msg.info, alId: c.id, title: c.title, offset: 0 });
        return { ok: true };
      });
    }
    case 'al-search': return { results: await alSearch(msg.q, msg.info) };
    case 'al-set-mapping': return changeTracker('anilist', () => alSetMapping(msg));
    case 'al-update': return changeTracker('anilist', () => alUpdate(msg.info, { auto: false }));
    case 'al-rate': return changeTracker('anilist', () => alRate(msg.info, msg.score));

    case 'episode-finished': return onEpisodeFinished(sender);
    case 'open-options': await browser.runtime.openOptionsPage(); return {};
  }
  return {}; // unknown message type
}

// ---------- text helpers ----------

const STOP = new Set(['the', 'a', 'an', 'of', 'no', 'wa', 'ga', 'to', 'ni', 'wo', 'de', 'and', 'in', 'season', 'part', 'cour']);

function norm(s: string) {
  return (s || '')
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokens(s: string) {
  return norm(s).split(' ').filter((t) => t && !STOP.has(t));
}

function dice(a: string, b: string) {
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

function seasonOf(text: string) {
  const m = (text || '').match(/season\s*(\d+)/i) || (text || '').match(/(\d+)(?:st|nd|rd|th)\s+season/i);
  return m ? parseInt(m[1], 10) : null;
}

// ---------- Reddit ----------

// Reddit's public JSON endpoints, fetched directly and anonymously (no cookies). Many networks block them,
// so this is opt-in ("Try reddit.com first" in settings) with the archive as fallback. All Reddit traffic
// goes through one queue, spaced >= 1.1s apart, with Retry-After honoured on 429.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let lastRedditAt = 0, redditQueue = CRR_STATE_MACHINES.serialQueue();

async function rjOnce(url: string): Promise<unknown> {
  let status = 0;
  for (let i = 0; i < 3; i++) {
    const gap = 1100 - (Date.now() - lastRedditAt);
    if (gap > 0) await sleep(gap);
    let res: Response | null = null;
    try { res = await fetch(url, { credentials: 'omit', headers: { Accept: 'application/json' } }); } catch (e) { /* network error */ }
    lastRedditAt = Date.now();
    status = res ? res.status : 0;
    if (res && res.ok) {
      try { return await res.json(); } catch (e) { status = -1; break; }
    }
    if (status !== 429) break;
    await sleep(Math.min(20, parseInt(res?.headers.get('retry-after') || '', 10) || 5) * 1000);
  }
  if (status === 429) throw new Error('Reddit is rate limiting requests. Try again in a minute.');
  throw new Error(status === -1 ? 'Reddit returned an unexpected response.' : `Reddit blocked the request (HTTP ${status}).`);
}

const rj = <T>(url: string) => redditQueue.enqueue(() => rjOnce(url) as Promise<T>);

async function searchSub(q: string) {
  const u = new URL(REDDIT + '/r/anime/search.json');
  u.search = new URLSearchParams({ q, restrict_sr: '1', sort: 'relevance', t: 'all', limit: '100', raw_json: '1' }).toString();
  const j = await rj<RedditListing<{ data: RedditPost }>>(u.href);
  return (j.data.children || []).map((c) => c.data);
}

// ---- Archive fallback (Arctic Shift): public Reddit archive, used when reddit.com blocks us ----
const ARCHIVE = 'https://arctic-shift.photon-reddit.com';
let redditDownUntil = 0; // after a Reddit failure, go straight to the archive for a few minutes

// The archive answers 422 "Timeout. Maybe slow down" with an x-ratelimit-reset header (seconds until its
// window reopens). Every call goes through one queue; after a rejection we sleep for exactly that long
// instead of retrying quickly (quick retries just extend the penalty).
let archiveQueue = CRR_STATE_MACHINES.serialQueue(), archiveNextAt = 0;

async function ajOnce(path: string, params: Record<string, string>) {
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
      const reset = parseInt(res.headers.get('x-ratelimit-reset') || '', 10);
      const left = parseInt(res.headers.get('x-ratelimit-remaining') || '', 10);
      const j: { data?: unknown; error?: string } = await res.json().catch(() => ({}));
      if (res.ok && j.data !== undefined && j.data !== null) {
        if (left === 0 && reset > 0) archiveNextAt = Date.now() + Math.min(reset, 60) * 1000 + 250;
        return j.data;
      }
      err = j.error || 'HTTP ' + res.status;
      archiveNextAt = Date.now() + (reset > 0 ? Math.min(reset, 60) * 1000 + 250 : 4000 * (i + 1));
    } catch (e) { err = crrErrorText(e); archiveNextAt = Date.now() + 4000 * (i + 1); }
  }
  throw new Error(err);
}

const aj = <T>(path: string, params: Record<string, string>) => archiveQueue.enqueue(() => ajOnce(path, params) as Promise<T>);

async function redditCandidates(title: string, episode: number | null) {
  const short = title.split(/\s[:\-–—]\s|:/)[0].trim();
  const queries = [...new Set([
    episode ? `${title} episode ${episode} discussion` : `${title} discussion`,
    `${short} discussion`,
    title,
  ])];
  // One at a time (the queue serializes them anyway); if the first one fails Reddit is unreachable, so
  // stop right away and let the caller fall back instead of repeating the same failure.
  const out: RedditPost[] = [];
  for (const q of queries) {
    try { out.push(...(await searchSub(q))); }
    catch (e) { if (!out.length) throw e; break; }
  }
  return out;
}

async function archiveCandidates(title: string) {
  const data = await aj<RedditPost[]>('/api/posts/search', {
    subreddit: 'anime', author: 'AutoLovepon', title, limit: '100', sort: 'desc',
    fields: 'id,title,author,score,num_comments,created_utc,link_flair_text',
  });
  return data.map((p) => ({ ...p, permalink: `/r/anime/comments/${p.id}/` }));
}

// Reddit's .json endpoints are blocked on some networks ("blocked by network security", even in the address
// bar), so the archive is the default source. Reddit is only tried when the "Try Reddit first" setting is on.
const redditEnabled = async () => !!(await CRR_SETTINGS.get()).useReddit;

async function findThreads(title: string, episode: number | null, season: number | null) {
  let list: RedditPost[] | null = null, source: DiscussionSource = 'reddit', redditErr: unknown;
  if (Date.now() >= redditDownUntil && (await redditEnabled())) {
    try { list = await redditCandidates(title, episode); }
    catch (e) { redditErr = e; redditDownUntil = Date.now() + 5 * 60e3; }
  }
  if (!list) {
    source = 'archive';
    try { list = await archiveCandidates(title); }
    catch (e) { throw new Error(redditErr ? `Reddit failed (${crrErrorText(redditErr)}) and the archive failed: ${crrErrorText(e)}` : `The archive failed: ${crrErrorText(e)}`); }
  }
  return { ...rankPosts(list, title, episode, season), source };
}

function rankPosts(list: RedditPost[], title: string, episode: number | null, season: number | null) {
  const byId = new Map<string, RedditPost>();
  for (const p of list) byId.set(p.id, p);

  const want = tokens(title);
  const posts: (DiscussionPost & { overlap: number; ep: number | null; season: number })[] = [];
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
  const seasonRank = (p: DiscussionPost) => (p.season === wantSeason ? 0 : 1);
  const exact = posts.filter((p) => p.ep === episode).sort((a, b) =>
    seasonRank(a) - seasonRank(b) || b.overlap - a.overlap || b.numComments - a.numComments);
  const otherEps = posts.filter((p) => p.ep != null && p.ep !== episode).sort((a, b) =>
    seasonRank(a) - seasonRank(b) || (a.ep || 0) - (b.ep || 0));
  const other = posts.filter((p) => p.ep == null).sort((a, b) => b.numComments - a.numComments);

  return { bestId: exact[0] ? exact[0].id : null, exact, otherEps, other };
}

function mapComment(c: RedditNode): DiscussionNode | null {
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
    replies: d.replies && d.replies.data ? d.replies.data.children.map(mapComment).filter((node) => node !== null) : [],
  };
}

function sortTree(nodes: DiscussionNode[], sort: CommentSort) {
  const keys: Record<CommentSort, (c: DiscussionComment) => number> = { new: (c) => -c.created, old: (c) => c.created, controversial: (c) => c.score, top: (c) => -(c.score || 0) };
  const key = keys[sort] || keys.top;
  nodes.sort((a, b) => Number(a.kind === 'more') - Number(b.kind === 'more') || (a.kind === 'more' || b.kind === 'more' ? 0 : key(a) - key(b)));
  for (const n of nodes) if (n.kind === 'c') sortTree(n.replies, sort);
  return nodes;
}

function mapPost(p: RedditPost) {
  return {
    id: p.id, title: p.title, author: p.author, score: p.score, numComments: p.num_comments,
    created: p.created_utc, permalink: p.permalink || `/r/anime/comments/${p.id}/`,
    html: p.selftext_html || '', flair: p.link_flair_text || '',
  };
}

async function getThread(id: string, sort: CommentSort): Promise<DiscussionThread> {
  if (Date.now() >= redditDownUntil && (await redditEnabled())) {
    try {
      const u = new URL(`${REDDIT}/comments/${encodeURIComponent(id)}.json`);
      u.search = new URLSearchParams({ sort: sort || 'top', limit: '500', raw_json: '1' }).toString();
      const [postL, comL] = await rj<[RedditListing<{ data: RedditPost }>, RedditListing<RedditNode>]>(u.href);
      return { source: 'reddit', post: mapPost(postL.data.children[0].data), comments: comL.data.children.map(mapComment).filter((node) => node !== null) };
    } catch (e) { redditDownUntil = Date.now() + 5 * 60e3; }
  }
  const [posts, tree] = await Promise.all([
    aj<RedditPost[]>('/api/posts/ids', { ids: id, md2html: 'true' }),
    aj<RedditNode[]>('/api/comments/tree', { link_id: 't3_' + id, limit: '1500', md2html: 'true' }),
  ]);
  if (!posts.length) throw new Error('Post not found in the archive.');
  return {
    source: 'archive',
    post: mapPost(posts[0]),
    comments: sortTree(tree.map(mapComment).filter((node) => node !== null), sort || 'top'),
  };
}

async function moreChildren(linkId: string, children: string[], sort: CommentSort, parentId: string, source: DiscussionSource) {
  const batch = children.slice(0, 100);
  if (source === 'archive') {
    const isPost = !parentId || parentId.startsWith('t3_');
    const params: Record<string, string> = { link_id: 't3_' + linkId, limit: '2000', start_breadth: '1000', start_depth: '50', md2html: 'true' };
    if (!isPost) params.parent_id = parentId;
    const tree = (await aj<RedditNode[]>('/api/comments/tree', params)).map(mapComment).filter((node) => node !== null);
    const siblings = isPost ? tree : (tree[0]?.kind === 'c' && tree[0].replies) || [];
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
  const j = await rj<{ json?: { data?: { things?: RedditNode[] } } }>(u.href);
  const things = (j.json && j.json.data && j.json.data.things) || [];
  const nodes = things.map((t) => ({ raw: t.data, node: mapComment(t) })).flatMap(({ raw, node }) => node ? [{ raw, node }] : []);
  const byName = new Map<string, DiscussionComment>();
  for (const { raw, node } of nodes) if (node.kind === 'c') byName.set('t1_' + node.id, node);
  const roots: DiscussionNode[] = [];
  for (const { raw, node } of nodes) {
    const parent = byName.get(raw.parent_id);
    if (parent) parent.replies.push(node);
    else roots.push(node);
  }
  return { nodes: roots, remaining: children.slice(100) };
}

// ---------- trackers: shared ----------

// Per-series key for the stored matches (malMap / anilistMap share it).
const mapKey = (info: EpisodeContext) => info.seriesId || 'title:' + norm(info.title);

// Title similarity of a search result to the Crunchyroll series (0..1), with a season bonus/penalty.
function matchScore(names: string[], info: EpisodeContext, q: string, isTv: boolean) {
  const ref = (info && info.title) || q;
  const season = info && info.season;
  let score = Math.max(0, ...names.map((x) => dice(ref, x)));
  const s = Math.max(1, ...names.map((x) => seasonOf(x) || 1));
  if (season && season > 1) score += s === season ? 0.1 : -0.1;
  else if (s > 1) score -= 0.1;
  if (isTv) score += 0.02;
  return Math.min(1, Math.max(0, score));
}

// The search APIs want 3..64 characters.
function searchQuery(q: string) {
  let query = (q || '').trim().slice(0, 64);
  if (query.length < 3) query = (query + '   ').slice(0, 3);
  return query;
}
const shortTitle = (q: string) => q.split(/\s[:\-–—]\s|:/)[0].trim();

// ---------- MyAnimeList ----------

async function getMap(): Promise<Record<string, TrackerMapping>> {
  return (await browser.storage.local.get('malMap')).malMap || {};
}

const malIdFrom = (s: string) => {
  const m = /myanimelist\.net\/anime\/(\d+)/i.exec(s || '');
  return m ? m[1] : null;
};

async function malById(id: string) {
  const n = await MAL.api<MalAnime>('/anime/' + id, { query: { fields: 'num_episodes,media_type,start_season,main_picture' } });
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

async function malSearch(q: string, info: EpisodeContext) {
  const linkId = malIdFrom(q) || (/^\s*\d{1,7}\s*$/.test(q || '') ? String(q).trim() : null);
  if (linkId) {
    try { return [await malById(linkId)]; } catch (e) { return []; }
  }
  const query = searchQuery(q);
  const fields = 'alternative_titles,num_episodes,media_type,start_season,main_picture';
  let data = await MAL.api<{ data?: { node: MalAnime }[] }>('/anime', { query: { q: query, limit: '10', fields } });
  let items = (data.data || []).map((d) => d.node);
  if (!items.length) {
    const short = shortTitle(query);
    if (short && short !== query && short.length >= 3) {
      data = await MAL.api<{ data?: { node: MalAnime }[] }>('/anime', { query: { q: short, limit: '10', fields } });
      items = (data.data || []).map((d) => d.node);
    }
  }
  return items
    .map((n) => {
      const names = [n.title, n.alternative_titles && n.alternative_titles.en, ...((n.alternative_titles && n.alternative_titles.synonyms) || [])].filter((item): item is string => typeof item === 'string' && item !== '');
      return {
        id: n.id,
        title: n.title,
        numEpisodes: n.num_episodes,
        mediaType: n.media_type,
        year: n.start_season && n.start_season.year,
        picture: n.main_picture && n.main_picture.medium,
        score: matchScore(names, info, q, n.media_type === 'tv'),
      };
    })
    .sort((a, b) => b.score - a.score);
}

async function malLookup(info: EpisodeContext) {
  const s = await CRR_SETTINGS.get();
  if (!s.clientId) return { state: 'unconfigured' as const };
  if (!(await MAL.isLoggedIn())) return { state: 'disconnected' as const };
  const key = mapKey(info);
  const map = await getMap();
  let m = map[key];
  let score = 1;
  if (!m) {
    const cands = await malSearch(info.title, info);
    if (!cands.length) return { state: 'nomatch' as const, key };
    const best = cands[0];
    score = best.score;
    m = { malId: best.id, title: best.title, offset: 0, confirmed: false };
  }
  const d = await MAL.api<MalAnime>('/anime/' + m.malId, { query: { fields: 'num_episodes,my_list_status,main_picture' } });
  return {
    state: 'ok' as const,
    key,
    score,
    mapping: { ...m, numEpisodes: d.num_episodes, picture: d.main_picture && (d.main_picture.medium || d.main_picture.large) },
    status: d.my_list_status || null,
  };
}

async function malSetMapping({ info, malId, title, offset }: { info: EpisodeContext; malId: number; title: string; offset: number }) {
  const map = await getMap();
  map[mapKey(info)] = { malId, title, offset: offset || 0, confirmed: true };
  await browser.storage.local.set({ malMap: map });
  return {};
}

async function malUpdate(info: EpisodeContext | null, { auto }: { auto: boolean }) {
  const T = { tracker: 'mal' as const };
  if (!info || !info.episode) return { ...T, state: 'noepisode' };
  const lk = await malLookup(info);
  if (lk.state !== 'ok') return { ...T, state: lk.state };
  const cur = lk.status;
  const decision = CRR_STATE_MACHINES.episodeUpdate({ episode: info.episode }, lk, auto, {
    finished: cur?.status === 'completed' && !cur.is_rewatching,
    progress: cur?.num_episodes_watched,
    planned: cur?.status === 'plan_to_watch',
  });
  if (decision.phase === 'skipped') return { ...T, state: 'skipped', reason: 'Episode offset puts this before episode 1.' };
  if (decision.phase !== 'save') return { ...T, state: decision.phase, title: lk.mapping.title };
  const { episode: ep, total, completed } = decision;
  const status = completed ? 'completed' : 'watching';
  await MAL.api(`/anime/${lk.mapping.malId}/my_list_status`, {
    method: 'PUT',
    form: { status, num_watched_episodes: String(ep) },
  });

  await persistGuess('malMap', lk);
  return { ...T, state: 'updated', title: lk.mapping.title, episode: ep, total, status };
}

// Remember an automatic match once it has been used for a write, so it stays stable.
async function persistGuess(storeKey: 'malMap', lk: Extract<TrackerLookup, { state: 'ok' }>) {
  if (lk.mapping.confirmed) return;
  const map: Record<string, TrackerMapping> = (await browser.storage.local.get(storeKey))[storeKey] || {};
  map[lk.key] = { ...lk.mapping, confirmed: false };
  delete map[lk.key].numEpisodes;
  delete map[lk.key].picture;
  delete map[lk.key].url;
  await browser.storage.local.set({ [storeKey]: map });
}

async function malRate(info: EpisodeContext, score: number) {
  const lk = await malLookup(info);
  if (lk.state !== 'ok') return { tracker: 'mal', state: lk.state };
  const form: Record<string, string> = { score: String(score) };
  if (!lk.status) form.status = 'watching';
  await MAL.api(`/anime/${lk.mapping.malId}/my_list_status`, { method: 'PUT', form });
  await persistGuess('malMap', lk);
  return { tracker: 'mal', state: 'rated', title: lk.mapping.title, score };
}

// ---------- AniList ----------

const AL_MEDIA = 'id idMal title { romaji english native userPreferred } synonyms episodes format seasonYear coverImage { medium large } siteUrl';
const alTitle = (m: AniListMedia) => (m.title && (m.title.userPreferred || m.title.romaji || m.title.english || m.title.native)) || String(m.id);

const alIdFrom = (s: string) => {
  const m = /anilist\.co\/anime\/(\d+)/i.exec(s || '');
  return m ? m[1] : null;
};

async function getAlMap(): Promise<Record<string, TrackerMapping>> {
  return (await browser.storage.local.get('anilistMap')).anilistMap || {};
}

function alCandidate(m: AniListMedia, score: number) {
  return {
    id: m.id,
    title: alTitle(m),
    numEpisodes: m.episodes,
    mediaType: m.format ? m.format.toLowerCase().replace(/_/g, ' ') : '',
    year: m.seasonYear,
    picture: m.coverImage && m.coverImage.medium,
    score,
  };
}

async function alById(id: string) {
  const d = await ANILIST.gql<AniListEntry>(`query ($id: Int) { Media(id: $id, type: ANIME) { ${AL_MEDIA} } }`, { id: parseInt(id, 10) }, { auth: 'optional' });
  return d.Media ? alCandidate(d.Media, 1) : null;
}

async function alSearch(q: string, info: EpisodeContext) {
  const linkId = alIdFrom(q) || (/^\s*\d{1,7}\s*$/.test(q || '') ? String(q).trim() : null);
  if (linkId) {
    try { const c = await alById(linkId); return c ? [c] : []; } catch (e) { return []; }
  }
  const query = searchQuery(q);
  const SEARCH = `query ($q: String) { Page(perPage: 10) { media(search: $q, type: ANIME, sort: SEARCH_MATCH) { ${AL_MEDIA} } } }`;
  let items = ((await ANILIST.gql<AniListSearch>(SEARCH, { q: query }, { auth: 'optional' })).Page || {}).media || [];
  if (!items.length) {
    const short = shortTitle(query);
    if (short && short !== query && short.length >= 3) {
      items = ((await ANILIST.gql<AniListSearch>(SEARCH, { q: short }, { auth: 'optional' })).Page || {}).media || [];
    }
  }
  return items
    .map((m) => {
      const names = [m.title && m.title.romaji, m.title && m.title.english, ...(m.synonyms || [])].filter((item): item is string => typeof item === 'string' && item !== '');
      return alCandidate(m, matchScore(names, info, q, m.format === 'TV'));
    })
    .sort((a, b) => b.score - a.score);
}

const AL_ENTRY = `query ($id: Int, $idMal: Int) {
  Media(id: $id, idMal: $idMal, type: ANIME) {
    ${AL_MEDIA}
    mediaListEntry { id status progress repeat score(format: POINT_10) }
  }
}`;

// A rejected token has already been dropped by ANILIST.gql: report it as disconnected.
async function alLookup(info: EpisodeContext) {
  try { return await alLookupInner(info); } catch (e) { if (isTrackerAuthError(e)) return { state: 'disconnected' as const }; throw e; }
}

async function alLookupInner(info: EpisodeContext) {
  const s = await CRR_SETTINGS.get();
  if (!s.anilistClientId) return { state: 'unconfigured' as const };
  if (!(await ANILIST.isLoggedIn())) return { state: 'disconnected' as const };
  const key = mapKey(info);
  const malM = (await getMap())[key];
  let m: TrackerMapping | null = (await getAlMap())[key];
  // A match derived from the MAL match is dropped once the MAL match changes.
  if (m && m.fromMal) m = malM && malM.confirmed && String(malM.malId) === String(m.fromMal) ? { ...m, offset: malM.offset || 0 } : null;
  let score = 1;
  let media: AniListMedia | null | undefined = null;
  if (m) {
    media = (await ANILIST.gql<AniListEntry>(AL_ENTRY, { id: m.alId })).Media;
  } else if (malM && malM.confirmed) {
    // The user confirmed the MAL match: AniList media carry the MAL id, so use it.
    media = (await ANILIST.gql<AniListEntry>(AL_ENTRY, { idMal: Number(malM.malId) }).catch((): AniListEntry => ({}))).Media || null;
    if (media) m = { alId: media.id, title: alTitle(media), offset: malM.offset || 0, confirmed: true, fromMal: malM.malId };
  }
  if (!media) {
    const cands = await alSearch(info.title, info);
    if (!cands.length) return { state: 'nomatch' as const, key };
    const best = cands[0];
    score = best.score;
    m = { alId: best.id, title: best.title, offset: 0, confirmed: false };
    media = (await ANILIST.gql<AniListEntry>(AL_ENTRY, { id: best.id })).Media;
  }
  if (!media || !m) return { state: 'nomatch' as const, key };
  const e = media.mediaListEntry;
  return {
    state: 'ok' as const,
    key,
    score,
    mapping: {
      ...m,
      numEpisodes: media.episodes || 0,
      picture: media.coverImage && (media.coverImage.medium || media.coverImage.large),
      url: media.siteUrl || 'https://anilist.co/anime/' + media.id,
    },
    // status: CURRENT | PLANNING | COMPLETED | DROPPED | PAUSED | REPEATING; score: 0-10
    status: e ? { status: e.status, progress: e.progress || 0, score: e.score || 0, repeat: e.repeat || 0 } : null,
  };
}

async function alSetMapping({ info, alId, title, offset }: { info: EpisodeContext; alId: number; title: string; offset: number }) {
  const map = await getAlMap();
  map[mapKey(info)] = { alId: Number(alId), title, offset: offset || 0, confirmed: true };
  await browser.storage.local.set({ anilistMap: map });
  return {};
}

// Persist the match once it is used for a write. A MAL-derived match is stored too (it carries
// fromMal, so it is discarded if the MAL match changes later).
async function alPersist(lk: Extract<TrackerLookup, { state: 'ok' }>) {
  if (lk.mapping.confirmed && !lk.mapping.fromMal) return;
  const map = await getAlMap();
  const { alId, title, offset, confirmed, fromMal } = lk.mapping;
  map[lk.key] = { alId, title, offset: offset || 0, confirmed: !!confirmed, ...(fromMal ? { fromMal } : {}) };
  await browser.storage.local.set({ anilistMap: map });
}

const AL_SAVE = `mutation ($mediaId: Int, $progress: Int, $status: MediaListStatus, $repeat: Int, $scoreRaw: Int) {
  SaveMediaListEntry(mediaId: $mediaId, progress: $progress, status: $status, repeat: $repeat, scoreRaw: $scoreRaw) { id status progress }
}`;

async function alUpdate(info: EpisodeContext | null, { auto }: { auto: boolean }) {
  const T = { tracker: 'anilist' as const };
  if (!info || !info.episode) return { ...T, state: 'noepisode' };
  const lk = await alLookup(info);
  if (lk.state !== 'ok') return { ...T, state: lk.state };
  const cur = lk.status;
  const mediaId = lk.mapping.alId;
  if (!mediaId) return { ...T, state: 'nomatch' };
  const decision = CRR_STATE_MACHINES.episodeUpdate({ episode: info.episode }, lk, auto, {
    finished: cur?.status === 'COMPLETED',
    progress: cur?.progress,
    planned: cur?.status === 'PLANNING',
  });
  if (decision.phase === 'skipped') return { ...T, state: 'skipped', reason: 'Episode offset puts this before episode 1.' };
  if (decision.phase !== 'save') return { ...T, state: decision.phase, title: lk.mapping.title };
  const { episode: ep, total, completed } = decision;
  const rewatch = cur?.status === 'REPEATING';
  const done = completed;
  const vars: Record<string, number | string> = { mediaId, progress: ep, status: done ? 'COMPLETED' : rewatch ? 'REPEATING' : 'CURRENT' };
  if (done && rewatch) vars.repeat = (cur.repeat || 0) + 1; // finished another rewatch
  await ANILIST.gql(AL_SAVE, vars);

  await alPersist(lk);
  return { ...T, state: 'updated', title: lk.mapping.title, episode: ep, total, status: done ? 'completed' : 'watching' };
}

async function alRate(info: EpisodeContext, score: number) {
  const lk = await alLookup(info);
  if (lk.state !== 'ok') return { tracker: 'anilist', state: lk.state };
  // scoreRaw is always 0-100, whatever score format the user picked on AniList.
  if (!lk.mapping.alId) return { tracker: 'anilist', state: 'nomatch' };
  const vars: Record<string, number | string> = { mediaId: lk.mapping.alId, scoreRaw: Math.max(0, Math.min(10, score | 0)) * 10 };
  if (!lk.status) vars.status = 'CURRENT';
  await ANILIST.gql(AL_SAVE, vars);
  await alPersist(lk);
  return { tracker: 'anilist', state: 'rated', title: lk.mapping.title, score };
}

// ---------- episode finished: update every connected tracker ----------

async function onEpisodeFinished(sender: browser.runtime.MessageSender) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null) return {};
  const s = await CRR_SETTINGS.get();
  if (!s.autoUpdate) return {};
  const [mal, anilist] = await Promise.all([MAL.status(), ANILIST.status()]);
  const todo: ['mal' | 'anilist', typeof malUpdate | typeof alUpdate][] = [];
  if (mal.configured && mal.connected) todo.push(['mal', malUpdate]);
  if (anilist.configured && anilist.connected) todo.push(['anilist', alUpdate]);
  if (!todo.length) return {};
  let info: EpisodeContext | null = null;
  try { info = await browser.tabs.sendMessage(tabId, { type: 'get-info' }, { frameId: 0 }); } catch (e) { /* treated as "no episode" */ }
  // Independent: one tracker failing never blocks the other.
  const runs = todo.map(async ([tracker, update]) => {
    try { return await trackerCommands[tracker].enqueue<TrackerResult>(() => update(info, { auto: true })); }
    catch (e) { return { tracker, state: 'error', reason: crrErrorText(e) || String(e) }; }
  });
  // (only connected trackers run, so 'disconnected' here means the session just expired: say so)
  const quiet = new Set(['uptodate', 'unconfigured']);
  const all = await Promise.all(runs);
  await malChanged();
  let results = all.filter((r) => !quiet.has(r.state));
  if (all.length > 1 && results.length && all.every(r => r.state === 'updated' || r.state === 'uptodate')) results = all;
  // Both trackers would say the same thing about a missing episode number: say it once.
  if (results.length > 1 && results.every((r) => r.state === 'noepisode')) results = [results[0]];
  if (!results.length) return {};
  const result = results.length === 1 ? results[0] : { state: 'multi', results };
  try {
    await browser.tabs.sendMessage(tabId, { type: 'toast', result });
  } catch (e) { /* tab gone */ }
  return {};
}
