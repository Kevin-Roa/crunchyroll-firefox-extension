# Privacy policy

_Anime Discussions & MAL Sync for Crunchyroll_ ("the extension"). Last updated: 2026-12-12.

The extension has no server of its own. The developer does not collect, receive, store, sell or share any data. There is no analytics or tracking.

## What the extension reads

On `crunchyroll.com` pages only: the series title, season and episode number shown on the page, the playback position of the video (to tell when an episode is finished), and the list of video resolutions the stream offers (for the quality setting; this never leaves your browser). Nothing is read on other websites.

## What leaves your browser, and where it goes

The extension sends requests directly from your browser to these third-party services, only to provide its features:

| Service | What is sent | Why |
|---|---|---|
| [Arctic Shift](https://arctic-shift.photon-reddit.com) (public Reddit archive) | Series title; Reddit post IDs | Find and load the r/anime episode discussion |
| [Reddit](https://www.reddit.com) — only if you turn on "Try reddit.com first" | Series title and episode; Reddit post IDs. Sent without your Reddit cookies. | Load live discussion threads |
| [MyAnimeList](https://myanimelist.net) — only if you connect your account | Your MAL login (OAuth, handled by MAL), anime search terms, and the episode progress / score you set | Match the series and update your list |
| [AniList](https://anilist.co) — only if you connect your account | Your AniList login (OAuth, handled by AniList), anime search terms, and the episode progress / score you set | Match the series and update your list |

Cover images in the panel and menu load from MyAnimeList's and AniList's image servers.

Each service handles that data under its own privacy policy: [Reddit](https://www.reddit.com/policies/privacy-policy), [MyAnimeList](https://myanimelist.net/about/privacy_policy), [AniList](https://anilist.co/terms). Arctic Shift is a third-party archive of public Reddit data.

## What is stored on your device

In the browser's extension storage (never synced or uploaded): your settings, your MAL/AniList Client IDs and login tokens, your series-to-MAL/AniList matches, and a cache of recently loaded discussion threads. Removing the extension deletes all of it. The video quality setting and the position to resume at after a quality change are also kept in the browser storage of the crunchyroll.com site, which clearing that site's data removes. "Disconnect" in the settings deletes that tracker's tokens. Settings export files contain only settings, never tokens.

## Limited use

The use of information received by the extension adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including the Limited Use requirements. Data is used only to provide the features described above. It is not sold, not used for advertising or to determine creditworthiness, and not read by the developer.

## Contact

Questions: open an issue at <https://github.com/Kevin-Roa/crunchyroll-firefox-extension/issues>.
