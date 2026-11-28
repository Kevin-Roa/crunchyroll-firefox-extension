// MyAnimeList auth + API helper. Loaded by the background page and the options page.
const MAL = (() => {
  const API = 'https://api.myanimelist.net/v2';
  const AUTH = 'https://myanimelist.net/v1/oauth2';
  const DEFAULTS = {
    clientId: '',
    autoUpdate: true,
    threshold: 85,
    commentSort: 'top',
    startCollapsed: false,
    useReddit: false, // try reddit.com's JSON first (many networks are blocked); default = archive only
    hotkey: 'd', // key that toggles the sidebar ('' = off)
    themeColor: '', // '' = Crunchyroll's own orange
  };

  async function getSettings() {
    const { settings } = await browser.storage.local.get('settings');
    return { ...DEFAULTS, ...(settings || {}) };
  }

  async function saveSettings(patch) {
    const s = await getSettings();
    await browser.storage.local.set({ settings: { ...s, ...patch } });
  }

  function rand(n) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
    return Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => chars[x % chars.length]).join('');
  }

  async function tokenRequest(params) {
    const s = await getSettings();
    const res = await fetch(AUTH + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: s.clientId, ...params }),
    });
    if (!res.ok) throw new Error('MAL token request failed (' + res.status + '): ' + (await res.text()));
    const t = await res.json();
    const malAuth = {
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      expires_at: Date.now() + Math.max(0, t.expires_in - 60) * 1000,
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
    });
  }

  async function logout() {
    await browser.storage.local.remove('malAuth');
  }

  async function isLoggedIn() {
    const { malAuth } = await browser.storage.local.get('malAuth');
    return !!(malAuth && malAuth.refresh_token);
  }

  async function accessToken(force) {
    const { malAuth } = await browser.storage.local.get('malAuth');
    if (!malAuth) throw new Error('Not connected to MyAnimeList.');
    if (force || Date.now() > malAuth.expires_at) {
      return (await tokenRequest({ grant_type: 'refresh_token', refresh_token: malAuth.refresh_token })).access_token;
    }
    return malAuth.access_token;
  }

  async function api(path, { method = 'GET', query, form } = {}) {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await accessToken(attempt > 0);
      const init = { method, headers: { Authorization: 'Bearer ' + token } };
      if (form) {
        init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = new URLSearchParams(form);
      }
      const res = await fetch(url, init);
      if (res.status === 401 && attempt === 0) continue;
      if (!res.ok) throw new Error('MAL API ' + res.status + ': ' + (await res.text()).slice(0, 200));
      return res.json();
    }
  }

  return { DEFAULTS, getSettings, saveSettings, login, logout, isLoggedIn, api };
})();
