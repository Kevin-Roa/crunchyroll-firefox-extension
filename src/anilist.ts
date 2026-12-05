// AniList auth (OAuth implicit grant) + GraphQL client. Loaded by the background script.
// AniList has no refresh tokens: the access token lasts about a year. When it is rejected it is dropped
// and the UI shows "disconnected" so the user can reconnect.
const ANILIST = (() => {
  'use strict';
  const GQL = 'https://graphql.anilist.co';
  const AUTH = 'https://anilist.co/api/v2/oauth/authorize';

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function rand(n: number) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => chars[x % chars.length]).join('');
  }

  const valid = (a: AuthToken | undefined) => !!(a && a.access_token && (!a.expires_at || Date.now() < a.expires_at));

  async function getAuth() {
    const { anilistAuth }: { anilistAuth?: AuthToken } = await browser.storage.local.get('anilistAuth');
    return valid(anilistAuth) ? anilistAuth : null;
  }

  async function isLoggedIn() { return !!(await getAuth()); }

  // { configured, connected, user } from storage only (no network).
  async function status() {
    const [s, a] = await Promise.all([CRR_SETTINGS.get(), getAuth()]);
    return { configured: !!s.anilistClientId, connected: !!a, user: (a && a.user) || null };
  }

  async function logout() {
    await browser.storage.local.remove('anilistAuth');
  }

  // ---- request queue / rate limits ----
  // All calls go through one queue. AniList answers 429 with Retry-After (seconds) and also reports
  // X-RateLimit-Remaining / X-RateLimit-Reset (unix seconds); when the budget is spent we wait it out.
  const queue = CRR_STATE_MACHINES.serialQueue();
  let budget: { phase: 'available' } | { phase: 'rate-limited' | 'cooldown'; until: number } = { phase: 'available' };
  function backoff(delay: number, phase: 'rate-limited' | 'cooldown') {
    budget = { phase, until: Date.now() + delay };
  }

  async function sendOnce<T>(query: string, variables: Record<string, unknown>, token: string | null): Promise<T> {
    for (let i = 0; i < 3; i++) {
      const wait = budget.phase === 'available' ? 0 : budget.until - Date.now();
      if (wait > 60e3) throw new Error(`AniList is rate limiting requests. Try again in ${Math.ceil(wait / 1000)}s.`);
      if (wait > 0) await sleep(wait);
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (token) headers.Authorization = 'Bearer ' + token;
      const res = await fetch(GQL, { method: 'POST', credentials: 'omit', headers, body: JSON.stringify({ query, variables }) });
      const left = parseInt(res.headers.get('x-ratelimit-remaining') || '', 10);
      const reset = parseInt(res.headers.get('x-ratelimit-reset') || '', 10);
      if (res.status === 429) {
        const after = parseInt(res.headers.get('retry-after') || '', 10);
        backoff((after > 0 ? after : 30) * 1000 + 250, 'rate-limited');
        continue;
      }
      if (left === 0 && reset > 0) backoff(Math.max(0, reset * 1000 - Date.now()) + 250, 'rate-limited');
      else backoff(250, 'cooldown');
      const j: { errors?: { status?: number; message?: string }[]; data?: unknown } | null = await res.json().catch((): null => null);
      const errs: { status?: number; message?: string }[] = (j && j.errors) || [];
      const authErr = res.status === 401 || errs.some((e) => e.status === 401 || /invalid token|unauthori[sz]ed/i.test(e.message || ''));
      if (token && authErr) {
        throw Object.assign(new Error('AniList session expired. Reconnect AniList.'), { auth: true });
      }
      if (!res.ok || !j || (errs.length && !j.data)) {
        throw new Error('AniList API ' + res.status + ': ' + ((errs[0] && errs[0].message) || 'unexpected response').slice(0, 200));
      }
      return j.data as T;
    }
    throw new Error('AniList is rate limiting requests. Try again in a minute.');
  }

  // auth: 'required' (throws when not connected), 'optional' (sends the token if there is one), false.
  async function gql<T = unknown>(query: string, variables: Record<string, unknown> = {}, { auth = 'required' }: { auth?: 'required' | 'optional' | false } = {}): Promise<T> {
    let token: string | null = null;
    if (auth) {
      const a = await getAuth();
      if (a) token = a.access_token;
      else if (auth === 'required') throw new Error('Not connected to AniList.');
    }
    const run = () => sendOnce<T>(query, variables, token);
    const p = queue.enqueue(run);
    try {
      return await p;
    } catch (e) {
      if (isTrackerAuthError(e)) {
        const { anilistAuth }: { anilistAuth?: AuthToken } = await browser.storage.local.get('anilistAuth');
        if (anilistAuth?.access_token === token) await logout();
      }
      throw e;
    }
  }

  async function login() {
    const s = await CRR_SETTINGS.get();
    if (!s.anilistClientId) throw new Error('Enter your AniList Client ID first.');
    const state = rand(24);
    const u = new URL(AUTH);
    u.search = new URLSearchParams({ client_id: s.anilistClientId, response_type: 'token', state }).toString();
    const resp = await browser.identity.launchWebAuthFlow({ url: u.href, interactive: true });
    const r = new URL(resp);
    const p = new URLSearchParams(r.hash.replace(/^#/, ''));
    const get = (k: string) => p.get(k) || r.searchParams.get(k);
    const back = get('state');
    if (back && back !== state) throw new Error('OAuth state mismatch.');
    const token = p.get('access_token');
    if (!token) throw new Error(get('error_description') || get('error') || 'Authorization was not granted.');
    const expiresIn = parseInt(p.get('expires_in') || '', 10);
    // Check the token and get the account name in one go.
    const data = await sendOnce<{ Viewer?: { id: number; name: string } }>('query { Viewer { id name } }', {}, token);
    const v = data && data.Viewer;
    if (!v) throw new Error('AniList did not return the account.');
    await browser.storage.local.set({
      anilistAuth: {
        access_token: token,
        expires_at: expiresIn > 0 ? Date.now() + Math.max(0, expiresIn - 3600) * 1000 : 0,
        user: v.name || null,
        userId: v.id,
      },
    });
  }

  return { login, logout, isLoggedIn, status, gql };
})();
