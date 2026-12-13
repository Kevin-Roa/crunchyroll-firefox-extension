# Anime Discussions & MAL Sync for Crunchyroll

Browser extension for **Chrome** (and other Chromium browsers) and **Firefox**:

1. Shows the matching **r/anime episode discussion** (post + nested comment threads, sortable, "load more replies") below the Crunchyroll player, or in a sidebar next to it (also in fullscreen). A dropdown lists the other episodes' threads and other posts for the series.
2. **Updates MyAnimeList and/or AniList** when you finish an episode (default: 85% of playback, or when "Skip Credits" appears). Sets the status to *watching* / *completed* and the watched-episode count, and never lowers your progress. You can also rate the series from the panel.
3. **Player extras:** force a video quality (Auto / Best / 1080p / 720p / …) from an HD button in the player or from the menu; double-click the video for fullscreen; auto-skip intro, recap and credits (separate switches); playback speed (0.25–3×, `Shift+.` / `Shift+,` / `Shift+0`); picture-in-picture (`Shift+P`, Chromium); optional pause when you switch tabs. Crunchyroll's own (adaptive-only) quality entry is hidden from its settings menu.
4. **Toolbar menu:** clicking the extension icon opens a Crunchyroll-styled popup with *Now playing* (episode, tracker progress, "mark watched", discussion toggle), player, tracking and discussion settings.
5. **Appearance** (popup tab): custom accent color, see-through header, up to 6 columns on the watchlist/history on wide screens, and the discussion sidebar width.

Not affiliated with Crunchyroll, Reddit, MyAnimeList or AniList.

## Project layout

```
src/                 extension source (TypeScript, shared by both browsers)
  manifest.json      MV3 manifest, common part; per-browser keys are added at build time
  compat.ts          browser/chrome namespace shim + cross-browser onMessage helper
  settings.ts        settings store + defaults (shared by every context)
  background.ts      Reddit/archive fetching, caching, tracker logic + OAuth (Chrome: service worker, Firefox: event page)
  mal.ts             MyAnimeList OAuth (PKCE) + API client
  anilist.ts         AniList OAuth (implicit grant) + GraphQL client
  content.ts         top frame: reads series/episode, places the panel, sidebar, theme, watchlist grid
  discussion.ts      the discussion panel UI (shadow DOM)
  player.ts          finished-episode detection, player buttons (Comments, quality), double-click fullscreen,
                     auto-skip, playback speed, hotkeys
  quality.ts         page JS world: reads/filters DASH & HLS manifests to force a video quality
  pagehook.ts        page JS world: 6-column watchlist
  style.ts           panel CSS
  popup.html/css/js  toolbar menu
  options.html/js    full settings page (client IDs, backup/restore)
scripts/build.mts    builds dist/chrome and dist/firefox + store zips (compiled with TypeScript)
scripts/make-icons.mts regenerates the PNG icons from the SVG
```

## Build

Requires Node 18+.

```sh
npm ci                # install the locked development dependencies
npm run build          # dist/chrome/, dist/firefox/, a zip for each, and the source zip for AMO
npm run build:chrome   # or just one browser
npm run lint           # Mozilla's add-on linter (web-ext) on the Firefox build
```

The build type-checks and compiles the extension and tooling with TypeScript, packages classic JavaScript alongside static assets, and writes a per-browser `manifest.json`. Chrome gets a service-worker background, Firefox gets an event-page background, its add-on ID and its data-collection declaration.

Builds and tests require strict TypeScript for both extension code and tooling. The type check rejects explicit or inferred `any` in bindings, function returns, and generic containers, along with compiler suppression directives. Keep shared payload types in `src/contracts.d.ts`. Give external data a typed boundary and narrow `unknown` before using it. TypeScript inference is fine when it produces a concrete type.

Run `npm run typecheck` to validate without packaging, `npm test` to test compiled code, and `npm run icons` to regenerate the PNG icons from the SVG.

## Install for development

- **Chrome / Edge / Brave:** `chrome://extensions` → enable *Developer mode* → **Load unpacked** → pick `dist/chrome`.
- **Firefox (128+):** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `dist/firefox/manifest.json`.

Or, after `npm ci`, run `npm run start:firefox` or `npm run start:chrome` to launch a clean browser profile with the extension loaded.

Re-run the build after editing `src/`, then reload the extension.

## Tracker setup

Open the settings: toolbar icon → **All settings**.

**MyAnimeList:** create an API app at <https://myanimelist.net/apiconfig> (App Type **other**, Redirect URL = the URL shown in the settings), paste the Client ID, click **Connect**.

**AniList:** create a client at <https://anilist.co/settings/developer> (Redirect URL = the URL shown in the settings), paste the Client ID, click **Connect**. AniList tokens last about a year; reconnect when asked. When a series is matched on MAL, AniList reuses that match through AniList's MAL ID.

