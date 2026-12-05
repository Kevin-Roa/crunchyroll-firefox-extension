// Shared settings store. Loaded by the background, the popup, the options page and the content scripts.
// All settings live in storage.local under the single key "settings"; missing keys fall back to DEFAULTS.
'use strict';
var CRR_SETTINGS = (() => {
  const DEFAULTS = {
    // trackers
    clientId: '', // MyAnimeList API client ID
    anilistClientId: '', // AniList API client ID
    splitTrackerCards: false, // show separate tracker cards
    autoUpdate: true, // update connected trackers when an episode finishes
    threshold: 85, // % of playback that counts as finished (50-100)

    // discussion panel
    commentSort: 'top', // top | new | old | controversial
    startCollapsed: false,
    useReddit: false, // try reddit.com's JSON first; default = archive only
    hotkey: 'd', // key that toggles the sidebar ('' = off)

    // player
    quality: 'auto', // auto | max | 2160 | 1080 | 720 | 480 | 360 | 240
    playbackRate: 1, // 0.25-3
    dblClickFullscreen: true, // double-click the video to toggle fullscreen
    autoSkipIntro: false, // click Crunchyroll's "Skip Intro" automatically
    autoSkipRecap: false, // click "Skip Recap" automatically
    autoSkipCredits: false, // click "Skip Credits" automatically
    pauseOnHidden: false, // pause the episode when you switch tabs or minimize the window

    // appearance
    themeColor: '', // '' = Crunchyroll's own orange
    transparentHeader: true, // see-through site header
    wideWatchlist: true, // up to 6 columns on the watchlist / history on wide screens
    sidebarWidth: 440, // discussion sidebar width in px (320-720)
  };

  async function get(): Promise<Settings> {
    const { settings }: { settings?: Partial<Settings> } = await browser.storage.local.get('settings');
    return { ...DEFAULTS, ...(settings || {}) };
  }

  const writes = CRR_STATE_MACHINES.serialQueue();
  function save(patch: Partial<Settings>): Promise<Settings> {
    return writes.enqueue(async () => {
      const next = { ...await get(), ...patch };
      await browser.storage.local.set({ settings: next });
      return next;
    });
  }

  // Calls fn(settings) now and on every change.
  function watch(fn: (settings: Settings) => void) {
    const hydration = CRR_STATE_MACHINES.latestOperation();
    const initial = hydration.begin();
    const publish = (settings: Settings) => {
      if (hydration.settle(initial, 'ready')) fn(settings);
    };
    get().then(publish, () => publish({ ...DEFAULTS }));
    browser.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch.settings) return;
      hydration.cancel();
      fn({ ...DEFAULTS, ...(ch.settings.newValue || {}) });
    });
  }

  return { DEFAULTS, get, save, watch };
})();
