// MyAnimeList auth + API helper. Loaded by the background script (and possibly the options page).
// Settings live in CRR_SETTINGS (settings.js); getSettings/saveSettings are kept for compatibility.
const MAL = (() => {
  'use strict';
  const API = 'https://api.myanimelist.net/v2';
  const AUTH = 'https://myanimelist.net/v1/oauth2';

  const getSettings = () => CRR_SETTINGS.get();
  const saveSettings = (patch: Partial<Settings>) => CRR_SETTINGS.save(patch);

  function rand(n: number) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
    return Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => chars[x % chars.length]).join('');
  }

  // `user` (the account name) is fetched once at login and carried over on every token refresh.
  async function tokenRequest(params: Record<string, string>, user?: string | null) {
    const s = await getSettings();
    const res = await fetch(AUTH + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: s.clientId, ...params }),
    });
    if (!res.ok) throw new Error('MAL token request failed (' + res.status + '): ' + (await res.text()).slice(0, 200));
    const t: { access_token: string; refresh_token: string; expires_in: number } = await res.json();
    if (user === undefined) user = ((await browser.storage.local.get('malAuth')).malAuth || {}).user || null;
    const malAuth = {
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      expires_at: Date.now() + Math.max(0, t.expires_in - 60) * 1000,
      user,
    };
    await browser.storage.local.set({ malAuth });
    return malAuth;
  }

  async function login() {
    const s = await getSettings();
    if (!s.clientId) throw new Error('Enter your MAL Client ID first.');
    // MAL only supports the "plain" PKCE method: challenge === verifier.
    const verifier = rand(128);
    const state = rand(16);
    const redirect = browser.identity.getRedirectURL();
    const u = new URL(AUTH + '/authorize');
    u.search = new URLSearchParams({
      response_type: 'code',
      client_id: s.clientId,
      code_challenge: verifier,
      code_challenge_method: 'plain',
      state,
      redirect_uri: redirect,
    }).toString();
    const resp = await browser.identity.launchWebAuthFlow({ url: u.href, interactive: true });
    const r = new URL(resp);
    if (r.searchParams.get('state') !== state) throw new Error('OAuth state mismatch.');
    const code = r.searchParams.get('code');
    if (!code) throw new Error(r.searchParams.get('error_description') || 'Authorization was not granted.');
    await tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    }, null);
    // Account name for the popup / settings ("Connected as ..."). Not fatal if it fails.
    try {
      const me = await api<{ name?: string }>('/users/@me');
      const { malAuth }: { malAuth?: AuthToken } = await browser.storage.local.get('malAuth');
      if (malAuth && me && me.name) await browser.storage.local.set({ malAuth: { ...malAuth, user: me.name } });
    } catch (e) { /* stays connected without a name */ }
  }

  async function logout() {
    await browser.storage.local.remove('malAuth');
  }

  async function isLoggedIn() {
    const { malAuth }: { malAuth?: AuthToken } = await browser.storage.local.get('malAuth');
    return !!(malAuth && malAuth.refresh_token);
  }

  // { configured, connected, user } from storage only (no network).
  async function status() {
    const [s, { malAuth }]: [Settings, { malAuth?: AuthToken }] = await Promise.all([getSettings(), browser.storage.local.get('malAuth')]);
    const connected = !!(malAuth && malAuth.refresh_token);
    return { configured: !!s.clientId, connected, user: (connected && malAuth.user) || null };
  }

  // MAL rotates refresh tokens, so two refreshes racing each other would leave the loser with a revoked
  // token. Share one in-flight refresh between all callers.
  let refreshState: { phase: 'idle' } | { phase: 'refreshing'; promise: ReturnType<typeof tokenRequest> } = { phase: 'idle' };
  function refresh(refreshToken: string) {
    if (refreshState.phase === 'idle') {
      const promise = tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })
        .catch(async (e: unknown) => {
          // 400/401 = the grant was revoked or expired: forget it so the UI offers to reconnect.
          if (/\((400|401)\)/.test(crrErrorText(e))) {
            await browser.storage.local.remove('malAuth');
            throw new Error('MyAnimeList session expired. Reconnect in the extension settings.');
          }
          throw e;
        })
        .finally(() => { refreshState = { phase: 'idle' }; });
      refreshState = { phase: 'refreshing', promise };
    }
    return refreshState.promise;
  }

  async function accessToken(force: boolean) {
    if (refreshState.phase === 'refreshing') return (await refreshState.promise).access_token;
    const { malAuth }: { malAuth?: AuthToken } = await browser.storage.local.get('malAuth');
    if (!malAuth) throw new Error('Not connected to MyAnimeList.');
    if ((force || Date.now() > (malAuth.expires_at ?? 0)) && malAuth.refresh_token) return (await refresh(malAuth.refresh_token)).access_token;
    return malAuth.access_token;
  }

  async function api<T = unknown>(path: string, { method = 'GET', query, form }: { method?: string; query?: Record<string, string>; form?: Record<string, string> } = {}): Promise<T> {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await accessToken(attempt > 0);
      const headers: Record<string, string> = { Authorization: 'Bearer ' + token };
      const init: RequestInit = { method, headers };
      if (form) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = new URLSearchParams(form);
      }
      const res = await fetch(url, init);
      if (res.status === 401 && attempt === 0) continue;
      if (!res.ok) throw new Error('MAL API ' + res.status + ': ' + (await res.text()).slice(0, 200));
      return res.json();
    }
    throw new Error('MAL authentication retry failed.');
  }

  return {
    get DEFAULTS() { return CRR_SETTINGS.DEFAULTS; },
    getSettings, saveSettings, login, logout, isLoggedIn, status, api,
  };
})();