Both can be connected at once; finished episodes update each connected tracker.

The redirect URL depends on the browser and the extension ID:
- Firefox: fixed, because the add-on ID is fixed (`GECKO_ID` in `scripts/build.mts`; changing it changes the URL).
- Chrome: an unpacked extension gets an ID from its folder path; the Chrome Web Store assigns a permanent one on first upload. Register the store version's URL once it's published.

Use a separate MAL/AniList app per browser if you use both browsers.

## How it works / limits

- Series and episode are scraped from the Crunchyroll page; both are editable in the panel if detection is off. Per-series MAL matches and an **episode offset** (for seasons that restart numbering on Crunchyroll but not on MAL) are remembered.
- Automatic MAL updates only happen on a confident match (or one you confirmed); otherwise you get a toast asking you to pick the anime.
- Threads come from the [Arctic Shift](https://arctic-shift.photon-reddit.com) Reddit archive by default, because reddit.com blocks anonymous JSON requests on many networks. Archive calls are queued and wait out its rate-limit window; it can lag behind for brand-new episode threads. "Try reddit.com first" in settings fetches live data from Reddit's public JSON (anonymously, ≥1.1 s apart) and falls back to the archive.
- Results are cached in extension storage (30 min for live Reddit data, up to 24 h for old archived threads), so reopening an episode normally makes no network call; the reload button forces a refetch.
- Only the first ~500 comments load up front; the rest load via "Load N more replies".
- Video quality works by filtering the stream's manifest (DASH/HLS) in the page before the player reads it. Changing quality mid-episode reloads the page and resumes at the same position. If Crunchyroll changes how its player loads streams, the setting may stop having an effect (the player keeps working normally).
- Comments may contain spoilers; enable "start collapsed" in the settings if that bothers you. Threads for later episodes are flagged.

## Publishing

Before the first upload, replace the placeholder `GECKO_ID` in `scripts/build.mts` with the permanent add-on ID. It cannot change once published, and changing it changes the Firefox OAuth redirect URL.

For each release, bump `version` in `src/manifest.json` and `package.json`, then run `npm ci`, `npm test`, `npm run lint` and `npm run build`.

The privacy policy URL for both stores is <https://github.com/Kevin-Roa/crunchyroll-firefox-extension/blob/main/PRIVACY.md> (the repository must be public).

### Listing text (both stores)

- Include: "Not affiliated with Crunchyroll, Reddit, MyAnimeList or AniList."
- Use your own screenshots (Chrome: 1280×800), with as little show artwork as possible.

### Notes for reviewers (both stores)

> Open any episode on crunchyroll.com while signed in (a Crunchyroll account is needed to play video). The discussion appears below the player and needs no other setup. Tracker sync is optional: create an API client at myanimelist.net/apiconfig or anilist.co/settings/developer with the redirect URL shown in the extension settings, paste the Client ID and click Connect.

### Firefox Add-ons (AMO)

1. Upload `dist/cr-discussions-<v>-firefox.zip`.
2. When asked about source code, answer yes and upload `dist/cr-discussions-<v>-source.zip`. The package is compiled from TypeScript. Build instructions for the reviewer: with Node 18 or newer, run `npm ci` and `npm run build:firefox`; the output is `dist/firefox/`.

The manifest declares `data_collection_permissions` (authentication info, browsing activity, website content) to match [PRIVACY.md](PRIVACY.md).

### Chrome Web Store

Upload `dist/cr-discussions-<v>-chrome.zip`. In the privacy tab, declare authentication information, web history and website content, to match [PRIVACY.md](PRIVACY.md), and give these permission justifications:

| Permission | Justification |
|---|---|
| `storage` | Saves settings, MAL matches and the MAL login. |
| `unlimitedStorage` | Caches recently opened discussion threads (can be several MB each) so they aren't re-downloaded. |
| `identity` | Signs in to MyAnimeList and AniList with OAuth (`launchWebAuthFlow`). |
| Host: `arctic-shift.photon-reddit.com` | Loads r/anime discussion threads from the public Reddit archive. |
| Host: `www.reddit.com` | Optional live discussion threads (setting "Try reddit.com first"). |
| Host: `api.myanimelist.net`, `myanimelist.net` | MAL API and OAuth token endpoint. |
| Host: `graphql.anilist.co` | AniList API (search, list progress, rating). |
| Content scripts on `crunchyroll.com` | Shows the discussion panel, detects finished episodes, adds player controls (quality, speed, auto-skip, fullscreen). |

Single purpose: "Enhances watching anime on Crunchyroll: episode discussions, MyAnimeList/AniList progress tracking and player controls."

## License

[MIT](LICENSE)
