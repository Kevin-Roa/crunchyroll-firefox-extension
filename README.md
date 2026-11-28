# Crunchyroll Comments (r/anime + MAL)

Firefox extension that:

1. Shows the matching **r/anime episode discussion** (post + full nested comment threads, sortable, "load more replies") below the Crunchyroll player. A dropdown lists other episodes' threads and other posts for the series.
2. **Updates MyAnimeList** when you finish an episode (default: 85% of playback, configurable). Sets status to *watching* / *completed* and the watched-episode count; never lowers your progress.

## Install (temporary, for testing)
`about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `manifest.json`.
For a permanent install, zip the folder contents and sign it via addons.mozilla.org (unlisted), or use Firefox Developer/Nightly with `xpinstall.signatures.required = false`.

## MyAnimeList setup
1. Click the extension's toolbar icon (opens settings).
2. Create an API app at https://myanimelist.net/apiconfig — App Type **other**, Redirect URL = the URL shown in the settings page (stable because the manifest has a fixed add-on ID).
3. Paste the Client ID, click **Connect**.

## Notes / limits
- Series and episode are scraped from the Crunchyroll page; both are editable in the panel if detection is off. Per-series MAL mapping and an **episode offset** (for seasons that restart numbering on CR but not MAL) are remembered.
- Auto-update only fires on a confident MAL match (or one you confirmed); otherwise you get a toast to pick the anime.
- Threads come from the Arctic Shift archive by default (reddit.com's JSON endpoints are blocked on many networks, even for logged-in users). Archive calls are queued and wait out its `x-ratelimit-reset` window; it can lag behind for brand-new episode threads. Enable "Try reddit.com first" in settings to use live Reddit data (via a hidden `reddit.com/robots.txt` tab, queued ≥1.1s apart) with the archive as fallback. Results are cached in storage (30 min for live Reddit data, up to 24 h for archived old threads), so reopening an episode normally makes no network call; the reload button forces a refetch. You'll see one extra hidden tab while this is in use.
- Heavy use can still hit rate limits. Only the first ~500 comments load up front; the rest load via "Load N more replies".
- Comments may contain spoilers for the episode you're watching; enable "start collapsed" in settings if that bothers you.
