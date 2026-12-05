// Styled to blend with Crunchyroll's dark UI (Lato, near-black surfaces, orange accent).
const CRR_CSS = `
:host { all: initial; display: block; flex: 0 0 100%; width: 100%; box-sizing: border-box; clear: both; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.crr {
  --bg: #0b0c0e; --surface: #141519; --surface-2: #1b1d23; --line: #23252b; --line-2: #34373f;
  --text: #fff; --text-2: #c9cbd1; --muted: #8e919c; --accent: var(--crr-accent, #f47521); --accent-2: var(--crr-accent-2, #ff8a3d);
  --good: #5fb36a; --bad: #ff6b6b; --blue: #4a90c2; --mal: #2e51a2; --al: #02a9ff;
  font-family: Lato, "Helvetica Neue", Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.5;
  color: var(--text); padding: 24px 0 56px; border-top: 1px solid var(--line);
}
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
:focus { outline: none; } :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }

/* controls */
button, select, input { font: inherit; color: var(--text); }
select, input { background: var(--surface-2); border: 1px solid var(--line-2); border-radius: 4px; padding: 7px 10px; color-scheme: dark; min-width: 0; }
select:hover, input:hover { border-color: #4a4e5a; } select:focus-visible, input:focus-visible { outline-offset: 0; border-color: var(--accent); }
.btn { cursor: pointer; font-size: 12px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; background: transparent; border: 2px solid var(--accent); color: var(--accent); padding: 6px 14px; border-radius: 3px; white-space: nowrap; transition: background .15s, color .15s, border-color .15s; }
.btn:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 14%, transparent); }
.btn.primary { background: var(--accent); color: #000; } .btn.primary:hover:not(:disabled) { background: var(--accent-2); border-color: var(--accent-2); }
.btn.quiet { border-color: var(--line-2); color: var(--text-2); } .btn.quiet:hover:not(:disabled) { border-color: var(--text-2); background: transparent; }
.btn:disabled { opacity: .45; cursor: default; }
.icon-btn { cursor: pointer; display: inline-grid; place-items: center; width: 34px; height: 34px; padding: 0; background: transparent; border: 0; border-radius: 50%; color: var(--text-2); transition: background .15s, color .15s; }
.icon-btn:hover:not(:disabled) { background: var(--surface-2); color: var(--text); } .icon-btn:disabled { opacity: .35; cursor: default; }
.icon-btn svg { transition: transform .2s; } .spin svg { animation: spin .8s linear infinite; }
.link { cursor: pointer; background: none; border: 0; padding: 0; color: var(--muted); font-size: 12px; text-decoration: underline; text-underline-offset: 3px; } .link:hover { color: var(--text); }
.chip { display: inline-flex; align-items: center; gap: 5px; background: var(--surface-2); border: 1px solid var(--line); color: var(--text-2); border-radius: 999px; padding: 1px 10px; font-size: 12px; line-height: 1.7; white-space: nowrap; }
.chip.warn { color: #ffd479; border-color: #5b4a1e; background: #2a2412; } .chip.ok { color: var(--good); border-color: #254a2b; background: #14211a; }
.chip.mal, .chip.al { background: var(--mal); border-color: var(--mal); color: #fff; font-weight: 700; letter-spacing: .06em; font-size: 11px; }
.chip.al { background: var(--al); border-color: var(--al); color: #04121c; }
.muted { color: var(--muted); font-size: 12px; } .err { color: var(--bad); }

/* header */
.top { margin: 0 0 22px; } .top .trackers > .card:last-child { margin-bottom: 0; }
.hdr { display: flex; align-items: center; gap: 4px; margin-bottom: 4px; }
.hdr h2 { margin: 0; font-size: 22px; line-height: 1.2; font-weight: 700; flex: 1; cursor: pointer; display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.hdr h2 small { font-size: 12px; font-weight: 400; color: var(--muted); }
.chev[aria-expanded="false"] svg { transform: rotate(-90deg); }
.ctx { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 6px 0 14px; }
.edit-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 0 0 14px; padding: 10px 12px; background: var(--surface); border: 1px solid var(--line); border-radius: 6px; }
.edit-row input.t { flex: 1; min-width: 180px; } .edit-row input.n { width: 76px; }

/* cards */
.card { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; margin: 0 0 14px; }
.mal-card { display: flex; gap: 14px; align-items: flex-start; flex-wrap: wrap; }
.poster { width: 52px; height: 74px; border-radius: 4px; object-fit: cover; background: var(--surface-2); flex: none; }
.mal-main { flex: 1 1 260px; min-width: 0; }
.mal-title { font-weight: 700; font-size: 15px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; } .mal-title a { color: var(--text); } .mal-title a:hover { color: var(--accent); text-decoration: none; }
.progress { height: 6px; background: var(--line); border-radius: 3px; overflow: hidden; margin: 8px 0 4px; max-width: 360px; } .progress > i { display: block; height: 100%; background: var(--accent); border-radius: 3px; transition: width .4s; }
.mal-side { display: flex; flex-direction: column; align-items: flex-end; gap: 10px; margin-left: auto; }
.stars { display: inline-flex; } .stars button { background: none; border: 0; padding: 1px; cursor: pointer; color: #3a3d47; line-height: 0; transition: transform .1s, color .1s; } .stars button.on { color: #ffc23d; } .stars button:hover { transform: scale(1.18); }
.rate-lbl { font-size: 12px; color: var(--muted); min-height: 18px; text-align: right; }
.actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
.mal-extra { flex: 1 1 100%; border-top: 1px solid var(--line); padding-top: 12px; display: grid; gap: 10px; }
.mal-extra[hidden] { display: none; }
.field { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; } .field label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .05em; }
.cands { list-style: none; margin: 0; padding: 0; max-height: 280px; overflow: auto; }
.cands li { padding: 6px 8px; border-radius: 6px; cursor: pointer; display: flex; gap: 12px; align-items: center; } .cands li:hover, .cands li:focus-visible { background: var(--surface-2); }
.cands img { width: 32px; height: 46px; object-fit: cover; border-radius: 3px; background: var(--surface-2); }
.state-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; width: 100%; }
.picker { flex: 1 1 100%; display: grid; gap: 6px; }

/* episode navigator */
.eps { display: flex; align-items: center; gap: 4px; margin: 0 0 6px; }
.eps select { flex: 1; text-overflow: ellipsis; padding: 9px 12px; }
.eps-note { margin: 0 0 10px; min-height: 0; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }

/* post */
.post h3 { margin: 0 0 6px; font-size: 18px; line-height: 1.3; font-weight: 700; } .post h3 a { color: var(--text); } .post h3 a:hover { color: var(--accent); text-decoration: none; }
.meta { display: flex; gap: 6px 12px; flex-wrap: wrap; color: var(--muted); font-size: 12px; align-items: center; }
.selftext { max-height: 120px; overflow: hidden; position: relative; margin-top: 12px; transition: max-height .25s; } .selftext.open { max-height: 4000px; }
.selftext:not(.open)::after { content: ""; position: absolute; inset: auto 0 0 0; height: 48px; background: linear-gradient(transparent, var(--surface)); pointer-events: none; }
.post .link { margin-top: 8px; display: inline-block; }

/* toolbar */
.tools { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 22px 0 6px; padding-bottom: 10px; border-bottom: 1px solid var(--line); }
.tools .count { font-weight: 700; font-size: 15px; } .tools .spacer { flex: 1; }
.seg { display: inline-flex; gap: 4px; background: var(--surface); border: 1px solid var(--line); border-radius: 4px; padding: 3px; }
.seg button { cursor: pointer; background: none; border: 0; color: var(--muted); font-size: 11px; font-weight: 900; letter-spacing: .06em; text-transform: uppercase; padding: 6px 10px; border-radius: 3px; transition: background .15s, color .15s; }
.seg button:hover { color: var(--text); background: var(--surface-2); } .seg button[aria-pressed="true"] { background: var(--accent); color: #000; }
.note { font-size: 12px; color: var(--muted); margin: 8px 0 0; }

/* comments */
.cbody { color: #e9eaee; overflow-wrap: anywhere; } .cbody > :first-child { margin-top: 0; } .cbody > :last-child { margin-bottom: 0; }
.cbody p { margin: 6px 0; } .cbody blockquote { margin: 6px 0; padding: 2px 12px; border-left: 3px solid var(--line-2); color: var(--muted); }
.cbody pre, .cbody code { background: var(--bg); border-radius: 3px; padding: 1px 5px; overflow-x: auto; font-size: 13px; }
.cbody ul, .cbody ol { margin: 6px 0; padding-left: 22px; }
.cbody table { border-collapse: collapse; } .cbody td, .cbody th { border: 1px solid var(--line); padding: 3px 8px; }
.spoiler { background: #3a3d47; color: transparent; border-radius: 3px; cursor: pointer; transition: background .15s; } .spoiler.revealed { background: var(--surface-2); color: inherit; }
.c { display: grid; grid-template-columns: 28px 1fr; column-gap: 10px; margin-top: 16px; }
.av { width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; font-size: 12px; font-weight: 700; color: #000; user-select: none; }
.cmain { min-width: 0; }
.ch { display: flex; align-items: center; gap: 4px 8px; flex-wrap: wrap; font-size: 12px; color: var(--muted); width: 100%; background: none; border: 0; padding: 2px 0; text-align: left; cursor: pointer; border-radius: 4px; }
.ch:hover .au { text-decoration: underline; }
.au { color: var(--text); font-weight: 700; font-size: 13px; }
.badge { font-size: 10px; font-weight: 700; letter-spacing: .06em; padding: 0 6px; border-radius: 3px; line-height: 16px; background: var(--blue); color: #000; } .badge.mod { background: var(--good); } .badge.pin { background: var(--line-2); color: var(--text-2); }
.score { color: var(--text-2); } .score.hot { color: var(--accent); font-weight: 700; }
.hid { display: none; color: var(--muted); font-style: italic; }
.cbody-wrap { margin-top: 2px; }
.kids { grid-column: 1 / -1; display: grid; grid-template-columns: 28px 1fr; column-gap: 10px; }
.kids > * { grid-column: 2; }
.rail { grid-row: 1 / span 99; grid-column: 1; justify-self: center; width: 14px; background: none; border: 0; padding: 0; cursor: pointer; position: relative; margin-top: 4px; }
.rail::before { content: ""; position: absolute; left: 6px; top: 0; bottom: 0; width: 2px; background: var(--line); border-radius: 1px; transition: background .15s, width .15s, left .15s; }
.rail:hover::before { background: var(--accent); left: 5px; width: 4px; }
.c.col .cbody-wrap, .c.col .kids { display: none; } .c.col .hid { display: inline; } .c.col .score { display: none; }
.c.d6 > .kids { grid-template-columns: 0 1fr; column-gap: 0; } .c.d6 > .kids > .rail { display: none; }
.more { margin-top: 12px; } .more .btn { text-transform: none; letter-spacing: 0; font-size: 13px; }
.show-more { display: flex; justify-content: center; margin: 22px 0 0; }
.empty { text-align: center; padding: 36px 12px; color: var(--muted); }
.empty b { display: block; color: var(--text); font-size: 15px; margin-bottom: 4px; }
.empty .btn { margin-top: 12px; }

/* sidebar mode (inside the player, works in fullscreen) */
.crr.side { height: 100%; overflow-y: auto; overscroll-behavior: contain; padding: 14px 16px 40px; border-top: 0; border-left: 1px solid var(--line-2); background: rgba(11,12,14,.97); box-shadow: -14px 0 36px rgba(0,0,0,.55); animation: slide .22s ease; }
.side .hdr { position: sticky; top: -14px; z-index: 2; background: rgba(11,12,14,.97); padding: 10px 0; margin: -14px 0 4px; }
.side .hdr h2 { font-size: 18px; cursor: default; }
.side .mal-side { align-items: flex-start; margin-left: 0; width: 100%; } .side .actions { justify-content: flex-start; } .side .rate-lbl { text-align: left; }
.side .edit-row input.t { min-width: 0; }
.side .tools { margin-top: 16px; }
@keyframes slide { from { transform: translateX(28px); opacity: 0; } to { transform: none; opacity: 1; } }

/* sidebar overflow menu + compact MAL card */
.overflow { background: var(--surface); border: 1px solid var(--line-2); border-radius: 8px; padding: 12px 14px; margin: 0 0 12px; animation: pop .18s ease; }
.overflow .ov-title { font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--muted); margin: 6px 0; }
.overflow .ctx { margin: 4px 0 10px; } .overflow .edit-row { background: var(--bg); } .overflow .eps { margin: 0 0 6px; } .overflow .card { background: var(--bg); margin: 8px 0 0; }
.overflow .ov-actions { margin-top: 12px; display: flex; justify-content: flex-end; }
.side .mal-card { padding: 12px; gap: 10px; margin-bottom: 10px; } .side .poster { width: 40px; height: 56px; }
.side .mal-title { font-size: 14px; } .side .mal-side { gap: 6px; } .side .rate-lbl { min-height: 0; }
.thread-name { flex: 1 0 100%; font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--muted); }

/* skeleton */
.sk { background: linear-gradient(90deg, var(--surface) 25%, var(--surface-2) 37%, var(--surface) 63%); background-size: 400% 100%; animation: shimmer 1.4s ease infinite; border-radius: 6px; }
.sk-line { height: 12px; margin: 8px 0; } .sk-row { display: flex; gap: 10px; margin-top: 18px; } .sk-av { width: 28px; height: 28px; border-radius: 50%; flex: none; } .sk-col { flex: 1; }

/* toast */
.toast { position: fixed; right: 24px; bottom: 24px; z-index: 2147483647; display: flex; gap: 12px; align-items: flex-start; background: var(--surface); color: var(--text); border: 1px solid var(--line-2); border-left: 4px solid var(--accent); border-radius: 6px; padding: 12px 12px 12px 16px; font: 14px/1.4 Lato, Helvetica, Arial, sans-serif; max-width: 380px; box-shadow: 0 10px 32px rgba(0,0,0,.6); animation: pop .25s ease; }
.toast.ok { border-left-color: var(--good); } .toast.bad { border-left-color: var(--bad); }
.toast > span { white-space: pre-line; }
.toast button { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 18px; line-height: 1; padding: 0 2px; } .toast button:hover { color: var(--text); }

@keyframes spin { to { transform: rotate(360deg); } }
@keyframes shimmer { 0% { background-position: 100% 0; } 100% { background-position: 0 0; } }
@keyframes pop { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
@media (max-width: 640px) {
  .mal-side { align-items: flex-start; margin-left: 0; width: 100%; } .actions { justify-content: flex-start; } .rate-lbl { text-align: left; }
  .hdr h2 { font-size: 19px; }
}
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
`;
