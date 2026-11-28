// Runs only on https://www.reddit.com/robots.txt - the hidden "proxy tab" the background script opens.
// A same-origin fetch from here is indistinguishable from the user's own browsing (first-party cookies,
// real browser TLS/headers), which is what Reddit's anti-bot checks require. The background script sends
// { type: 'reddit-proxy', url } and gets { status, body, retry } back.
'use strict';
browser.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'reddit-proxy') return undefined;
  return (async () => {
    const u = new URL(msg.url);
    if (u.origin !== location.origin) return { status: 0, error: 'cross-origin request refused' };
    const res = await fetch(u.href, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    const retry = parseInt(res.headers.get('retry-after') || res.headers.get('x-ratelimit-reset') || '', 10);
    const body = await res.text();
    return { status: res.status, retry: Number.isFinite(retry) ? retry : 0, body: res.ok ? body : '', detail: res.ok ? '' : body.replace(/\s+/g, ' ').slice(0, 300) };
  })().catch((e) => ({ status: 0, error: (e && e.message) || String(e) }));
});
