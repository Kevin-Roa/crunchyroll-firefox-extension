'use strict';
const $ = (id) => document.getElementById(id);
const msg = (t, err) => { $('msg').textContent = t; $('msg').style.color = err ? '#c33' : ''; };

let themeCustom = false; // false = Crunchyroll's own orange
const showTheme = () => { $('themeState').textContent = themeCustom ? 'Custom color (press Save)' : 'Default orange'; };
$('themeColor').addEventListener('input', () => { themeCustom = true; showTheme(); });
$('themeReset').onclick = () => { themeCustom = false; $('themeColor').value = '#ff640a'; showTheme(); };

async function refreshState() {
  $('state').textContent = (await MAL.isLoggedIn()) ? '✓ Connected' : 'Not connected';
}

async function load() {
  $('redirect').textContent = browser.identity.getRedirectURL();
  const s = await MAL.getSettings();
  $('clientId').value = s.clientId;
  $('autoUpdate').checked = s.autoUpdate;
  $('threshold').value = s.threshold;
  $('commentSort').value = s.commentSort;
  $('startCollapsed').checked = s.startCollapsed;
  $('hotkey').value = s.hotkey;
  $('useReddit').checked = s.useReddit;
  $('themeColor').value = s.themeColor || '#ff640a';
  themeCustom = !!s.themeColor;
  showTheme();
  refreshState();
}

async function save() {
  await MAL.saveSettings({
    clientId: $('clientId').value.trim(),
    autoUpdate: $('autoUpdate').checked,
    threshold: Math.min(100, Math.max(50, parseInt($('threshold').value, 10) || 85)),
    commentSort: $('commentSort').value,
    startCollapsed: $('startCollapsed').checked,
    useReddit: $('useReddit').checked,
    hotkey: $('hotkey').value.trim().slice(0, 1).toLowerCase(),
    themeColor: themeCustom ? $('themeColor').value : '',
  });
}

$('save').onclick = async () => { await save(); msg('Saved.'); };

$('connect').onclick = async () => {
  try {
    await save();
    msg('Waiting for MyAnimeList…');
    await MAL.login();
    msg('Connected to MyAnimeList.');
  } catch (e) {
    msg(e.message, true);
  }
  refreshState();
};

$('disconnect').onclick = async () => { await MAL.logout(); msg('Disconnected.'); refreshState(); };

load();
