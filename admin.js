// Staff dashboard at /admin (password protected): Events · All photos · AI looks · Start screen · Archive.
// Own login page (/admin/login): ADMIN_USER (any username if unset) + ADMIN_PASSWORD → signed cookie for 30 days. Wrong logins are limited.
// Also the public event album at /album/<secret link> (only when staff switch sharing on).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import sharp from "sharp";
import archiver from "archiver";
import QRCode from "qrcode";
import {
  PHOTO_DIR, META_DIR, THUMB_DIR, ASSET_DIR, DELETED_DIR, REF_DIR, LOOK_COVER, REF_NAME, MAX_REFS, OVERLAY_DIR, OVERLAY_NAME, overlayWindow, overlayBox, cleanBox,
  loadThemes, saveThemes, newThemeId, loadSettings, saveSettings, DEFAULT_COVER,
  loadEvents, saveEvents, newEventId, newAlbumToken, eventTimes, boothEvent, BOOTH_EARLY_MS, BOOTH_LATE_MS,
  newEventCode, cleanCode, CODE_RE, RESERVED_CODES, DEFAULT_BOOTH, cleanBooth,
} from "./store.js";

const TIME_ZONE = "Asia/Kuala_Lumpur";
const PHOTOS_PER_PAGE = 240;

const escapeHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Safe way to hand data to a page's <script>
const jsonForScript = (v) => JSON.stringify(v).replace(/</g, "\\u003c");
const dayKey = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); // 2026-12-08
const dayLabel = (d) => new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(d);
const timeLabel = (d) => new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit", hour12: true }).format(d);

// Photo details are read once and remembered, so big galleries stay quick.
const metaCache = new Map();
function readMeta(id) {
  if (metaCache.has(id)) return metaCache.get(id);
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(path.join(META_DIR, `${id}.json`), "utf8"));
  } catch {} // older photos (before 8 Dec 2026) have no details file
  if (!meta.createdAt) meta.createdAt = fs.statSync(path.join(PHOTO_DIR, `${id}.jpg`)).mtime.toISOString();
  metaCache.set(id, meta);
  return meta;
}
function writeMeta(id, meta) {
  fs.writeFileSync(path.join(META_DIR, `${id}.json`), JSON.stringify(meta));
  metaCache.set(id, meta);
}

// Guest opened their /p/ page ("open") or pressed Download ("download"). Only the first time of each is kept.
function markSeen(id, what) {
  if (!fs.existsSync(path.join(PHOTO_DIR, `${id}.jpg`))) return false;
  metaCache.delete(id); // read the file fresh, so we never save over newer details
  const meta = readMeta(id);
  const now = new Date().toISOString();
  const add = {};
  if (!meta.openedAt) add.openedAt = now;
  if (what === "download" && !meta.downloadedAt) add.downloadedAt = now;
  if (Object.keys(add).length) writeMeta(id, { ...meta, id, ...add });
  return true;
}
// "down" | "open" | "new" (not opened yet) | "" (photo from before we kept track, so we can't say)
const guestStatus = (p) => (p.downloadedAt ? "down" : p.openedAt ? "open" : p.track ? "new" : "");
function guestStatusText(p) {
  const s = guestStatus(p);
  if (s === "new") return "Not opened";
  if (!s) return "";
  const d = new Date(s === "down" ? p.downloadedAt : p.openedAt);
  const when = dayKey(d) === p.day ? timeLabel(d) : `${new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, day: "numeric", month: "short" }).format(d)}, ${timeLabel(d)}`;
  return `${s === "down" ? "Downloaded" : "Opened"} ${when}`;
}

// Every saved photo, newest first, with whatever details we have for it.
function listPhotos() {
  const eventNames = new Map(loadEvents().map((e) => [e.id, e.name]));
  return fs
    .readdirSync(PHOTO_DIR)
    .filter((f) => /^[a-f0-9]+\.jpg$/.test(f))
    .map((f) => {
      const id = f.slice(0, -4);
      const meta = readMeta(id);
      const date = new Date(meta.createdAt);
      // a photo whose event was deleted counts as "not in an event"
      const eventId = eventNames.has(meta.eventId) ? meta.eventId : null;
      return { ...meta, id, date, day: dayKey(date), eventId, eventName: eventId ? eventNames.get(eventId) : "" };
    })
    .sort((a, b) => b.date - a.date);
}
const photosOfEvent = (id) => listPhotos().filter((p) => p.eventId === id);
const albumPhotos = photosOfEvent; // archived photos are not in PHOTO_DIR, so never in the album
// The public album never shows a photo's real id (the real id is the guest's private key to delete it on /p/).
// Each photo gets a stand-in id made from the album link, so a new album link also gives new stand-in ids.
const albumAlias = (e, id) => crypto.createHmac("sha256", String(e.albumToken)).update(String(id)).digest("hex").slice(0, 16);
const albumView = (e) => albumPhotos(e.id).map((p) => ({ ...p, id: albumAlias(e, p.id), realId: p.id, full: `/album/${e.albumToken}/photo/${albumAlias(e, p.id)}.jpg` }));

// ---------- Archive (photos deleted by staff or by a guest's request) ----------
// Archived photos live in DATA_DIR/deleted: hidden from the dashboard, album and guest link, but can be restored.
function archivedMeta(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DELETED_DIR, `${id}.json`), "utf8"));
  } catch {
    return {};
  }
}
function listArchived() {
  const eventNames = new Map(loadEvents().map((e) => [e.id, e.name]));
  return fs
    .readdirSync(DELETED_DIR)
    .filter((f) => /^[a-f0-9]+\.jpg$/.test(f))
    .map((f) => {
      const id = f.slice(0, -4);
      const meta = archivedMeta(id);
      const mtime = fs.statSync(path.join(DELETED_DIR, f)).mtime;
      const date = meta.createdAt ? new Date(meta.createdAt) : mtime;
      const archivedAt = meta.archivedAt ? new Date(meta.archivedAt) : mtime;
      const reason = meta.archivedReason || (meta.deleteRequestedAt ? "guest" : "staff");
      return { ...meta, id, date, day: dayKey(date), archivedAt, reason, eventName: eventNames.get(meta.eventId) || "" };
    })
    .sort((a, b) => b.archivedAt - a.archivedAt);
}
// Guest deletions: the guest can Undo for this long, then the photo is deleted forever (staff deletions stay until staff delete them).
export const UNDO_MS = 24 * 3600 * 1000;
// Move a photo into the archive. reason: "guest" (they asked) or "staff" (Delete button).
function archivePhoto(id, reason) {
  const src = path.join(PHOTO_DIR, `${id}.jpg`);
  if (!fs.existsSync(src)) return false;
  const meta = readMeta(id);
  const foreverAt = reason === "guest" ? { foreverAt: new Date(Date.now() + UNDO_MS).toISOString() } : {};
  fs.writeFileSync(path.join(DELETED_DIR, `${id}.json`), JSON.stringify({ ...meta, id, archivedAt: new Date().toISOString(), archivedReason: reason, ...foreverAt }));
  fs.renameSync(src, path.join(DELETED_DIR, `${id}.jpg`));
  fs.rmSync(path.join(META_DIR, `${id}.json`), { force: true });
  metaCache.delete(id);
  console.log(`[archive] photo ${id} archived (${reason})`);
  return true;
}
function restorePhoto(id) {
  const src = path.join(DELETED_DIR, `${id}.jpg`);
  if (!fs.existsSync(src)) return false;
  const { archivedAt, archivedReason, deleteRequestedAt, foreverAt, ...meta } = archivedMeta(id);
  fs.writeFileSync(path.join(META_DIR, `${id}.json`), JSON.stringify({ ...meta, id, restoredAt: new Date().toISOString() }));
  fs.renameSync(src, path.join(PHOTO_DIR, `${id}.jpg`));
  fs.rmSync(path.join(DELETED_DIR, `${id}.json`), { force: true });
  metaCache.delete(id);
  console.log(`[archive] photo ${id} restored`);
  return true;
}
function deleteForever(id) {
  const src = path.join(DELETED_DIR, `${id}.jpg`);
  if (!fs.existsSync(src)) return false;
  for (const f of [src, path.join(DELETED_DIR, `${id}.json`), path.join(THUMB_DIR, `${id}.jpg`)]) fs.rmSync(f, { force: true });
  console.log(`[archive] photo ${id} deleted forever`);
  return true;
}
// Small line linking to the archive, e.g. on All photos and each event
const archiveNote = (list, eventId) =>
  list.length
    ? `<a class="archnote" href="/admin/archive${eventId ? `?event=${eventId}` : ""}">${ICON.archive} ${list.length} photo${list.length === 1 ? " is" : "s are"} in the Archive${
        list.some((p) => p.reason === "guest") ? ` (${list.filter((p) => p.reason === "guest").length} by guest request)` : ""
      } · view or restore ›</a>`
    : "";

const modelShort = (m) => (m ? String(m).split("/").pop() : "");
// Full details (for the big viewer): time · look · people · model · seconds
const photoCaption = (p) =>
  [timeLabel(p.date), p.themeName, p.people ? peopleLabel(p.people) : "", p.model ? modelShort(p.model) + (p.usedFallback ? " (backup)" : "") : "", p.seconds != null ? `${p.seconds}s` : "", guestStatusText(p)]
    .filter(Boolean)
    .join(" · ");
const peopleLabel = (n) => `${n} ${n == 1 ? "person" : "people"}`;
const eventWhen = (e) => {
  const { start, end } = eventTimes(e);
  return `${dayLabel(new Date(start))} · ${timeLabel(new Date(start))} – ${timeLabel(new Date(end))}`;
};

// ---------- Icons (simple line drawings, so buttons look the same everywhere) ----------
const svg = (d) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  download: svg(`<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>`),
  qr: svg(`<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 18v2M18 14h2"/>`),
  trash: svg(`<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>`),
  restore: svg(`<path d="M4 12a8 8 0 1 0 2.5-5.8"/><path d="M4 4v5h5"/>`),
  tick: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>`,
  cal: svg(`<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>`),
  clock: svg(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`),
  pin: svg(`<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>`),
  archive: svg(`<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10h14V9"/><path d="M10 13h4"/>`),
};

// ---------- Page title row (same on every dashboard page) ----------
// back = optional link shown above the title, actions = buttons on the right
const pageHead = (title, sub = "", actions = "", back = "") =>
  `${back ? `<a class="back" href="${back.href}">‹ ${escapeHtml(back.label)}</a>` : ""}
<div class="phead"><div class="ptitle"><h1>${escapeHtml(title)}</h1>${sub ? `<p class="muted">${sub}</p>` : ""}</div>${actions ? `<div class="pact">${actions}</div>` : ""}</div>`;

// ---------- Photo grid + big viewer (used by All photos, each event, the Archive and the public album) ----------
const GRID_CSS = `
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px}
figure{position:relative;margin:0;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 14px rgba(0,0,0,.08);display:flex;flex-direction:column;transition:box-shadow .15s}
.open{display:block;width:100%;padding:0;border:0;background:none;cursor:zoom-in}
figure img{display:block;width:100%;aspect-ratio:2/3;object-fit:cover;background:#f2f1f2}
.info{padding:9px 10px 2px;min-width:0;flex:1}
.info b{display:block;font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.info .sub{font-size:12px;color:var(--muted);line-height:1.4}
.chip{display:inline-block;max-width:100%;margin-top:5px;font-size:11px;font-weight:700;padding:3px 8px;border-radius:999px;background:#efeeef;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;vertical-align:top}
.chip.guest{background:#f8e5e3;color:#a1342d}
.chip.st-down{background:#e3f3dc;color:#2c6e12}
.chip.st-open{background:#fff3cc;color:#7a5a00}
.info .chip+.chip{margin-top:4px}
.chip.ev{background:#f4ecdf;color:#8a6a35}
.acts{display:grid;grid-template-columns:repeat(auto-fit,minmax(0,1fr));gap:4px;padding:6px 8px 8px}
.act{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;padding:7px 2px 6px;border:0;border-radius:8px;background:#f4f3f4;color:var(--ink);font:600 11px "Montserrat",sans-serif;text-decoration:none;cursor:pointer;line-height:1.1;text-align:center}
.act:hover{background:#e8e7e8}
.act.red{color:#a1342d} .act.green{color:#2f7a4a}
.acts.one .act{flex-direction:row;gap:6px;font-size:13px;padding:9px}
.tick{position:absolute;top:8px;left:8px;z-index:1;width:30px;height:30px;border-radius:50%;border:2px solid #fff;background:rgba(29,27,28,.28);color:#fff;box-shadow:0 1px 5px rgba(0,0,0,.35);cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0}
.tick svg{opacity:0}
.tick:hover{background:rgba(29,27,28,.5)}
@media (hover:hover){.tick{opacity:0;transition:opacity .15s} figure:hover .tick,.tick:focus-visible,body.selecting .tick{opacity:1}}
figure.sel{box-shadow:0 0 0 3px var(--ink),0 6px 18px rgba(0,0,0,.18)}
figure.sel .tick{background:var(--ink)} figure.sel .tick svg{opacity:1}
figure.sel img{opacity:.82}
body.selecting .open{cursor:pointer}
.left{display:inline-block;margin-top:6px;padding:3px 10px;border-radius:999px;background:#fff6d6;font-size:12px;font-weight:600;white-space:nowrap}.info .left b,.left b{display:inline;color:#c83935;font-variant-numeric:tabular-nums}
.archnote{display:inline-flex;align-items:center;gap:6px;margin:4px 0 0;font-size:14px;color:var(--muted);text-decoration:none}
.archnote:hover{color:var(--ink)}
#lb{position:fixed;inset:0;background:rgba(29,27,28,.94);display:none;flex-direction:column;align-items:center;justify-content:center;z-index:10;padding:16px}
#lb.on{display:flex}
#lb img{max-width:100%;max-height:78vh;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.4)}
#lb .cap{color:#e7e6e7;font-size:14px;margin:12px 0;text-align:center}
#lb .row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:center}
#lb .nav{position:absolute;top:50%;transform:translateY(-50%);background:rgba(255,255,255,.12);color:#fff;border:0;width:48px;height:64px;border-radius:12px;font-size:30px;cursor:pointer}
#lb .prev{left:12px} #lb .next{right:12px}
#lb .close{position:absolute;top:14px;right:16px;background:none;border:0;color:#fff;font-size:30px;cursor:pointer}
#lb .btn{background:#fff;color:var(--ink);display:inline-flex;align-items:center;gap:6px}`;

// "⏳ 13h 20m left to undo" on guest-deleted photos (then deleted forever)
function leftLabel(ms) {
  const m = Math.max(0, Math.ceil(ms / 60000)), h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}
const foreverLine = (p) =>
  p.reason === "guest" && p.foreverAt
    ? `<div class="left" title="Deleted forever ${escapeHtml(`${dayLabel(new Date(p.foreverAt))}, ${timeLabel(new Date(p.foreverAt))}`)}">⏳ <b>${leftLabel(new Date(p.foreverAt) - Date.now())}</b> left to undo</div>`
    : "";

// One photo card.
// mode: "photos" (All photos – shows the event), "event", "archive", "album" (public – download only, no select)
function photoCard(p, mode, thumbUrl) {
  const act = (cls, icon, label, attrs = "") => `<button type="button" class="act ${cls}" data-id="${p.id}" ${attrs}>${icon}<span>${label}</span></button>`;
  const dl = (href) => `<a class="act" href="${href}" download="cetakcetak-${p.id}.jpg">${ICON.download}<span>Download</span></a>`;
  const img = `<button class="open" data-id="${p.id}" aria-label="View photo"><img loading="lazy" src="${thumbUrl}" alt=""></button>`;
  if (mode === "album") return `<figure data-id="${p.id}">${img}<div class="acts one">${dl(p.full)}</div></figure>`;

  const tick = `<button type="button" class="tick" data-id="${p.id}" aria-label="Select photo">${ICON.tick}</button>`;
  const title = escapeHtml(p.themeName || "AI portrait");
  if (mode === "archive") {
    const why = p.reason === "guest" ? `<span class="chip guest">Guest asked to delete</span>` : `<span class="chip">Deleted by staff</span>`;
    return `<figure data-id="${p.id}">${tick}${img}<div class="info"><b>${title}</b>
<div class="sub">Taken ${escapeHtml(`${timeLabel(p.date)}, ${dayLabel(p.date)}`)}${p.eventName ? `<br>${escapeHtml(p.eventName)}` : ""}</div>
<div class="sub">Archived ${escapeHtml(`${dayLabel(p.archivedAt)}, ${timeLabel(p.archivedAt)}`)}</div><div class="sub">Photo code <b>${p.id.slice(0, 6)}</b></div>${why}${foreverLine(p)}</div>
<div class="acts">${dl(`/admin/archive/photo/${p.id}.jpg`)}${act("green restore", ICON.restore, "Restore")}${act("red forever", ICON.trash, "Delete forever")}</div></figure>`;
  }
  const sub = [timeLabel(p.date), p.people ? peopleLabel(p.people) : ""].filter(Boolean).join(" · ");
  const chip = mode === "photos" ? (p.eventName ? `<span class="chip ev">${escapeHtml(p.eventName)}</span>` : `<span class="chip">No event</span>`) : "";
  const st = guestStatus(p);
  const stChip = st ? `<div><span class="chip st-${st}">${escapeHtml(guestStatusText(p))}</span></div>` : "";
  return `<figure data-id="${p.id}" data-st="${st}">${tick}${img}<div class="info"><b>${title}</b><div class="sub">${escapeHtml(sub)}</div>${chip}${stChip}</div>
<div class="acts">${dl(`/photos/${p.id}.jpg`)}${act("qrp", ICON.qr, "QR")}${act("red delp", ICON.trash, "Delete")}</div></figure>`;
}

// Bar at the bottom while photos are selected. buttons = [{ id, label, danger }]; the page's own script handles them.
// Pages call selectedIds() to get the ticked photos, and clearSelection() afterwards.
function selectBar(buttons) {
  return `<div id="selbar" role="region" aria-label="Selected photos"><div class="selin">
<b id="selN">0 selected</b><button type="button" class="btn ghost sm" id="selAll">Select all</button><button type="button" class="btn ghost sm" id="selNone">Clear</button>
<span style="flex:1"></span>${buttons.map((b) => `<button type="button" class="btn${b.danger ? " danger solid" : ""}" id="${b.id}">${b.label}</button>`).join("")}</div></div>
<script>
(function(){
const sel = new Set(), bar = document.getElementById('selbar');
const fig = (id) => document.querySelector('figure[data-id="' + id + '"]');
function draw(){
  for (const id of [...sel]) if (!fig(id)) sel.delete(id); // photo was deleted
  document.querySelectorAll('figure[data-id]').forEach(f => f.classList.toggle('sel', sel.has(f.dataset.id)));
  document.getElementById('selN').textContent = sel.size + ' selected';
  bar.classList.toggle('on', sel.size > 0); document.body.classList.toggle('selecting', sel.size > 0);
}
function toggle(id){ sel.has(id) ? sel.delete(id) : sel.add(id); draw(); }
window.selectedIds = () => { draw(); return [...sel]; };
window.clearSelection = () => { sel.clear(); draw(); };
window.selectIn = (el) => { el.querySelectorAll('figure[data-id]:not([hidden])').forEach(f => sel.add(f.dataset.id)); draw(); };
document.addEventListener('click', (e) => {
  const t = e.target.closest('.tick');
  if (t){ e.preventDefault(); toggle(t.dataset.id); return; }
  // While something is selected, tapping a photo selects it instead of opening it
  const o = e.target.closest('.open');
  if (o && sel.size){ e.preventDefault(); e.stopPropagation(); toggle(o.dataset.id); }
}, true);
document.getElementById('selAll').onclick = () => selectIn(document);
document.getElementById('selNone').onclick = clearSelection;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sel.size && !document.querySelector('#lb.on,#ask.on,#qrbox.on')) clearSelection(); });
})();
// Run a bulk action on the selected photos: confirm, send, then reload.
async function bulk(o){
  const ids = selectedIds(); if (!ids.length) return;
  const n = ids.length + ' photo' + (ids.length === 1 ? '' : 's');
  if (!(await ask({ title: o.title.replace('{n}', n), text: o.text, ok: o.ok.replace('{n}', n), danger: o.danger }))) return;
  try{ const d = await send(o.url, { ids, ...(o.data || {}) });
    if (d.failed) await tell('Done, with ' + d.failed + ' skipped', d.message + ' Some photos were already gone – the page will refresh.');
    location.reload();
  }catch(e){ tell('Something went wrong', e.message); }
}
</script>`;
}
const SELBAR_CSS = `#selbar{position:fixed;left:0;right:0;bottom:0;z-index:9;padding:0 16px 14px;transform:translateY(120%);transition:transform .2s ease-out;pointer-events:none}
#selbar.on{transform:none}
#selbar .selin{pointer-events:auto;max-width:1200px;margin:0 auto;background:#fff;border-radius:18px;box-shadow:0 10px 40px rgba(0,0,0,.22);padding:12px 14px;display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px}
#selbar b{font-size:15px;margin-right:4px}`;

// The full-screen viewer: tap a photo, then swipe / arrows to go through them.
function viewerBlock(items, canDelete = false) {
  return `<div id="lb" role="dialog" aria-modal="true"><button class="close" aria-label="Close">✕</button>
<button class="nav prev" aria-label="Previous">‹</button><img alt=""><button class="nav next" aria-label="Next">›</button>
<div class="cap"></div><div class="row"><a class="btn dl2" download>${ICON.download} Download</a>${canDelete ? `<button class="btn qr2">${ICON.qr} QR</button><button class="btn del2" style="background:transparent;color:#ffb4ad;border:1.5px solid #ffb4ad">${ICON.trash} Delete</button>` : ""}</div></div>
<script>
(function(){
const photos = ${jsonForScript(items)};
const lb = document.getElementById('lb'), img = lb.querySelector('img'), cap = lb.querySelector('.cap'), dl = lb.querySelector('.dl2');
let cur = 0;
const shown = (p) => { const f = document.querySelector('figure[data-id="' + p.id + '"]'); return !f || !f.hidden; };
function step(d){ for (let k = 1; k <= photos.length; k++){ const i = (cur + d * k + photos.length * k) % photos.length; if (shown(photos[i])) return show(i); } }
function show(i){ if (!photos.length) return; cur = (i + photos.length) % photos.length; const p = photos[cur];
  img.src = p.src; cap.textContent = (p.caption ? p.caption + '  ' : '') + '(' + (photos.slice(0, cur + 1).filter(shown).length) + ' of ' + photos.filter(shown).length + ')'; dl.href = p.src; dl.download = 'cetakcetak-' + p.id + '.jpg';
  lb.classList.add('on'); }
function hide(){ lb.classList.remove('on'); img.removeAttribute('src'); }
document.querySelectorAll('.open').forEach(b => b.onclick = () => show(photos.findIndex(p => p.id === b.dataset.id)));
// Delete (dashboard only): photo moves to the Archive and disappears from every page.
async function del(id){
  if (!(await ask({ title: 'Delete this photo?', text: "It moves to the Archive: hidden from the dashboard, album and guest QR link. You can restore it from the Archive.", ok: 'Delete photo', danger: true }))) return false;
  try{ await send('/admin/api/photos/' + id + '/delete', {}); }catch(e){ tell('Could not delete', e.message); return false; }
  document.querySelectorAll('figure[data-id="' + id + '"]').forEach(f => f.remove());
  const i = photos.findIndex(p => p.id === id); if (i >= 0) photos.splice(i, 1);
  return true;
}
document.querySelectorAll('.delp').forEach(b => b.onclick = async () => { if (await del(b.dataset.id) && window.stCount) stCount(); });
document.querySelectorAll('.qrp').forEach(b => b.onclick = () => showQr(b.dataset.id));
const qr2 = lb.querySelector('.qr2');
if (qr2) qr2.onclick = () => photos[cur] && showQr(photos[cur].id);
const del2 = lb.querySelector('.del2');
if (del2) del2.onclick = async () => { const id = photos[cur] && photos[cur].id; if (!id || !(await del(id))) return;
  if (window.stCount) stCount();
  if (!photos.some(shown)) hide(); else { cur -= 1; step(1); } };
lb.querySelector('.prev').onclick = () => step(-1);
lb.querySelector('.next').onclick = () => step(1);
lb.querySelector('.close').onclick = hide;
lb.onclick = (e) => { if (e.target === lb) hide(); };
document.addEventListener('keydown', (e) => { if (!lb.classList.contains('on')) return;
  if (e.key === 'ArrowLeft') step(-1); else if (e.key === 'ArrowRight') step(1); else if (e.key === 'Escape') hide(); });
let x0 = null; lb.addEventListener('touchstart', e => x0 = e.touches[0].clientX, {passive:true});
lb.addEventListener('touchend', e => { if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0; x0 = null;
  if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1); });
})();
</script>`;
}

// Event page: show all / not downloaded / downloaded photos.
const STATUS_FILTER = `<style>.stf{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:12px 0 0}.stf button{border:1.5px solid var(--line);background:#fff;color:var(--ink);border-radius:999px;padding:8px 15px;font:600 13px "Montserrat",sans-serif;cursor:pointer}.stf button.on{background:var(--ink);border-color:var(--ink);color:#fff}</style>
<div class="stf" id="stf" role="group" aria-label="Filter photos"><button type="button" data-f="all" class="on"></button><button type="button" data-f="no"></button><button type="button" data-f="down"></button></div>
<p class="muted" id="stNote" style="font-size:13px;margin:8px 0 0"></p>
<script>
(function(){
const bar = document.getElementById('stf'); let f = 'all';
const figs = () => [...document.querySelectorAll('figure[data-st]')];
const fits = (st, k) => k === 'all' || (k === 'down' ? st === 'down' : st === 'new' || st === 'open');
const names = { all: 'All', no: 'Not downloaded', down: 'Downloaded' };
window.stCount = () => { const list = figs();
  bar.querySelectorAll('button').forEach(b => { b.textContent = names[b.dataset.f] + ' (' + list.filter(x => fits(x.dataset.st, b.dataset.f)).length + ')'; b.classList.toggle('on', b.dataset.f === f); b.setAttribute('aria-pressed', b.dataset.f === f); });
  const old = list.filter(x => !x.dataset.st).length;
  document.getElementById('stNote').textContent = 'Yellow = the guest opened the page but did not press Download (iPhone guests may have saved it by holding the photo).' + (old ? ' ' + old + ' older photo' + (old === 1 ? ' has' : 's have') + ' no label, because downloads were not recorded yet.' : ''); };
bar.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; f = b.dataset.f; if (window.clearSelection) clearSelection();
  figs().forEach(x => x.hidden = !fits(x.dataset.st, f)); stCount(); };
document.addEventListener('DOMContentLoaded', stCount);
})();
</script>`;

// ---------- Archive tab ----------
function archivePage(req) {
  const eventId = String(req.query.event || "");
  const ev = eventId ? loadEvents().find((e) => e.id === eventId) : null;
  const list = listArchived().filter((p) => !ev || p.eventId === ev.id);
  const when = (d) => `${dayLabel(d)}, ${timeLabel(d)}`;
  return page(
    "Archive",
    "archive",
    `${pageHead(
      ev ? `Archive · ${ev.name}` : "Archive",
      `${list.length} photo${list.length === 1 ? "" : "s"}${ev ? ` from this event · <a href="/admin/archive">see the whole Archive</a>` : ""}`,
      "",
      ev ? { href: `/admin/events/${ev.id}`, label: `Back to ${ev.name}` } : ""
    )}
<div class="note">Photos deleted by staff, or removed because the guest pressed <b>Request deletion</b> on their QR page. They are hidden everywhere (dashboard, album, guest link) but kept here in case of a mistake.<br>
<b>Restore</b> puts a photo back in its event and album. <b>Delete forever</b> removes it completely. Tick the circle on a photo to choose several at once.<br>
Photos a guest deleted can be undone by the guest (or restored by you) for <b>24 hours</b> – the yellow label shows the time left. After that they are deleted forever. Photos deleted by staff stay until you delete them.<br>
A guest who WhatsApps you sends a <b>photo code</b> – press Ctrl+F (Cmd+F on Mac) and type it to find their photo.</div>
${list.length ? `<div class="grid">${list.map((p) => photoCard(p, "archive", `/admin/archive/thumb/${p.id}`)).join("")}</div>` : `<p class="empty muted">The Archive is empty.</p>`}
${viewerBlock(list.map((p) => ({ src: `/admin/archive/photo/${p.id}.jpg`, id: p.id, caption: `${p.reason === "guest" ? "Guest asked to delete" : "Deleted by staff"} · archived ${when(p.archivedAt)}${p.reason === "guest" && p.foreverAt ? ` · ${leftLabel(new Date(p.foreverAt) - Date.now())} left to undo` : ""}` })))}
${selectBar([{ id: "bRestore", label: "Restore selected" }, { id: "bForever", label: "Delete forever", danger: true }])}
<script>
document.querySelectorAll('.restore').forEach(b => b.onclick = async () => {
  if (!(await ask({ title: 'Restore this photo?', text: 'It goes back into its event, the shared album and the guest QR link.', ok: 'Restore' }))) return;
  try{ await send('/admin/api/archive/' + b.dataset.id + '/restore', {}); document.querySelector('figure[data-id="' + b.dataset.id + '"]').remove(); }catch(e){ tell('Could not restore', e.message); }
});
document.querySelectorAll('.forever').forEach(b => b.onclick = async () => {
  if (!(await ask({ title: 'Delete forever?', text: 'This photo will be removed completely and can never be recovered.', ok: 'Delete forever', danger: true }))) return;
  try{ await send('/admin/api/archive/' + b.dataset.id + '/forever', {}); document.querySelector('figure[data-id="' + b.dataset.id + '"]').remove(); }catch(e){ tell('Could not delete', e.message); }
});
document.getElementById('bRestore').onclick = () => bulk({ url: '/admin/api/archive/bulk', data: { action: 'restore' },
  title: 'Restore {n}?', text: 'They go back into their events, the shared albums and the guest QR links.', ok: 'Restore {n}' });
document.getElementById('bForever').onclick = () => bulk({ url: '/admin/api/archive/bulk', data: { action: 'forever' }, danger: true,
  title: 'Delete {n} forever?', text: 'They will be removed completely and can never be recovered.', ok: 'Delete {n} forever' });
</script>`
  );
}

// Zip of photos, streamed (never all in memory at once).
function sendZip(res, photos, fileName) {
  res.attachment(fileName);
  const zip = archiver("zip", { store: true }); // JPGs are already compressed
  zip.on("error", (err) => {
    console.error("[zip] failed:", err.message);
    res.destroy(err);
  });
  zip.pipe(res);
  for (const p of photos) {
    const stamp = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(p.date).replace(/:/g, "");
    zip.file(path.join(PHOTO_DIR, `${p.realId || p.id}.jpg`), { name: `${p.day}_${stamp}_${p.id}.jpg` });
  }
  zip.finalize();
}
const zipName = (v) => String(v).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "photos";

// Buttons for selected photos on All photos + event pages: download as zip, or move to the Archive
const PHOTO_BULK_JS = `document.getElementById('bZip').onclick = () => { const ids = selectedIds(); if (ids.length) location.href = '/admin/zip?ids=' + ids.join(','); };
document.getElementById('bDel').onclick = () => bulk({ url: '/admin/api/photos/bulk-delete', danger: true,
  title: 'Delete {n}?', text: 'They move to the Archive: hidden from the dashboard, album and guest QR links. You can restore them from the Archive.', ok: 'Delete {n}' });`;
const photoBulkBar = () => selectBar([{ id: "bZip", label: "Download (zip)" }, { id: "bDel", label: "Delete", danger: true }]) + `<script>${PHOTO_BULK_JS}</script>`;

// ---------- Shared page layout ----------
const archiveCount = () => {
  try {
    return fs.readdirSync(DELETED_DIR).filter((f) => f.endsWith(".jpg")).length;
  } catch {
    return 0;
  }
};
function page(title, active, body) {
  const tab = (href, label, key, extra = "") => `<a href="${href}" class="${active === key ? "on" : ""}">${label}${extra}</a>`;
  const nArch = archiveCount();
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>${escapeHtml(title)} · Cetak Cetak Photobooth Dashboard</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500&display=swap" rel="stylesheet">
<style>
:root{--bg:#E7E6E7;--card:#fff;--ink:#1d1b1c;--muted:#6d6a6c;--line:#d3d1d3;--gold:#b08d57;--ok:#2f7a4a;--bad:#a1342d}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font-family:"Montserrat",system-ui,sans-serif;padding:0 16px 110px}
.wrap{max-width:1200px;margin:0 auto}
.topbar{background:#fff;margin:0 -16px 26px;padding:0 16px;box-shadow:0 1px 0 var(--line),0 4px 16px rgba(0,0,0,.04)}
.top{max-width:1200px;margin:0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:10px 20px;padding:14px 0}
.brand{display:flex;align-items:center;gap:14px;margin-right:auto;text-decoration:none;color:var(--ink)}
.brand img{height:52px;width:auto;display:block}
.brand span{font-size:17px;font-weight:600;padding-left:14px;border-left:1.5px solid var(--line)}
nav{display:flex;gap:4px;flex-wrap:wrap}
.out{margin:0}.out button{border:1.5px solid var(--line);background:none;border-radius:999px;padding:7px 14px;font:500 14px "Montserrat",sans-serif;color:var(--muted);cursor:pointer}.out button:hover{color:var(--ink);border-color:var(--ink)}
nav a{display:inline-flex;align-items:center;gap:6px;padding:8px 15px;border-radius:999px;text-decoration:none;color:var(--ink);font-weight:500;font-size:15px}
nav a:hover{background:rgba(29,27,28,.06)}
nav a.on{background:var(--ink);color:#fff}
nav .n{font-size:11px;font-weight:700;background:#efeeef;border-radius:999px;padding:2px 7px}
nav a.on .n{background:rgba(255,255,255,.22)}
h1{font-size:30px;font-weight:700;margin:0;line-height:1.15}
h2{font-size:21px;font-weight:700;margin:0}
.muted{color:var(--muted);font-size:14px}
.muted a{color:inherit}
.back{display:inline-block;color:var(--muted);font-size:14px;text-decoration:none;margin-bottom:6px}
.back:hover{color:var(--ink)}
.phead{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:12px 20px;margin-bottom:16px}
.ptitle p{margin:6px 0 0}
.pact{display:flex;gap:10px;flex-wrap:wrap}
.note{background:#fff;border-radius:12px;padding:12px 16px;font-size:14px;line-height:1.55;color:#4a4749;margin:0 0 18px;max-width:860px}
.empty{margin:40px 0;text-align:center}
.sechead{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin:28px 0 12px;padding-top:16px;border-top:1px solid var(--line)}
.sechead .right{margin-left:auto;display:flex;gap:8px;flex-wrap:wrap}
.step{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:50%;background:var(--ink);color:#fff;font-size:13px;font-weight:700;flex:none}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1.5px solid var(--ink);padding:9px 19px;background:var(--ink);color:#fff;border-radius:999px;text-decoration:none;font:700 14px "Montserrat",sans-serif;cursor:pointer;white-space:nowrap}
.btn.ghost{background:transparent;color:var(--ink)}
.btn.danger{background:transparent;color:var(--bad);border-color:var(--bad)}
.btn.danger.solid{background:var(--bad);color:#fff}
.btn.sm{padding:6px 13px;font-size:13px}
.btn:disabled{opacity:.5;cursor:default}
.panel{background:var(--card);border-radius:16px;padding:20px;box-shadow:0 4px 14px rgba(0,0,0,.06)}
.panel h2{display:flex;align-items:center;gap:10px}
label{display:block;font-weight:700;font-size:14px;margin:14px 0 6px}
label small{font-weight:400;color:var(--muted)}
input[type=text],textarea,select{width:100%;padding:10px 12px;border:1.5px solid var(--line);border-radius:10px;font:15px "Montserrat",sans-serif;color:var(--ink);background:#fff}
textarea{min-height:150px;line-height:1.45;resize:vertical}
input:focus,textarea:focus,select:focus{outline:none;border-color:var(--gold)}
.msg{font-size:14px;font-weight:700;min-height:20px}
.msg.ok{color:var(--ok)} .msg.bad{color:var(--bad)}
.cd{display:inline-block;font-size:13px;font-weight:700;padding:5px 12px;border-radius:999px;background:#efeeef;color:var(--muted)}
.cd.soon{background:#f4ecdf;color:#8a6a35} .cd.live{background:#e3efe7;color:var(--ok)} .cd.done{background:#efeeef;color:var(--muted)}
.tag{font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;background:#efeeef;color:var(--muted)}
.tag.on{background:#e3efe7;color:var(--ok)}
${GRID_CSS}
${SELBAR_CSS}
#ask,#qrbox{position:fixed;inset:0;z-index:20;background:rgba(29,27,28,.45);display:none;align-items:center;justify-content:center;padding:20px;backdrop-filter:blur(3px)}
#ask.on,#qrbox.on{display:flex;animation:askfade .15s ease-out}
#ask .box,#qrbox .box{background:#fff;border-radius:20px;max-width:420px;width:100%;padding:24px 24px 20px;box-shadow:0 20px 60px rgba(0,0,0,.25);animation:askpop .18s ease-out}
#ask h3,#qrbox h3{font-size:22px;font-weight:700;margin:0 0 8px}
#ask p{margin:0;color:#4a4749;font-size:15px;line-height:1.5}
#ask .btns{display:flex;justify-content:flex-end;gap:10px;margin-top:22px}
#qrbox .box{text-align:center}
#qrbox img{width:240px;height:240px;display:block;margin:6px auto 10px;border-radius:10px;background:#f2f1f2}
#qrbox .link{display:flex;gap:8px;margin:6px 0 4px} #qrbox .link input{flex:1;font-size:13px}
#qrbox .btns{display:flex;justify-content:center;flex-wrap:wrap;gap:10px;margin-top:16px}
@keyframes askfade{from{opacity:0}} @keyframes askpop{from{transform:translateY(8px) scale(.97);opacity:0}}
</style></head><body><header class="topbar"><div class="top"><a class="brand" href="/admin/events"><img src="/logo-day.png" alt="Cetak Cetak Photobooth"><span>Dashboard</span></a>
<nav>${tab("/admin/events", "Events", "events")}${tab("/admin/photos", "All photos", "photos")}${tab("/admin/looks", "AI looks", "looks")}${tab("/admin/cover", "Start screen", "cover")}${tab(
    "/admin/archive",
    "Archive",
    "archive",
    nArch ? ` <span class="n">${nArch}</span>` : ""
  )}</nav><form class="out" method="post" action="/admin/logout"><button type="submit" title="Sign out of the dashboard on this device">Sign out</button></form></div></header>
<div class="wrap">
${body}
</div>
<div id="ask" role="alertdialog" aria-modal="true" aria-labelledby="askT"><div class="box"><h3 id="askT"></h3><p id="askP"></p>
<div class="btns"><button class="btn ghost" id="askNo" type="button">Cancel</button><button class="btn" id="askYes" type="button">OK</button></div></div></div>
<div id="qrbox" role="dialog" aria-modal="true" aria-labelledby="qrT"><div class="box"><h3 id="qrT">Guest QR</h3>
<p class="muted" style="margin:0">Let the guest scan this to get their photo.</p><img id="qrImg" alt="QR code">
<div class="link"><input type="text" id="qrLink" readonly><button class="btn ghost" id="qrCopy" type="button">Copy</button></div>
<div class="btns"><a class="btn ghost" id="qrDl" download>Download QR</a><a class="btn ghost" id="qrOpen" target="_blank" rel="noopener">Open page</a><button class="btn" id="qrClose" type="button">Close</button></div></div></div>
<script>
// Our own confirm / message box (instead of the browser's grey pop-up).
// ask({ title, text, ok: 'Delete', danger: true }) → true if they press the button, false if Cancel.
function ask(o){
  const box = document.getElementById('ask'), yes = document.getElementById('askYes'), no = document.getElementById('askNo');
  document.getElementById('askT').textContent = o.title || '';
  document.getElementById('askP').textContent = o.text || '';
  yes.textContent = o.ok || 'OK'; yes.className = 'btn' + (o.danger ? ' danger solid' : '');
  no.hidden = !!o.noCancel;
  box.classList.add('on'); yes.focus();
  return new Promise(done => {
    const close = (v) => { box.classList.remove('on'); yes.onclick = no.onclick = box.onclick = null; document.removeEventListener('keydown', key, true); done(v); };
    const key = (e) => { if (e.key === 'Escape'){ e.stopPropagation(); close(false); } };
    yes.onclick = () => close(true); no.onclick = () => close(false);
    box.onclick = (e) => { if (e.target === box) close(false); };
    document.addEventListener('keydown', key, true);
  });
}
const tell = (title, text) => ask({ title, text, noCancel: true });
// Show one photo's guest QR (same link as the QR on the booth screen).
async function showQr(id){
  const box = document.getElementById('qrbox'), $q = (x) => document.getElementById(x);
  let d; try{ d = await fetch('/admin/api/photos/' + id + '/link').then(r => { if (!r.ok) throw 0; return r.json(); }); }
  catch(e){ return tell('QR not available', 'This photo may have been deleted. Reload the page.'); }
  $q('qrImg').src = '/admin/qr/' + id + '.png'; $q('qrLink').value = d.url; $q('qrOpen').href = d.url + '?staff=1';
  $q('qrDl').href = '/admin/qr/' + id + '.png?download=1'; $q('qrDl').download = 'qr-' + id + '.png'; $q('qrCopy').textContent = 'Copy';
  box.classList.add('on');
  const close = () => { box.classList.remove('on'); document.removeEventListener('keydown', key, true); };
  const key = (e) => { if (e.key === 'Escape'){ e.stopPropagation(); close(); } };
  document.addEventListener('keydown', key, true);
  $q('qrClose').onclick = close; box.onclick = (e) => { if (e.target === box) close(); };
  $q('qrCopy').onclick = async () => { try{ await navigator.clipboard.writeText(d.url); $q('qrCopy').textContent = 'Copied ✓'; }catch(e){ $q('qrLink').select(); } };
}
</script>
<script>
// Small helper for the forms: send JSON, show the result.
async function send(url, data, msgEl){
  if (msgEl){ msgEl.className = 'msg'; msgEl.textContent = 'Saving…'; }
  try{
    const r = await fetch(url, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(data || {}) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Something went wrong (' + r.status + ')');
    if (msgEl){ msgEl.className = 'msg ok'; msgEl.textContent = d.message || 'Saved ✓'; }
    return d;
  }catch(e){ if (msgEl){ msgEl.className = 'msg bad'; msgEl.textContent = e.message; } throw e; }
}
// Countdowns: any element with data-start / data-end (milliseconds) shows how long is left.
function dur(ms){ const m = Math.max(1, Math.round(ms / 60000)), d = Math.floor(m / 1440), h = Math.floor(m % 1440 / 60), mm = m % 60;
  return d ? d + ' day' + (d > 1 ? 's' : '') + (h ? ' ' + h + ' h' : '') : h ? h + ' h' + (mm ? ' ' + mm + ' min' : '') : mm + ' min'; }
function tick(){ const n = Date.now();
  document.querySelectorAll('[data-start]').forEach(el => { const s = +el.dataset.start, e = +el.dataset.end;
    if (n < s){ el.textContent = 'Starts in ' + dur(s - n); el.className = 'cd soon'; }
    else if (n < e){ el.textContent = 'Live now · ' + dur(e - n) + ' left'; el.className = 'cd live'; }
    else { el.textContent = 'Ended'; el.className = 'cd done'; } }); }
tick(); setInterval(tick, 30000);
</script>
</body></html>`;
}

// ---------- All photos tab ----------
function photosPage(req) {
  const all = listPhotos();
  const pages = Math.max(1, Math.ceil(all.length / PHOTOS_PER_PAGE));
  const pageNo = Math.min(pages, Math.max(1, parseInt(req.query.page, 10) || 1));
  const photos = all.slice((pageNo - 1) * PHOTOS_PER_PAGE, pageNo * PHOTOS_PER_PAGE);
  const perDay = new Map();
  for (const p of all) perDay.set(p.day, (perDay.get(p.day) || 0) + 1);

  const days = new Map();
  photos.forEach((p) => (days.get(p.day) || days.set(p.day, []).get(p.day)).push(p));
  const sections = [...days.entries()]
    .map(([day, list]) => {
      const n = perDay.get(day);
      return `<section><div class="sechead"><h2>${escapeHtml(dayLabel(list[0].date))}</h2><span class="muted">${n} photo${n === 1 ? "" : "s"}</span>
<div class="right"><button type="button" class="btn ghost sm" onclick="selectIn(this.closest('section'))">Select this day</button><a class="btn sm" href="/admin/zip?day=${day}">${ICON.download} Download day</a></div></div>
<div class="grid">${list.map((p) => photoCard(p, "photos", `/admin/thumb/${p.id}`)).join("")}</div></section>`;
    })
    .join("");

  const pager =
    pages > 1
      ? `<div class="pager">${pageNo > 1 ? `<a class="btn ghost" href="/admin/photos?page=${pageNo - 1}">‹ Newer</a>` : ""}
<span class="muted">Page ${pageNo} of ${pages}</span>${pageNo < pages ? `<a class="btn ghost" href="/admin/photos?page=${pageNo + 1}">Older ›</a>` : ""}</div>`
      : "";

  return page(
    "All photos",
    "photos",
    `<style>.pager{display:flex;align-items:center;justify-content:center;gap:16px;margin:30px 0}</style>
${pageHead(
  "All photos",
  `${all.length} photo${all.length === 1 ? "" : "s"} from every event, newest first (Malaysia time). Tap a photo to view it large, or tick the circle to choose several.`,
  all.length ? `<a class="btn ghost" href="/admin/zip">${ICON.download} Download everything</a>` : ""
)}
${archiveNote(listArchived())}
${sections || `<p class="empty muted">No photos yet.</p>`}
${pager}
${viewerBlock(photos.map((p) => ({ src: `/photos/${p.id}.jpg`, id: p.id, caption: [dayLabel(p.date), p.eventName, photoCaption(p)].filter(Boolean).join(" · ") })), true)}
${photoBulkBar()}`
  );
}


// ---------- Cover editor (default cover, and each event's own cover) ----------
// The start-screen editor (preview + form). Used on the Start screen tab and inside each event page.
// All element ids start with "cv-" so it can sit on a page that has its own form.
const COVER_CSS = `
.cvcols{display:grid;grid-template-columns:minmax(0,300px) minmax(0,1fr);gap:28px;align-items:start}
@media (max-width:760px){.cvcols{grid-template-columns:1fr}}
.preview{position:relative;width:100%;max-width:300px;aspect-ratio:9/16;border-radius:18px;overflow:hidden;background:#E7E6E7 center/cover no-repeat;box-shadow:0 10px 30px rgba(0,0,0,.15);margin:0 auto}
.preview .shade{position:absolute;inset:0}
.preview video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.preview video:not([src]){display:none}
.cvhint{font-size:12px;color:var(--muted);margin:6px 0 0}
.cvbar{height:6px;border-radius:3px;background:#efeeef;overflow:hidden;margin-top:8px;display:none}
.cvbar i{display:block;height:100%;width:0;background:var(--ink);transition:width .2s}
.preview .txt{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;padding:0 18px 16%;text-align:center}
.preview .eb{letter-spacing:.3em;text-transform:uppercase;font-size:9px;opacity:.75;margin-bottom:6px}
.preview .ti{font-weight:600;font-size:32px;line-height:1.05;white-space:pre-line}.preview .ti:empty{display:none}
.preview .tg{font-style:italic;font-size:14px;opacity:.8;margin-top:6px}
.preview .bt{margin-top:14px;border-radius:999px;padding:9px 22px;font-weight:700;font-size:12px;cursor:grab;touch-action:none;user-select:none;white-space:nowrap}
.preview .bt.placed{position:absolute;translate:-50% -50%;margin:0;z-index:3;box-shadow:0 0 0 2px #0080ff}
.preview .bt.dragging{cursor:grabbing}
.preview.dark{color:#1d1b1c} .preview.dark .bt{background:#1d1b1c;color:#fff}
.preview.light{color:#fff} .preview.light .bt{background:#fff;color:#1d1b1c}
.preview.dark.has-img .shade{background:linear-gradient(to bottom,rgba(231,230,231,.75) 0%,rgba(231,230,231,0) 22%),linear-gradient(to top,rgba(231,230,231,.92) 0%,rgba(231,230,231,.55) 40%,rgba(231,230,231,0) 70%)}
.preview.light.has-img .shade{background:linear-gradient(to bottom,rgba(20,18,19,.55) 0%,rgba(20,18,19,0) 22%),linear-gradient(to top,rgba(20,18,19,.72) 0%,rgba(20,18,19,.35) 40%,rgba(20,18,19,0) 70%)}
.preview .logo{position:absolute;z-index:1;top:5%;left:50%;transform:translateX(-50%);width:32%}
.preview.dark .logo.night,.preview.light .logo.day{display:none}
.preview .logo.client{width:32%;height:13%;object-fit:contain}
.preview .logo.client:not([src]){display:none}
.preview[data-logo=none] .logo,.preview[data-logo=client] .logo.day,.preview[data-logo=client] .logo.night,.preview[data-logo=ours] .logo.client{display:none!important}
.radio{display:flex;gap:16px;flex-wrap:wrap;font-size:15px}
.radio label{display:flex;gap:6px;align-items:center;font-weight:500;margin:0}
.cvfile{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.cvacts{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:20px}`;

function coverEditor(c, saveUrl) {
  const imgUrl = c.image ? `/cover/${c.image}` : "";
  const vidUrl = c.video ? `/cover/${c.video}` : "";
  return `<div class="cvcols">
<div><div id="cv-pv" class="preview ${escapeHtml(c.textStyle)}${imgUrl || vidUrl ? " has-img" : ""}" style="${imgUrl ? `background-image:url('${imgUrl}')` : ""}">
<video id="cv-vid" muted loop playsinline autoplay ${vidUrl ? `src="${vidUrl}"` : ""}></video><div class="shade"></div><img class="logo day" src="/logo-day.png" alt=""><img class="logo night" src="/logo-night.png" alt=""><img class="logo client" id="cv-clogo" alt="" ${c.logoFile ? `src="/cover/${c.logoFile}"` : ""}><div class="txt"><div class="eb" id="cv-pvTop"></div><div class="ti" id="cv-pvTitle"></div><div class="tg" id="cv-pvTag"></div><div class="bt" id="cv-pvBtn"></div></div></div>
<p class="muted" style="text-align:center;margin-bottom:6px">Preview (the Roam screen)</p>
<p class="cvhint" style="text-align:center">Drag the <b>Tap to start</b> button to move it.</p>
<p style="text-align:center;margin:8px 0 0"><button class="btn ghost sm" id="cv-btnback" type="button" hidden>Put the button back under the text</button></p></div>
<div>
<label>Background photo <small>– portrait works best, e.g. 1080×1920 or bigger</small></label>
<div class="cvfile"><input type="file" id="cv-file" accept="image/*"><button class="btn ghost sm" id="cv-remove" type="button" ${imgUrl ? "" : "hidden"}>Remove photo</button></div>
<label>Background video <small>– optional, MP4, plays on repeat with no sound</small></label>
<div class="cvfile"><input type="file" id="cv-vfile" accept="video/mp4,video/webm"><button class="btn ghost sm" id="cv-vremove" type="button" ${vidUrl ? "" : "hidden"}>Remove video</button></div>
<div class="cvbar" id="cv-vbar"><i></i></div>
<p class="cvhint">Best: portrait 1080×1920, 10–30 seconds, under ${VIDEO_MAX_MB} MB. If there's a video, it plays instead of the photo (the photo shows while the video loads).</p>
<label>Logo at the top <small>– for white-label events, use the client's logo or none</small></label>
<div class="radio"><label><input type="radio" name="cv-logo" value="ours"> Cetak Cetak Photobooth</label>
<label><input type="radio" name="cv-logo" value="client"> Client's logo</label>
<label><input type="radio" name="cv-logo" value="none"> No logo</label></div>
<div class="cvfile" id="cv-lrow" style="margin-top:10px" hidden><input type="file" id="cv-lfile" accept="image/png,image/jpeg,image/webp"><span class="cvhint" style="margin:0">PNG with a see-through background looks best</span></div>
<p class="cvhint" id="cv-wl" style="color:#b54708;font-weight:600" hidden>⚠ The text below still says "Cetak Cetak". For a white-label event, change it to the client's wording.</p>
<label for="cv-topLine">Small line at the top <small>– e.g. client or event name</small></label><input type="text" id="cv-topLine" maxlength="60">
<label for="cv-title">Big title <small>– e.g. "AI Portrait Studio" · press Enter for a second line · leave empty for none</small></label><textarea id="cv-title" maxlength="80" style="min-height:70px"></textarea>
<label for="cv-tagline">Tagline <small>– e.g. "Aiman &amp; Sofea · 12.12.2026"</small></label><input type="text" id="cv-tagline" maxlength="100">
<label for="cv-buttonText">Button text</label><input type="text" id="cv-buttonText" maxlength="30">
<label>Text colour</label>
<div class="radio"><label><input type="radio" name="cv-ts" value="dark"> Dark text (for light photos)</label>
<label><input type="radio" name="cv-ts" value="light"> White text (for dark photos)</label></div>
<div class="cvacts"><button class="btn" id="cv-save" type="button">Save start screen</button><button class="btn ghost" id="cv-reset" type="button">Back to default text</button><span class="msg" id="cv-msg"></span></div>
</div></div>
<script>
(function(){
const saved = ${jsonForScript(c)}, defaults = ${jsonForScript(DEFAULT_COVER)};
const $ = (id) => document.getElementById('cv-' + id), pv = $('pv');
let newImage = null, removeImage = false, newVideo = null, removeVideo = false, uploading = false, newLogo = null, btnPos = null;
// Tap to start button: drag it on the preview; position saved in % of the screen (centre of the button)
const pvBtn = $('pvBtn');
function placeBtn(){
  pvBtn.classList.toggle('placed', !!btnPos); $('btnback').hidden = !btnPos;
  pvBtn.style.left = btnPos ? btnPos.x + '%' : ''; pvBtn.style.top = btnPos ? btnPos.y + '%' : '';
}
pvBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault(); pvBtn.setPointerCapture(e.pointerId); pvBtn.classList.add('dragging');
  const move = (ev) => {
    const r = pv.getBoundingClientRect(), cl = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    btnPos = { x: Math.round(cl((ev.clientX - r.left) / r.width * 100, 12, 88) * 10) / 10, y: Math.round(cl((ev.clientY - r.top) / r.height * 100, 4, 96) * 10) / 10 };
    placeBtn();
  };
  move(e);
  pvBtn.onpointermove = move;
  pvBtn.onpointerup = () => { pvBtn.onpointermove = null; pvBtn.classList.remove('dragging'); $('msg').className = 'msg'; $('msg').textContent = 'Button moved – press Save start screen.'; };
});
$('btnback').onclick = () => { btnPos = null; placeBtn(); $('msg').className = 'msg'; $('msg').textContent = 'Button goes back under the text – press Save start screen.'; };
const vid = $('vid');
function fill(c){ $('topLine').value = c.topLine; $('title').value = c.title; $('tagline').value = c.tagline; $('buttonText').value = c.buttonText;
  document.querySelector('input[name=cv-ts][value=' + (c.textStyle === 'light' ? 'light' : 'dark') + ']').checked = true;
  document.querySelector('input[name=cv-logo][value=' + (['client', 'none'].includes(c.logo) ? c.logo : 'ours') + ']').checked = true;
  btnPos = c.btn && typeof c.btn.x === 'number' ? { x: c.btn.x, y: c.btn.y } : null; placeBtn(); draw(); }
function logoMode(){ return document.querySelector('input[name=cv-logo]:checked').value; }
function style(){ return document.querySelector('input[name=cv-ts]:checked').value; }
function draw(){
  $('pvTop').textContent = $('topLine').value; $('pvTitle').textContent = $('title').value;
  $('pvTag').textContent = $('tagline').value; $('pvBtn').textContent = $('buttonText').value || 'Tap to start';
  pv.classList.toggle('dark', style() === 'dark'); pv.classList.toggle('light', style() === 'light');
  pv.dataset.logo = logoMode(); $('lrow').hidden = logoMode() !== 'client';
  $('wl').hidden = logoMode() === 'ours' || !/cetak/i.test([$('topLine').value, $('title').value, $('tagline').value, $('buttonText').value].join(' '));
}
document.querySelectorAll('input[name=cv-logo]').forEach(r => r.addEventListener('change', draw));
// Client logo: shrunk in the browser (max 1200×600), kept as PNG so see-through stays see-through.
$('lfile').addEventListener('change', async () => {
  const f = $('lfile').files[0]; if (!f) return;
  try{
    const bmp = await createImageBitmap(f);
    const s = Math.min(1, 1200 / bmp.width, 600 / bmp.height);
    const cv = document.createElement('canvas'); cv.width = Math.round(bmp.width * s); cv.height = Math.round(bmp.height * s);
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
    newLogo = cv.toDataURL('image/png'); $('clogo').src = newLogo;
    $('msg').className = 'msg'; $('msg').textContent = 'Logo ready – press Save start screen.';
  }catch(e){ $('msg').className = 'msg bad'; $('msg').textContent = 'Could not read that logo. Try a PNG or JPG.'; }
});
['topLine','title','tagline','buttonText'].forEach(id => $(id).addEventListener('input', draw));
document.querySelectorAll('input[name=cv-ts]').forEach(r => r.addEventListener('change', draw));
// Shrink the photo in the browser before sending (fast upload, small file), max 1440×2560.
$('file').addEventListener('change', async () => {
  const f = $('file').files[0]; if (!f) return;
  try{
    const bmp = await createImageBitmap(f);
    const s = Math.min(1, 1440 / bmp.width, 2560 / bmp.height);
    const cv = document.createElement('canvas'); cv.width = Math.round(bmp.width * s); cv.height = Math.round(bmp.height * s);
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
    newImage = cv.toDataURL('image/jpeg', 0.88); removeImage = false;
    pv.style.backgroundImage = 'url(' + newImage + ')'; pv.classList.add('has-img'); $('remove').hidden = false;
    $('msg').className = 'msg'; $('msg').textContent = 'Photo ready – press Save start screen.';
  }catch(e){ $('msg').className = 'msg bad'; $('msg').textContent = 'Could not read that photo. Try a JPG or PNG.'; }
});
$('remove').onclick = () => { newImage = null; removeImage = true; $('file').value = ''; pv.style.backgroundImage = ''; if (!vid.getAttribute('src')) pv.classList.remove('has-img'); $('remove').hidden = true;
  $('msg').className = 'msg'; $('msg').textContent = 'Photo will be removed – press Save start screen.'; };
// Video: uploaded straight away (with a progress bar), then saved with the rest when staff press Save.
$('vfile').addEventListener('change', () => {
  const f = $('vfile').files[0]; if (!f) return;
  const bad = (t) => { $('msg').className = 'msg bad'; $('msg').textContent = t; $('vfile').value = ''; };
  if (!['video/mp4', 'video/webm'].includes(f.type)) return bad('Please pick an MP4 video. (iPhone .MOV: export or convert it to MP4 first.)');
  if (f.size > ${VIDEO_MAX_MB} * 1024 * 1024) return bad('That video is ' + Math.round(f.size / 1048576) + ' MB. Please keep it under ${VIDEO_MAX_MB} MB.');
  const bar = $('vbar'), x = new XMLHttpRequest();
  uploading = true; $('save').disabled = true; bar.style.display = 'block'; bar.firstChild.style.width = '0';
  $('msg').className = 'msg'; $('msg').textContent = 'Uploading video…';
  x.upload.onprogress = (e) => { if (e.lengthComputable){ const pc = Math.round(e.loaded / e.total * 100); bar.firstChild.style.width = pc + '%'; $('msg').textContent = 'Uploading video… ' + pc + '%'; } };
  x.onload = () => {
    uploading = false; $('save').disabled = false; bar.style.display = 'none';
    let d = {}; try{ d = JSON.parse(x.responseText); }catch(e){}
    if (x.status !== 200) return bad(d.error || 'Upload failed (' + x.status + ').');
    newVideo = d.file; removeVideo = false; vid.src = d.url; vid.play().catch(() => {});
    pv.classList.add('has-img'); $('vremove').hidden = false;
    $('msg').className = 'msg'; $('msg').textContent = 'Video ready – press Save start screen.';
  };
  x.onerror = () => { uploading = false; $('save').disabled = false; bar.style.display = 'none'; bad('Upload failed. Check the internet and try again.'); };
  x.open('POST', '/admin/api/upload-video'); x.setRequestHeader('Content-Type', f.type); x.send(f);
});
$('vremove').onclick = () => { newVideo = null; removeVideo = true; $('vfile').value = ''; vid.removeAttribute('src'); vid.load(); $('vremove').hidden = true;
  if (!pv.style.backgroundImage) pv.classList.remove('has-img');
  $('msg').className = 'msg'; $('msg').textContent = 'Video will be removed – press Save start screen.'; };
$('reset').onclick = () => fill({ ...defaults, textStyle: style() });
$('save').onclick = async () => {
  if (uploading) return;
  if (logoMode() === 'client' && !newLogo && !$('clogo').getAttribute('src')){ $('msg').className = 'msg bad'; $('msg').textContent = "Please choose the client's logo file first."; return; }
  $('save').disabled = true;
  try{
    await send(${jsonForScript(saveUrl)}, { topLine: $('topLine').value, title: $('title').value, tagline: $('tagline').value,
      buttonText: $('buttonText').value, textStyle: style(), image: newImage || undefined, removeImage, video: newVideo || undefined, removeVideo, logo: logoMode(), logoImage: newLogo || undefined, btn: btnPos }, $('msg'));
    newImage = null; removeImage = false; newVideo = null; removeVideo = false; newLogo = null; $('file').value = ''; $('vfile').value = ''; $('lfile').value = '';
  }catch(e){} finally{ $('save').disabled = false; }
};
fill(saved);
})();
</script>`;
}

// ---------- Booth settings (countdowns, review time, mirror). Used on each event page and the Start screen tab ----------
const BOOTH_CSS = `
.bsrow{display:grid;grid-template-columns:1fr auto;gap:4px 16px;align-items:center;margin:0 0 18px}
.bsrow .lbl{grid-column:1/-1;font-weight:700;font-size:14px}
.bsrow .lbl small{font-weight:400;color:var(--muted)}
.bsrow input[type=range]{width:100%;accent-color:var(--ink);height:28px}
.bsnum{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--muted)}
.bsnum input{width:64px;padding:8px;text-align:center;border:1.5px solid var(--line);border-radius:10px;font:600 15px "Montserrat",sans-serif;color:var(--ink)}
.bsflip{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0 4px;border-top:1px solid var(--line)}
.bsflip b{display:block;font-size:14px} .bsflip small{color:var(--muted);font-size:13px}
.toggle{position:relative;display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-weight:700;font-size:13px;margin:0}
.toggle input{position:absolute;opacity:0;width:0;height:0}
.toggle .tr{width:46px;height:26px;border-radius:999px;background:#c9c7c9;position:relative;transition:background .15s}
.toggle .tr:after{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transition:transform .15s}
.toggle input:checked + .tr{background:var(--ink)} .toggle input:checked + .tr:after{transform:translateX(20px)}
.toggle input:focus-visible + .tr{outline:2px solid var(--gold);outline-offset:2px}`;
function boothSettingsBlock(b, saveUrl) {
  b = cleanBooth({ ...DEFAULT_BOOTH, ...b });
  const row = (key, label, hint, min, max) => `<div class="bsrow"><div class="lbl">${label} <small>– ${hint}</small></div>
<input type="range" id="bs-${key}-r" min="${min}" max="${max}" step="1" value="${b[key]}"><span class="bsnum"><input type="number" id="bs-${key}" min="${min}" max="${max}" value="${b[key]}"> sec</span></div>`;
  return `${row("countFirst", "Countdown before photo 1", "the 3-2-1 before the guest's first shot", 1, 10)}
${row("countOther", "Countdown before other photos", "after the guest presses Retake / Try again", 1, 10)}
${row("review", "Photo review time", "guest sees their shot (with a Retake button) before it goes to the AI · 0 = no review", 0, 10)}
<div class="bsflip"><div><b>Mirror the photo</b><small>On: saved photo looks like the screen (like a mirror). Off: true left/right – words on clothes, banners and backdrops read correctly.</small></div>
<label class="toggle"><input type="checkbox" id="bs-mirror" ${b.mirror ? "checked" : ""}><span class="tr"></span><span id="bs-mirror-t">${b.mirror ? "ON" : "OFF"}</span></label></div>
<div class="actions" style="display:flex;gap:12px;align-items:center;margin-top:16px"><button class="btn" id="bs-save" type="button">Save booth settings</button><span class="msg" id="bs-msg"></span></div>
<script>
(function(){
const $ = (id) => document.getElementById('bs-' + id);
['countFirst','countOther','review'].forEach(k => {
  const r = $(k + '-r'), n = $(k);
  r.oninput = () => { n.value = r.value; };
  n.oninput = () => { if (n.value !== '') r.value = n.value; };
});
$('mirror').onchange = () => { $('mirror-t').textContent = $('mirror').checked ? 'ON' : 'OFF'; };
$('save').onclick = async () => {
  $('save').disabled = true;
  try{ await send(${jsonForScript(saveUrl)}, { countFirst: +$('countFirst').value, countOther: +$('countOther').value, review: +$('review').value, mirror: $('mirror').checked }, $('msg')); }
  catch(e){} finally{ $('save').disabled = false; }
};
})();
</script>`;
}

// ---------- Start screen tab (the cover when no event is on) ----------
function coverPage(c, { heading, intro, saveUrl, active = "cover", back = "", booth = null }) {
  return page(
    heading,
    active,
    `<style>${COVER_CSS}${BOOTH_CSS}</style>${pageHead(heading, intro, "", back)}<div class="panel">${coverEditor(c, saveUrl)}</div>
${booth ? `<div class="panel" style="margin-top:20px;max-width:760px"><h2 style="margin-bottom:4px">Booth settings</h2><p class="muted" style="margin:0 0 18px">For the main address (no event). Each event has its own on its event page.</p>${boothSettingsBlock(booth.values, booth.saveUrl)}</div>` : ""}`
  );
}

// ---------- Looks tab ----------
function looksPage(baseRules) {
  const themes = loadThemes();
  const cards = themes
    .map(
      (t, i) => `<div class="panel look" data-id="${escapeHtml(t.id)}">
<div class="lookhead"><h2>${escapeHtml(t.name)}</h2>${t.enabled ? `<span class="tag on">On the booth</span>` : `<span class="tag">Hidden</span>`}
<span class="spacer"></span><button class="btn ghost sm" data-move="-1" ${i === 0 ? "disabled" : ""} title="Move up">↑</button><button class="btn ghost sm" data-move="1" ${i === themes.length - 1 ? "disabled" : ""} title="Move down">↓</button></div>
<div class="two"><div><label>Name on the booth</label><input type="text" class="f-name" maxlength="60" value="${escapeHtml(t.name)}"></div>
<div><label>Short description</label><input type="text" class="f-subtitle" maxlength="120" value="${escapeHtml(t.subtitle || "")}"></div></div>
<label>Cover picture <small>– shown to guests on the booth's "Choose your look" screen. Best: a finished AI photo of this look without the event frame, portrait shape. Saved straight away.</small></label>
<div class="refs lcover" data-cover="${LOOK_COVER.test(t.cover || "") ? t.cover : ""}"></div>
<label>Prompt <small>– what the AI should do. Describe outfit, place, lighting, framing.</small></label>
<textarea class="f-prompt" maxlength="4000">${escapeHtml(t.prompt)}</textarea>
<label>Reference pictures <small>– up to ${MAX_REFS}, e.g. the gown, the backdrop, the lighting you want. The AI copies the style, never the faces. Saved straight away.</small></label>
<div class="refs lrefs" data-refs="${escapeHtml(JSON.stringify(t.refs || []))}"></div>
<div class="two"><div><label>Most people allowed</label><select class="f-max">${[1, 2, 3, 4].map((n) => `<option ${n === (t.maxPeople || 4) ? "selected" : ""}>${n}</option>`).join("")}</select></div>
<div><label>Show on the booth?</label><label class="check"><input type="checkbox" class="f-enabled" ${t.enabled ? "checked" : ""}> Yes, guests can pick this look</label></div></div>
<div class="actions"><button class="btn save">Save</button><span class="msg"></span><span class="spacer"></span><button class="btn danger del">Delete</button></div>
</div>`
    )
    .join("");

  return page(
    "AI looks",
    "looks",
    `<style>
.look{margin-bottom:18px}
.lookhead{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.tag{font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;background:#efeeef;color:var(--muted)}
.tag.on{background:#e3efe7;color:var(--ok)}
.spacer{flex:1}
.two{display:grid;grid-template-columns:1fr 1fr;gap:0 16px}
@media (max-width:640px){.two{grid-template-columns:1fr}}
label.check{display:flex;gap:8px;align-items:center;font-weight:500;padding:10px 0}
.actions{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:16px}
details{margin:6px 0 22px}
.refs{display:flex;gap:10px;flex-wrap:wrap;margin:6px 0 4px}
.ref{position:relative;width:96px;height:128px;border-radius:12px;overflow:hidden;background:#efeeef}
.ref img{width:100%;height:100%;object-fit:cover;display:block;cursor:zoom-in}
.ref button{position:absolute;top:5px;right:5px;width:26px;height:26px;border-radius:50%;border:0;background:rgba(255,255,255,.92);color:#b3261e;font:700 15px/1 Montserrat,sans-serif;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.2)}
.refadd{width:96px;height:128px;border-radius:12px;border:2px dashed #cfcdcf;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;color:var(--muted);font-size:12px;font-weight:600;cursor:pointer;text-align:center;background:#fff}
.refadd b{font-size:26px;line-height:1;color:#1d1b1c}
.refs .refadd{margin:0}
.refadd.busy{opacity:.6;pointer-events:none}
.refbig{position:fixed;inset:0;background:rgba(29,27,28,.85);display:flex;align-items:center;justify-content:center;z-index:50;cursor:zoom-out}
.refbig img{max-width:92vw;max-height:92vh;border-radius:12px}
summary{cursor:pointer;font-weight:700;font-size:14px}
pre{white-space:pre-wrap;background:#fff;border-radius:12px;padding:14px;font:13px/1.5 "Montserrat",sans-serif;color:#4a4749}
</style>
${pageHead("AI looks", "The styles guests choose from on the booth (outfit, place, lighting). Changes apply from the next guest.", `<button class="btn" id="add">+ Add a new look</button>`)}
<details><summary>Rules always added to every look (you don't need to repeat these)</summary><pre>${escapeHtml(baseRules.trim())}</pre></details>
${cards}
<script>
// Reference pictures: shrink in the browser (max 1280px), upload one by one, show as a row of thumbnails.
const MAX_REFS = ${MAX_REFS};
function shrink(file){
  return new Promise((ok, bad) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => { const k = Math.min(1, 1280 / Math.max(img.width, img.height)), c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); ok(c.toDataURL('image/jpeg', 0.85)); };
    img.onerror = () => { URL.revokeObjectURL(url); bad(new Error('Could not read ' + file.name + ' – try a JPG or PNG.')); };
    img.src = url;
  });
}
function drawRefs(card){
  const box = card.querySelector('.lrefs'), id = card.dataset.id, msg = card.querySelector('.msg');
  const refs = JSON.parse(box.dataset.refs || '[]');
  box.innerHTML = refs.map(f => '<div class="ref"><img src="/admin/ref/' + f + '" alt="" loading="lazy"><button type="button" title="Remove" data-f="' + f + '">×</button></div>').join('')
    + (refs.length < MAX_REFS ? '<label class="refadd"><b>+</b>Add pictures<small>' + refs.length + ' of ' + MAX_REFS + '</small><input type="file" accept="image/*" multiple hidden></label>' : '');
  box.querySelectorAll('.ref img').forEach(im => im.onclick = () => { const d = document.createElement('div'); d.className = 'refbig'; d.innerHTML = '<img src="' + im.src + '">'; d.onclick = () => d.remove(); document.body.appendChild(d); });
  box.querySelectorAll('.ref button').forEach(b => b.onclick = async () => {
    if (!(await ask({ title: 'Remove this reference picture?', text: 'The AI will stop using it for this look.', ok: 'Remove', danger: true }))) return;
    try{ const d = await send('/admin/api/looks/' + encodeURIComponent(id) + '/refs/delete', { file: b.dataset.f }, msg); box.dataset.refs = JSON.stringify(d.refs); drawRefs(card); }catch(e){}
  });
  const input = box.querySelector('input[type=file]');
  if (input) input.onchange = async () => {
    const files = [...input.files].slice(0, MAX_REFS - refs.length), add = box.querySelector('.refadd');
    if (input.files.length > files.length) tell('Only ' + MAX_REFS + ' pictures per look', 'The first ' + files.length + ' were added.');
    add.classList.add('busy');
    for (const f of files){
      try{ const d = await send('/admin/api/looks/' + encodeURIComponent(id) + '/refs', { image: await shrink(f) }, msg); box.dataset.refs = JSON.stringify(d.refs); }
      catch(e){ msg.className = 'msg bad'; msg.textContent = e.message; break; }
    }
    drawRefs(card);
  };
}
// Cover picture: one per look, shown to guests on the booth.
function drawCover(card){
  const box = card.querySelector('.lcover'), id = card.dataset.id, msg = card.querySelector('.msg'), f = box.dataset.cover;
  box.innerHTML = (f ? '<div class="ref"><img src="/cover/' + f + '" alt="Cover picture"><button type="button" title="Remove cover picture" aria-label="Remove cover picture">×</button></div>' : '')
    + '<label class="refadd"><b>' + (f ? '↻' : '+') + '</b>' + (f ? 'Change cover' : 'Add cover') + '<input type="file" accept="image/*" hidden></label>';
  const im = box.querySelector('.ref img'), rm = box.querySelector('.ref button'), input = box.querySelector('input');
  if (im) im.onclick = () => { const d = document.createElement('div'); d.className = 'refbig'; d.innerHTML = '<img src="' + im.src + '">'; d.onclick = () => d.remove(); document.body.appendChild(d); };
  const save = async (image) => { const d = await send('/admin/api/looks/' + encodeURIComponent(id) + '/cover', { image: image }, msg); box.dataset.cover = d.cover || ''; };
  if (rm) rm.onclick = async () => {
    if (!(await ask({ title: 'Remove this cover picture?', text: 'Guests will see only the name of this look.', ok: 'Remove', danger: true }))) return;
    try{ await save(null); drawCover(card); }catch(e){}
  };
  input.onchange = async () => {
    if (!input.files[0]) return;
    box.querySelector('.refadd').classList.add('busy');
    try{ await save(await shrink(input.files[0])); }catch(e){ msg.className = 'msg bad'; msg.textContent = e.message; }
    drawCover(card);
  };
}
document.querySelectorAll('.look').forEach(card => {
  drawRefs(card); drawCover(card);
  const id = card.dataset.id, msg = card.querySelector('.msg'), q = (s) => card.querySelector(s);
  q('.save').onclick = async () => {
    q('.save').disabled = true;
    try{ await send('/admin/api/looks/' + encodeURIComponent(id), { name: q('.f-name').value, subtitle: q('.f-subtitle').value,
      prompt: q('.f-prompt').value, maxPeople: +q('.f-max').value, enabled: q('.f-enabled').checked }, msg);
      card.querySelector('h2').textContent = q('.f-name').value;
      const tag = card.querySelector('.tag'); tag.className = 'tag' + (q('.f-enabled').checked ? ' on' : ''); tag.textContent = q('.f-enabled').checked ? 'On the booth' : 'Hidden';
    }catch(e){} finally{ q('.save').disabled = false; }
  };
  q('.del').onclick = async () => {
    if (!(await ask({ title: 'Delete “' + q('.f-name').value + '”?', text: 'Guests will no longer see this look. This cannot be undone.', ok: 'Delete look', danger: true }))) return;
    try{ await send('/admin/api/looks/' + encodeURIComponent(id) + '/delete', {}, msg); location.reload(); }catch(e){}
  };
  card.querySelectorAll('[data-move]').forEach(b => b.onclick = async () => {
    try{ await send('/admin/api/looks/' + encodeURIComponent(id) + '/move', { dir: +b.dataset.move }, msg); location.reload(); }catch(e){}
  });
});
document.getElementById('add').onclick = async () => {
  try{ const d = await send('/admin/api/looks', {}); location.href = '/admin/looks#' + d.id; location.reload(); }catch(e){ tell('Could not add a look', e.message); }
};
</script>`
  );
}

// ---------- Events tab ----------
const countdown = (e) => {
  const { start, end } = eventTimes(e);
  return `<span class="cd" data-start="${start}" data-end="${end}"></span>`;
};

function eventsPage(base) {
  const now = Date.now();
  const onBooth = boothEvent();
  const byEvent = new Map(); // newest first
  for (const p of listPhotos()) if (p.eventId) (byEvent.get(p.eventId) || byEvent.set(p.eventId, []).get(p.eventId)).push(p);
  const events = loadEvents().map((e) => ({ ...e, t: eventTimes(e) }));
  const coming = events.filter((e) => e.t.end > now).sort((a, b) => a.t.start - b.t.start);
  const past = events.filter((e) => e.t.end <= now).sort((a, b) => b.t.start - a.t.start);
  const card = (e) => {
    const photos = byEvent.get(e.id) || [];
    const n = photos.length, SHOW = 6;
    const start = new Date(e.t.start), end = new Date(e.t.end);
    const thumbs = n
      ? `<div class="strip">${photos.slice(0, SHOW).map((p) => `<img loading="lazy" src="/admin/thumb/${p.id}" alt="">`).join("")}${n > SHOW ? `<span class="more">+${n - SHOW}</span>` : ""}</div>`
      : "";
    return `<a class="panel ev" href="/admin/events/${e.id}"><div class="evmain">
<div class="evtop"><h2>${escapeHtml(e.name)}</h2>${countdown(e)}</div>
<div class="facts"><span>${ICON.cal} ${escapeHtml(dayLabel(start))}</span><span>${ICON.clock} <b>${escapeHtml(timeLabel(start))} – ${escapeHtml(timeLabel(end))}</b></span>${e.location ? `<span>${ICON.pin} ${escapeHtml(e.location)}</span>` : ""}</div>
<div class="evtags"><span class="tag code">Booth link /${escapeHtml(e.code)}</span>${onBooth?.id === e.id ? `<span class="tag on">On the main booth address now</span>` : ""}${e.albumOn ? `<span class="tag">Album shared</span>` : ""}<span class="muted">${n} photo${n === 1 ? "" : "s"} · open ›</span></div>
</div>${thumbs}</a>`;
  };
  return page(
    "Events",
    "events",
    `<style>
.ev{display:flex;flex-wrap:wrap;gap:14px 20px;align-items:center;justify-content:space-between;text-decoration:none;color:inherit;margin-bottom:12px}
.evmain{min-width:260px;flex:1}
.facts{display:flex;flex-wrap:wrap;gap:6px 18px;font-size:14px;color:#4a4749;margin:2px 0 10px}
.facts span{display:inline-flex;align-items:center;gap:6px}
.facts svg{width:16px;height:16px;color:var(--muted)}
.evtags{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.strip{display:flex;gap:6px;align-items:center}
.strip img{width:56px;height:84px;object-fit:cover;border-radius:8px;background:#f2f1f2}
.strip .more{display:flex;align-items:center;justify-content:center;width:56px;height:84px;border-radius:8px;background:#efeeef;color:var(--muted);font-weight:700;font-size:14px}
@media (max-width:640px){.strip img:nth-child(n+4){display:none}}
.ev:hover{box-shadow:0 6px 20px rgba(0,0,0,.12)}
.evtop{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;margin-bottom:6px}
.tag.code{background:#fff;border:1.5px solid var(--line);color:var(--ink);letter-spacing:.03em}
h3.grp{font:700 13px "Montserrat",sans-serif;text-transform:uppercase;letter-spacing:.12em;color:var(--muted);margin:26px 0 10px}
</style>
${pageHead("Events", "Each event has its own start screen, photos and shareable album.", `<a class="btn" href="/admin/events/new">+ New event</a>`)}
<div class="note"><b>Each event has its own booth link</b>, e.g. <b>${escapeHtml(base.replace(/^https?:\/\//, ""))}/${escapeHtml(loadEvents()[0]?.code || "MAS27")}</b>. Open it on the Roam and that booth stays on that event – so two Roams can run two events at the same time. Find the link (and a QR to scan) inside each event.<br>
The main address without a code still works: it switches to an event by itself from <b>3 hours before</b> it starts until <b>3 hours after</b> it ends. Right now it shows: <b>${onBooth ? escapeHtml(onBooth.name) : "the normal start screen (no event)"}</b>.</div>
<h3 class="grp">Coming up &amp; live</h3>${coming.map(card).join("") || `<p class="muted">No upcoming events. Press “+ New event”.</p>`}
${past.length ? `<h3 class="grp">Past</h3>${past.map(card).join("")}` : ""}`
  );
}

// Form fields shared by "new event" and "edit event"
function eventForm(e = {}) {
  const v = (k) => escapeHtml(e[k] || "");
  return `<label for="name">Event name <small>– e.g. “Majlis Aiman &amp; Sofea” or “Petronas Family Day”</small></label><input type="text" id="name" maxlength="80" value="${v("name")}">
<div class="three"><div><label for="date">Date</label><input type="date" id="date" value="${v("date")}"></div>
<div><label for="start">Starts</label><input type="time" id="start" value="${v("start")}"></div>
<div><label for="end">Ends</label><input type="time" id="end" value="${v("end")}"></div></div>
<label for="location">Location <small>– venue / hall</small></label><input type="text" id="location" maxlength="150" value="${v("location")}">
<label for="notes">Notes for staff <small>– only you see this (contact person, package, etc.)</small></label><textarea id="notes" maxlength="1000" style="min-height:80px">${v("notes")}</textarea>`;
}
const EVENT_FORM_CSS = `.three{display:grid;grid-template-columns:2fr 1fr 1fr;gap:0 14px}
@media (max-width:640px){.three{grid-template-columns:1fr 1fr}.three>div:first-child{grid-column:1/-1}}
input[type=date],input[type=time]{width:100%;padding:9px 12px;border:1.5px solid var(--line);border-radius:10px;font:15px "Montserrat",sans-serif;color:var(--ink);background:#fff}
.actions{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:18px}`;
const EVENT_FORM_JS = `const $ = (id) => document.getElementById(id);
const formData = () => ({ name: $('name').value, date: $('date').value, start: $('start').value, end: $('end').value, location: $('location').value, notes: $('notes').value });`;

function newEventPage() {
  return page(
    "New event",
    "events",
    `<style>${EVENT_FORM_CSS}</style>${pageHead("New event", "Fill in the basics. You can add the start screen and album after.", "", { href: "/admin/events", label: "All events" })}
<div class="panel" style="max-width:720px">${eventForm()}
<div class="actions"><button class="btn" id="save">Create event</button><span class="msg" id="msg"></span></div></div>
<script>${EVENT_FORM_JS}
$('save').onclick = async () => { $('save').disabled = true;
  try{ const d = await send('/admin/api/events', formData(), $('msg')); location.href = '/admin/events/' + d.id; }catch(e){ $('save').disabled = false; } };
</script>`
  );
}

// ---------- Event overlay (section 6 of the event page) ----------
const OVERLAY_CSS = `
.ovgrid{display:grid;grid-template-columns:minmax(0,1fr) 250px;gap:28px;align-items:start}
@media (max-width:760px){.ovgrid{grid-template-columns:1fr}.ovprev{max-width:250px;margin:0 auto}}
.ovdrop{display:block;border:2px dashed #cfcdcf;border-radius:14px;padding:22px;text-align:center;background:#fbfafb;cursor:pointer;transition:border-color .15s,background .15s}
.ovdrop:hover,.ovdrop.over{border-color:var(--ink);background:#f4f3f4}
.ovdrop b{display:block;font-size:15px;margin:8px 0 4px}.ovdrop small{color:var(--muted);font-size:12.5px}
.ovdrop.busy{opacity:.6;pointer-events:none}
.ovfile{display:flex;align-items:center;gap:12px;border:1px solid #eee;border-radius:12px;padding:10px 12px;margin-top:14px}
.ovfile img{width:40px;height:60px;object-fit:cover;border-radius:4px;background:repeating-conic-gradient(#eee 0 25%,#fff 0 50%) 0 0/10px 10px}
.ovfile div{flex:1;font-size:13px;color:var(--muted);min-width:0}.ovfile div b{display:block;font-size:14px;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ovchecks{font-size:13px;margin:14px 0 4px;display:grid;gap:6px}.ovchecks div{display:flex;gap:7px;align-items:center}
.ovchecks .ok{color:var(--ok)}.ovchecks .warn{color:#a07800}
.ovrow{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}
.ovtoggle{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:14px 0 0;margin-top:16px;border-top:1px solid #eee}
.ovtoggle b{display:block;font-size:14px}.ovtoggle small{color:var(--muted);font-size:12.5px}
.ovprint{aspect-ratio:2/3;border-radius:6px;overflow:hidden;box-shadow:0 10px 28px rgba(0,0,0,.16);position:relative;background:linear-gradient(160deg,#d9cfc4,#b9a48f)}
.ovprint img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.ovprint .ph{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:13px;letter-spacing:.1em}
.ovruler{display:flex;justify-content:space-between;font-size:11px;color:var(--muted);margin-top:8px;font-weight:600}
.ovcap{text-align:center;font-size:12px;color:var(--muted);margin-top:6px;font-weight:600}
.ovup{max-width:640px}
.bxed{margin-top:22px;padding-top:20px;border-top:1px solid #eee}
.bxh{font-size:17px;font-weight:700;margin:0 0 4px}
.bxlay{display:grid;grid-template-columns:300px 1fr;gap:26px;align-items:start}
@media (max-width:760px){.bxlay{grid-template-columns:1fr}}
.bxl{font-size:11px;font-weight:700;letter-spacing:.14em;color:var(--muted);margin:18px 0 8px}
.bxinfo{font-weight:700;font-size:14px}
.bxal{display:grid;grid-auto-flow:column;grid-template-rows:repeat(3,auto);grid-template-columns:1fr 1fr;gap:8px}
.bxal button{display:flex;align-items:center;gap:8px;border:1.5px solid var(--line);background:#fff;border-radius:10px;padding:9px 12px;font:600 13px "Montserrat",sans-serif;cursor:pointer;color:var(--ink)}
.bxal button:hover{border-color:var(--ink)}
.bxseg{display:flex;border:1.5px solid var(--line);border-radius:999px;padding:3px;gap:3px}
.bxseg button{flex:1;border:0;background:none;border-radius:999px;padding:8px 10px;font:600 13px "Montserrat",sans-serif;cursor:pointer;color:var(--muted)}
.bxseg button.on{background:var(--ink);color:#fff}
.bxnum{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.bxnum label{display:block;font-size:12.5px;font-weight:600;margin:0 0 4px}
.bxnum input{width:100%}
.bxstage{background:#f4f3f4;border-radius:14px;padding:24px;display:flex;flex-direction:column;align-items:center}
.bxstage .cv{width:330px;max-width:100%}
.bxstage .ovruler{width:330px;max-width:100%}
.cv{position:relative;aspect-ratio:2/3;background:#fff;border-radius:6px;overflow:hidden;box-shadow:0 10px 28px rgba(0,0,0,.16);user-select:none;touch-action:none}
.cv .photo{position:absolute;object-fit:cover;transform-origin:center}
.cv .photo.ph{display:flex;align-items:center;justify-content:center;background:#00d43a;color:#fff;font-weight:700;font-size:13px;letter-spacing:.14em}
.cv .frame{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.cv .box{position:absolute;z-index:5;border:2px solid #0080ff;cursor:move;transform-origin:center}
.cv .box i{position:absolute;width:14px;height:14px;border-radius:50%;background:#fff;border:2px solid #0080ff;margin:-7px}
.cv .box i[data-h=nw]{left:0;top:0;cursor:nwse-resize}.cv .box i[data-h=ne]{right:0;top:0;margin-right:-7px;cursor:nesw-resize}
.cv .box i[data-h=sw]{left:0;bottom:0;margin-bottom:-7px;cursor:nesw-resize}.cv .box i[data-h=se]{right:0;bottom:0;margin:0 -7px -7px 0;cursor:nwse-resize}
.cv .box i[data-h=n]{left:50%;top:0;cursor:ns-resize}.cv .box i[data-h=s]{left:50%;bottom:0;margin-bottom:-7px;cursor:ns-resize}
.cv .box i[data-h=w]{left:0;top:50%;cursor:ew-resize}.cv .box i[data-h=e]{right:0;top:50%;margin-right:-7px;cursor:ew-resize}
.cv .box i[data-h=rot]{left:50%;top:-34px;background:#0080ff;cursor:grab}
.cv .box i[data-h=rot]:after{content:"";position:absolute;left:5px;top:12px;width:2px;height:22px;background:#0080ff}`;

const hasOverlayFile = (e) => OVERLAY_NAME.test(e.overlay?.file || "") && fs.existsSync(path.join(OVERLAY_DIR, e.overlay.file));
// A recent photo made without an overlay, to preview frames on (dashboard only)
function overlayBlock(e, box, win) {
  const o = e.overlay && OVERLAY_NAME.test(e.overlay.file || "") && fs.existsSync(path.join(OVERLAY_DIR, e.overlay.file)) ? e.overlay : null;
  const tick = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`;
  const up = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5"/><path d="M5 20h14"/></svg>`;
  const when = o ? `${dayLabel(new Date(o.uploadedAt))}, ${timeLabel(new Date(o.uploadedAt))}` : "";
  const small = o && o.origW < 1200;
  const al = (k, label, d) => `<button type="button" data-align="${k}"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${d}</svg>${label}</button>`;
  const num = (k, label) => `<div><label for="bx-${k}">${label}</label><input id="bx-${k}" data-k="${k}" type="number" step="1"></div>`;
  const upload = `<div class="ovup">
<label class="ovdrop" id="ovdrop">${up}<b>${o ? "Drop a new overlay here or tap to replace" : "Drop the overlay here or tap to choose"}</b><small>PNG · 4 × 6 inch portrait · 1200 × 1800 px (or bigger, same shape)</small><input type="file" id="ovfile" accept="image/png" hidden></label>
${o ? `<div class="ovfile"><img src="/admin/overlay/${o.file}" alt=""><div><b>${escapeHtml(o.name || "overlay.png")}</b>Uploaded ${escapeHtml(when)}</div>${o.on === false ? `<span class="tag">Off</span>` : `<span class="tag on">${tick} Ready</span>`}</div>
<div class="ovchecks"><div class="ok">${tick} 4 × 6 inch portrait (${o.origW} × ${o.origH} px)</div><div class="ok">${tick} PNG with see-through middle</div>
${small ? `<div class="warn">⚠ Smaller than 1200 × 1800 px – may print a little soft</div>` : ""}<div class="ok">${tick} ${o.kb >= 1024 ? (o.kb / 1024).toFixed(1) + " MB" : o.kb + " KB"}</div></div>` : `<p class="muted" style="margin:14px 0 0">No overlay yet – photos from this event print without a frame.</p>`}
<div class="ovrow"><a class="btn ghost" href="/admin/overlay-template.png" download="cetak-cetak-4x6-template.png">${ICON.download} Blank 4×6 template</a>${o ? `<button class="btn danger" id="ovdel" type="button">Remove overlay</button>` : ""}<span class="msg" id="ovmsg"></span></div>
${o ? `<div class="ovtoggle"><div><b>Use the overlay on this event's photos</b><small>Turn off to keep the file but make photos without it.</small></div><label class="toggle"><input type="checkbox" id="ovon" ${o.on === false ? "" : "checked"}><span class="tr"></span></label></div>` : ""}
</div>`;
  if (!o) return upload;
  return `${upload}
<div class="bxed" id="bxed" data-box="${escapeHtml(JSON.stringify(box))}" data-win="${escapeHtml(JSON.stringify(win ? { x: win.x, y: win.y, w: win.w, h: win.h, r: 0, front: false } : { x: 0, y: 0, w: 1200, h: 1800, r: 0, front: false }))}">
<h3 class="bxh">Photo box</h3><p class="muted" style="margin:0 0 16px">Where the AI photo sits on the 4×6. Drag the blue box on the picture (corners to resize, round knob to rotate), or type exact numbers. Measured on the print: 1200 × 1800 px.</p>
<div class="bxlay"><div>
<div class="bxl" style="margin-top:0">PHOTO BOX</div><div class="bxinfo"></div>
<div class="bxl">ALIGN ON THE 4×6</div><div class="bxal">
${al("top", "Top", `<path d="M4 4h16"/><rect x="9" y="7" width="6" height="12" rx="1"/>`)}${al("middle", "Middle", `<path d="M4 12h16"/><rect x="9" y="6" width="6" height="12" rx="1"/>`)}${al("bottom", "Bottom", `<path d="M4 20h16"/><rect x="9" y="5" width="6" height="12" rx="1"/>`)}
${al("left", "Left", `<path d="M4 4v16"/><rect x="7" y="9" width="12" height="6" rx="1"/>`)}${al("center", "Center", `<path d="M12 4v16"/><rect x="6" y="9" width="12" height="6" rx="1"/>`)}${al("right", "Right", `<path d="M20 4v16"/><rect x="5" y="9" width="12" height="6" rx="1"/>`)}</div>
<div class="bxl">LAYER</div><div class="bxseg"><button type="button" data-layer="back">Photo behind frame</button><button type="button" data-layer="front">Photo in front</button></div>
<div class="bxl">SIZE &amp; POSITION (PX)</div><div class="bxnum">${num("x", "X")}${num("y", "Y")}${num("w", "Width")}${num("h", "Height")}${num("r", "Rotation (°)")}</div>
<div class="ovrow"><button class="btn" type="button" id="bxsave">Save layout</button><button class="btn ghost" type="button" id="bxreset">Reset to ${win ? "frame window" : "full 4×6"}</button><span class="msg" id="bxmsg"></span></div>
<p class="muted" style="font-size:12.5px;margin:12px 0 0">The AI makes its picture in the box's shape and keeps faces clear of the parts the frame covers.</p>
</div><div class="bxstage"><div class="cv"><div class="photo ph">AI PHOTO</div><img class="frame" src="/admin/overlay/${o.file}" alt=""${o.on === false ? ` style="opacity:.25"` : ""} id="ovimg">
<div class="box"><i data-h="nw"></i><i data-h="n"></i><i data-h="ne"></i><i data-h="e"></i><i data-h="se"></i><i data-h="s"></i><i data-h="sw"></i><i data-h="w"></i><i data-h="rot"></i></div></div>
<div class="ovruler"><span>4 in wide</span><span>6 in tall</span></div></div></div></div>`;
}

const OVERLAY_JS = (eventId) => `
const EVID = '${eventId}';
(() => {
  const drop = document.getElementById('ovdrop'), input = document.getElementById('ovfile'), msg = document.getElementById('ovmsg');
  if (!drop) return;
  const upload = (f) => {
    if (!f) return;
    if (f.type !== 'image/png') { tell('Please use a PNG', 'The overlay needs a see-through middle, so it must be a PNG file (not JPG).'); return; }
    if (f.size > 25 * 1024 * 1024) { tell('That file is too big', 'Please keep the overlay under 25 MB.'); return; }
    drop.classList.add('busy'); msg.className = 'msg'; msg.textContent = 'Uploading…';
    const x = new XMLHttpRequest();
    x.open('POST', '/admin/api/events/${eventId}/overlay');
    x.setRequestHeader('Content-Type', 'image/png'); x.setRequestHeader('X-File-Name', encodeURIComponent(f.name));
    x.onload = () => {
      let d = {}; try { d = JSON.parse(x.responseText); } catch (e) {}
      drop.classList.remove('busy');
      if (x.status !== 200) { msg.className = 'msg bad'; msg.textContent = ''; tell('Could not use that overlay', d.error || 'Something went wrong (' + x.status + ').'); return; }
      location.hash = 'overlay'; location.reload();
    };
    x.onerror = () => { drop.classList.remove('busy'); msg.className = 'msg bad'; msg.textContent = 'Upload failed – check the internet and try again.'; };
    x.send(f);
  };
  input.onchange = () => upload(input.files[0]);
  ['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, (ev) => { ev.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(t => drop.addEventListener(t, (ev) => { ev.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (ev) => upload(ev.dataTransfer.files[0]));
  const del = document.getElementById('ovdel');
  if (del) del.onclick = async () => {
    if (!(await ask({ title: 'Remove the overlay?', text: 'New photos from this event will have no frame. Photos already taken keep theirs.', ok: 'Remove overlay', danger: true }))) return;
    try { await send('/admin/api/events/${eventId}/overlay/delete', {}, msg); location.hash = 'overlay'; location.reload(); } catch (e) {}
  };
  const on = document.getElementById('ovon');
  if (on) on.onchange = async () => {
    try { await send('/admin/api/events/${eventId}/overlay/on', { on: on.checked }, msg);
      const img = document.getElementById('ovimg'); if (img) img.style.opacity = on.checked ? 1 : .25;
      const tag = document.querySelector('.ovfile .tag'); if (tag) { tag.className = 'tag' + (on.checked ? ' on' : ''); tag.textContent = on.checked ? '✓ Ready' : 'Off'; }
    } catch (e) { on.checked = !on.checked; }
  };
})();
// Photo box editor (drag / resize / rotate on a 1200x1800 canvas)
(() => {
  const root = document.getElementById('bxed');
  if (!root) return;
  const W = 1200, H = 1800, msg = document.getElementById('bxmsg');
  const st = JSON.parse(root.dataset.box);
  const cv = root.querySelector('.cv'), box = cv.querySelector('.box'), photo = cv.querySelector('.photo'), frame = cv.querySelector('.frame');
  const inp = (k) => root.querySelector('[data-k="' + k + '"]');
  const scale = () => cv.clientWidth / W;
  let dirty = false;
  const changed = () => { dirty = true; msg.className = 'msg'; msg.textContent = 'Not saved yet'; };
  function draw() {
    const s = scale();
    for (const el of [box, photo]) {
      el.style.left = st.x * s + 'px'; el.style.top = st.y * s + 'px';
      el.style.width = st.w * s + 'px'; el.style.height = st.h * s + 'px';
      el.style.transform = 'rotate(' + st.r + 'deg)';
    }
    photo.style.zIndex = st.front ? 3 : 1; frame.style.zIndex = 2;
    ['x', 'y', 'w', 'h', 'r'].forEach(k => { const i = inp(k); if (document.activeElement !== i) i.value = Math.round(st[k]); });
    root.querySelectorAll('[data-layer]').forEach(b => b.classList.toggle('on', (b.dataset.layer === 'front') === st.front));
    root.querySelector('.bxinfo').textContent = Math.round(st.w) + ' × ' + Math.round(st.h) + ' px · ' + (st.w / 300).toFixed(2) + ' × ' + (st.h / 300).toFixed(2) + ' in';
  }
  ['x', 'y', 'w', 'h', 'r'].forEach(k => inp(k).oninput = () => { st[k] = +inp(k).value || 0; changed(); draw(); });
  root.querySelectorAll('[data-align]').forEach(b => b.onclick = () => {
    const a = b.dataset.align;
    if (a === 'top') st.y = 0; if (a === 'bottom') st.y = H - st.h; if (a === 'middle') st.y = (H - st.h) / 2;
    if (a === 'left') st.x = 0; if (a === 'right') st.x = W - st.w; if (a === 'center') st.x = (W - st.w) / 2;
    changed(); draw();
  });
  root.querySelectorAll('[data-layer]').forEach(b => b.onclick = () => { st.front = b.dataset.layer === 'front'; changed(); draw(); });
  let drag = null;
  box.addEventListener('pointerdown', (e) => { e.preventDefault(); box.setPointerCapture(e.pointerId); drag = { kind: e.target.dataset.h || 'move', sx: e.clientX, sy: e.clientY, o: Object.assign({}, st) }; });
  box.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const s = scale(), dx = (e.clientX - drag.sx) / s, dy = (e.clientY - drag.sy) / s, o = drag.o, k = drag.kind;
    if (k === 'move') { st.x = o.x + dx; st.y = o.y + dy; }
    else if (k === 'rot') {
      const r = cv.getBoundingClientRect(), cx = r.left + (o.x + o.w / 2) * s, cy = r.top + (o.y + o.h / 2) * s;
      let a = Math.atan2(e.clientY - cy, e.clientX - cx) * 180 / Math.PI + 90; if (a > 180) a -= 360;
      st.r = Math.abs(a) < 3 ? 0 : Math.round(a);
    } else {
      if (k.indexOf('e') >= 0) st.w = Math.max(60, o.w + dx);
      if (k.indexOf('s') >= 0) st.h = Math.max(60, o.h + dy);
      if (k.indexOf('w') >= 0) { st.w = Math.max(60, o.w - dx); st.x = o.x + o.w - st.w; }
      if (k.indexOf('n') >= 0) { st.h = Math.max(60, o.h - dy); st.y = o.y + o.h - st.h; }
    }
    changed(); draw();
  });
  box.addEventListener('pointerup', () => drag = null);
  window.addEventListener('resize', draw);
  window.addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
  document.getElementById('bxsave').onclick = async () => {
    try { await send('/admin/api/events/' + EVID + '/overlay/box', { x: Math.round(st.x), y: Math.round(st.y), w: Math.round(st.w), h: Math.round(st.h), r: Math.round(st.r), front: st.front }, msg); dirty = false; } catch (e) {}
  };
  document.getElementById('bxreset').onclick = () => { Object.assign(st, JSON.parse(root.dataset.win)); changed(); draw(); };
  draw();
})();`;

async function eventPage(e, base) {
  const photos = photosOfEvent(e.id);
  const onBooth = boothEvent()?.id === e.id;
  const pinned = loadSettings().pinnedEventId === e.id;
  const albumUrl = `${base}/album/${e.albumToken}`;
  const qr = e.albumOn ? await QRCode.toDataURL(albumUrl, { margin: 1, width: 360 }) : "";
  const boothUrl = `${base}/${e.code}`;
  const boothQr = await QRCode.toDataURL(boothUrl, { margin: 1, width: 360 });
  const { start, end } = eventTimes(e);
  const autoFrom = new Date(start - BOOTH_EARLY_MS), autoTo = new Date(end + BOOTH_LATE_MS);
  const loose = listPhotos().filter((p) => !p.eventId && (p.day === e.date || (p.date >= autoFrom && p.date <= autoTo)));

  const boothNote = onBooth
    ? `The main address (no code) is on this event now${pinned ? " – you picked it" : " – it's event time"}.`
    : `The main address (no code) switches to this event by itself from ${escapeHtml(dayLabel(autoFrom))} ${escapeHtml(timeLabel(autoFrom))}.`;

  return page(
    e.name,
    "events",
    `<style>${EVENT_FORM_CSS}${COVER_CSS}${BOOTH_CSS}${OVERLAY_CSS}
.evhead{display:flex;flex-wrap:wrap;gap:10px 14px;align-items:center;margin:0 0 4px}
.cols{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:20px;align-items:start;margin-top:18px}
@media (max-width:860px){.cols{grid-template-columns:1fr}}
.panel h2{margin-bottom:8px}
.side .panel{margin-bottom:20px}
.linkbox{display:flex;gap:8px;margin:10px 0}
.linkbox input{flex:1;font-size:13px}
.qr{display:block;width:160px;margin:10px 0;border-radius:8px}
.switch{display:flex;gap:8px;align-items:center;font-weight:700;margin:8px 0}
.switch input{width:20px;height:20px}
.loose{background:#f4ecdf;border-radius:12px;padding:12px 16px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:12px 0 4px;font-size:14px}
</style>
<a class="back" href="/admin/events">‹ All events</a>
<div class="evhead"><h1>${escapeHtml(e.name)}</h1>${countdown(e)}${onBooth ? `<span class="tag on">On the main booth address now</span>` : ""}</div>
<div class="muted">${escapeHtml(eventWhen(e))}${e.location ? ` · ${escapeHtml(e.location)}` : ""}</div>
<div class="cols">
<div class="panel"><h2><span class="step">1</span>Event details</h2>${eventForm(e)}
<div class="actions"><button class="btn" id="save">Save details</button><span class="msg" id="msg"></span><span style="flex:1"></span><button class="btn danger" id="del">Delete event</button></div></div>
<div class="side">
<div class="panel"><h2><span class="step">2</span>Booth link</h2>
<p class="muted" style="margin:4px 0 0">Open this link on the Roam (scan the QR with it, or type it in Chrome). That booth then stays on this event, even if another event is on at the same time. Before the next job, open the next event's link.</p>
<div class="linkbox"><input type="text" id="boothUrl" readonly value="${escapeHtml(boothUrl)}"><button class="btn ghost" id="bcopy">Copy</button><a class="btn ghost" href="/${escapeHtml(e.code)}" target="_blank" rel="noopener">Open</a></div>
<img class="qr" src="${boothQr}" alt="QR code for the booth link">
<label for="code" style="margin-top:4px">Booth code <small>– 3 to 12 letters/numbers, e.g. MAS27</small></label>
<div class="linkbox" style="margin-top:0"><input type="text" id="code" maxlength="12" value="${escapeHtml(e.code)}" style="text-transform:uppercase"><button class="btn ghost" id="savecode">Change code</button></div>
<p class="muted" style="margin:0 0 10px">Changing it makes the old link stop working.</p>
<p style="margin:16px 0 8px;padding-top:12px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)">${boothNote}</p>
<div class="actions" style="margin-top:0">${pinned ? `<button class="btn ghost sm" id="unpin">Stop using it on the main address</button>` : onBooth ? "" : `<button class="btn ghost sm" id="pin">Use on the main address now</button>`}
<span class="msg" id="bmsg"></span></div></div>
<div class="panel"><h2><span class="step">3</span>Shareable album</h2>
<p class="muted" style="margin:4px 0">A web page with all this event's photos, for the client or guests. Anyone with the link can see and download them.</p>
<label class="switch"><input type="checkbox" id="albumOn" ${e.albumOn ? "checked" : ""}> Share album by link</label>
${e.albumOn ? `<div class="linkbox"><input type="text" id="albumUrl" readonly value="${escapeHtml(albumUrl)}"><button class="btn ghost" id="copy">Copy</button></div>
<a class="btn ghost" href="${escapeHtml(albumUrl)}" target="_blank" rel="noopener">Open album</a>
<img class="qr" src="${qr}" alt="QR code for the album"><p class="muted" style="margin:0">Scan to open. Right-click / press and hold to save the QR.</p>
<p style="margin:14px 0 0"><button class="btn danger" id="newlink">Make a new link</button></p><p class="muted" style="margin:6px 0 0">The old link stops working.</p>` : ""}
<span class="msg" id="amsg"></span></div>
</div></div>
<div class="panel" id="startscreen" style="margin-top:20px"><h2><span class="step">4</span>Start screen</h2>
<p class="muted" style="margin:0 0 14px">What guests see on the booth during this event. Changes show from the next guest.</p>
${coverEditor({ ...DEFAULT_COVER, ...(e.cover || {}) }, `/admin/api/events/${e.id}/cover`)}</div>
<div class="panel" id="boothsettings" style="margin-top:20px"><h2><span class="step">5</span>Booth settings</h2>
<p class="muted" style="margin:0 0 18px">Countdowns, photo review and mirroring for this event's booth.</p>
<div style="max-width:760px">${boothSettingsBlock({ ...(loadSettings().booth || {}), ...(e.booth || {}) }, `/admin/api/events/${e.id}/booth-settings`)}</div></div>
<div class="panel" id="overlay" style="margin-top:20px"><h2><span class="step">6</span>Photo overlay <span style="font-weight:600;font-size:14px;color:var(--muted)">· 4 × 6 inch</span></h2>
<p class="muted" style="margin:0 0 18px">A frame printed on every photo from this event – names, date, logo. Applies to new photos from now on.</p>
${overlayBlock(e, hasOverlayFile(e) ? await overlayBox(e.overlay) : null, hasOverlayFile(e) ? await overlayWindow(e.overlay.file) : null)}</div>
<div class="sechead"><h2 style="display:flex;align-items:center;gap:10px"><span class="step">7</span>Photos</h2><span class="muted">${photos.length} photo${photos.length === 1 ? "" : "s"} · tick the circle to choose several</span>
${photos.length ? `<div class="right"><a class="btn" href="/admin/events/${e.id}/zip">${ICON.download} Download all</a></div>` : ""}</div>
${archiveNote(listArchived().filter((p) => p.eventId === e.id), e.id)}
${loose.length ? `<div class="loose">${loose.length} photo${loose.length === 1 ? "" : "s"} from this day ${loose.length === 1 ? "isn't" : "aren't"} in any event yet.<button class="btn" id="claim">Add ${loose.length === 1 ? "it" : "them"} to this event</button><span class="msg" id="cmsg"></span></div>` : ""}
${photos.some(guestStatus) ? STATUS_FILTER : ""}
${photos.length ? `<div class="grid" style="margin-top:12px">${photos.map((p) => photoCard(p, "event", `/admin/thumb/${p.id}`)).join("")}</div>` : `<p class="muted">No photos yet. Photos taken on the booth during the event appear here.</p>`}
${viewerBlock(photos.map((p) => ({ src: `/photos/${p.id}.jpg`, id: p.id, caption: photoCaption(p) })), true)}
${photoBulkBar()}
<script>${EVENT_FORM_JS}${OVERLAY_JS(e.id)}
const api = '/admin/api/events/${e.id}';
$('save').onclick = async () => { $('save').disabled = true; try{ await send(api, formData(), $('msg')); setTimeout(() => location.reload(), 600); }catch(e){} finally{ $('save').disabled = false; } };
$('del').onclick = async () => { if (!(await ask({ title: 'Delete this event?', text: 'Its photos are kept (they move to “not in any event”), but the album link stops working.', ok: 'Delete event', danger: true }))) return;
  try{ await send(api + '/delete', {}, $('msg')); location.href = '/admin/events'; }catch(e){} };
for (const [id, on] of [['pin', true], ['unpin', false]]) if ($(id)) $(id).onclick = async () => { try{ await send(api + '/booth', { on }, $('bmsg')); location.reload(); }catch(e){} };
$('albumOn').onchange = async () => { try{ await send(api + '/album', { on: $('albumOn').checked }, $('amsg')); location.reload(); }catch(e){ $('albumOn').checked = !$('albumOn').checked; } };
if ($('copy')) $('copy').onclick = async () => { try{ await navigator.clipboard.writeText($('albumUrl').value); $('copy').textContent = 'Copied ✓'; }catch(e){ $('albumUrl').select(); } };
if ($('newlink')) $('newlink').onclick = async () => { if (!(await ask({ title: 'Make a new album link?', text: 'The old link and QR code will stop working for everyone who has them.', ok: 'Make new link', danger: true }))) return;
  try{ await send(api + '/album', { newLink: true }, $('amsg')); location.reload(); }catch(e){} };
$('bcopy').onclick = async () => { try{ await navigator.clipboard.writeText($('boothUrl').value); $('bcopy').textContent = 'Copied ✓'; }catch(e){ $('boothUrl').select(); } };
$('savecode').onclick = async () => {
  const code = $('code').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!(await ask({ title: 'Change booth code to ' + code + '?', text: 'The booth link becomes …/' + code + '. Any Roam still on the old link must open the new one.', ok: 'Change code' }))) return;
  try{ await send(api + '/code', { code }, $('bmsg')); location.reload(); }catch(e){} };
if ($('claim')) $('claim').onclick = async () => { try{ await send(api + '/claim', {}, $('cmsg')); location.reload(); }catch(e){} };
</script>`
  );
}

// ---------- Public album (/album/<secret>) ----------
function albumPage(e, photos) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>${escapeHtml(e.name)} · Cetak Cetak Photobooth</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500&display=swap" rel="stylesheet">
<style>
:root{--ink:#1d1b1c;--muted:#6d6a6c}
*{box-sizing:border-box}
body{margin:0;background:#E7E6E7;color:var(--ink);font-family:"Montserrat",system-ui,sans-serif;padding:0 16px 60px}
.wrap{max-width:1100px;margin:0 auto}
header{text-align:center;padding:44px 0 26px}
.logo{width:170px;height:auto;display:block;margin:0 auto 6px}
h1{font-family:"Montserrat",sans-serif;font-weight:600;font-size:clamp(34px,7vw,56px);line-height:1.05;margin:10px 0 8px}
.sub{font-family:"Montserrat",sans-serif;font-style:italic;font-size:18px;color:var(--muted)}
.btn{display:inline-block;margin-top:20px;padding:12px 26px;background:var(--ink);color:#fff;border-radius:999px;text-decoration:none;font-weight:700;font-size:14px}
.count{font-size:13px;color:var(--muted);margin-top:10px}
footer{text-align:center;color:var(--muted);font-size:13px;margin-top:40px}
${GRID_CSS}
.grid{grid-template-columns:repeat(auto-fill,minmax(160px,1fr))}
</style></head><body><div class="wrap">
<header><img class="logo" src="/logo-day.png" alt="Cetak Cetak Photobooth"><h1>${escapeHtml(e.name)}</h1>
<div class="sub">${escapeHtml(dayLabel(new Date(eventTimes(e).start)))}${e.location ? ` · ${escapeHtml(e.location)}` : ""}</div>
${photos.length ? `<a class="btn" href="/album/${e.albumToken}/zip">Download all photos</a><div class="count">${photos.length} photo${photos.length === 1 ? "" : "s"} · tap a photo to view it large</div>` : `<p class="count">Photos will appear here during the event.</p>`}
</header>
<div class="grid">${photos.map((p) => photoCard(p, "album", `/album/${e.albumToken}/thumb/${p.id}`)).join("")}</div>
<footer>Cetak Cetak Photobooth · <a href="https://cetakcetakphotobooth.com" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline;text-underline-offset:2px">cetakcetakphotobooth.com</a></footer></div>
${viewerBlock(photos.map((p) => ({ src: p.full, id: p.id, caption: "" })))}
</body></html>`;
}

// ---------- Login page (Draft B "Split screen") ----------
function loginPage(next) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>Sign in · Cetak Cetak Photobooth Dashboard</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>*{box-sizing:border-box}html,body{height:100%}
body{margin:0;font-family:"Montserrat",system-ui,sans-serif;color:#1d1b1c;display:grid;grid-template-columns:1.1fr 1fr;min-height:100vh;background:#fff}
.side{background:#1d1b1c;color:#fff;padding:56px;display:flex;flex-direction:column;justify-content:space-between;position:relative;overflow:hidden}
.side .logo{width:170px;height:auto;position:relative}
.side h2{font-size:38px;line-height:1.1;margin:0 0 14px;font-weight:600}.side p{color:#bdb9bb;margin:0;font-size:15px}
.ring{position:absolute;right:-120px;top:-120px;width:380px;height:380px;border-radius:50%;border:40px solid rgba(255,255,255,.04)}
.dots{display:flex;gap:7px;margin-top:22px}.dots i{width:7px;height:7px;border-radius:50%}
.dots i:nth-child(1){background:#ff0012}.dots i:nth-child(2){background:#ffc900}.dots i:nth-child(3){background:#3eb607}.dots i:nth-child(4){background:#0080ff}.dots i:nth-child(5){background:#b600ff}
.main{display:flex;align-items:center;justify-content:center;padding:40px 24px}
.box{width:100%;max-width:360px}h1{font-size:26px;margin:0 0 6px}.small{font-size:12.5px;color:#6d6a6c;margin:0 0 28px}
label{display:block;font-size:12.5px;font-weight:600;margin:0 0 6px}.f{margin-bottom:16px;position:relative}
input{width:100%;font:500 16px "Montserrat",sans-serif;padding:13px 14px;border:1.5px solid #d6d3d5;border-radius:10px;background:#fff;color:#1d1b1c;outline:none}
input:focus{border-color:#1d1b1c}#pw{padding-right:64px}
.eye{position:absolute;right:8px;bottom:8px;border:0;background:none;cursor:pointer;color:#6d6a6c;font:600 12px "Montserrat",sans-serif;padding:8px}
.go{width:100%;border:0;background:#1d1b1c;color:#fff;font:700 15px "Montserrat",sans-serif;padding:15px;border-radius:999px;cursor:pointer;margin-top:6px}
.go:disabled{opacity:.6;cursor:wait}
.err{background:#fff1f0;color:#b42318;border-radius:10px;padding:10px 12px;font-size:13px;margin-bottom:14px}.err[hidden]{display:none}
@media(max-width:800px){body{grid-template-columns:1fr;grid-template-rows:auto 1fr}.side{padding:28px 28px 30px;min-height:0;gap:26px}.side .logo{width:130px}.side h2{font-size:26px}}
</style></head><body>
<div class="side"><div class="ring"></div><img class="logo" src="/logo-night.png" alt="Cetak Cetak Photobooth">
<div><h2>AI Portrait<br>Studio</h2><p>Ingat photobooth, ingat Cetak Cetak</p><div class="dots"><i></i><i></i><i></i><i></i><i></i></div></div></div>
<div class="main"><form class="box" id="f" novalidate><h1>Welcome back</h1><p class="small">Staff sign in for the Cetak Cetak Photobooth dashboard.</p>
<div class="err" id="err" role="alert" hidden></div>
<div class="f"><label for="user">Username</label><input id="user" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" autofocus required></div>
<div class="f"><label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" required><button class="eye" type="button" id="eye" aria-label="Show password">Show</button></div>
<button class="go" id="go" type="submit">Sign in</button></form></div>
<script>
(function(){
var next = ${jsonForScript(next)};
var f = document.getElementById('f'), err = document.getElementById('err'), go = document.getElementById('go'), pw = document.getElementById('pw'), eye = document.getElementById('eye');
eye.onclick = function(){ var show = pw.type === 'password'; pw.type = show ? 'text' : 'password'; eye.textContent = show ? 'Hide' : 'Show'; eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password'); };
f.onsubmit = async function(ev){
  ev.preventDefault();
  var user = document.getElementById('user').value.trim();
  if (!user || !pw.value){ err.textContent = 'Please type your username and password.'; err.hidden = false; return; }
  go.disabled = true; go.textContent = 'Signing in…'; err.hidden = true;
  try{
    var r = await fetch('/admin/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ user: user, password: pw.value, next: next }) });
    var d = await r.json().catch(function(){ return {}; });
    if (r.ok && d.ok){ location.replace(d.next || '/admin/events'); return; }
    err.textContent = d.error || 'Could not sign in. Please try again.'; err.hidden = false; pw.value = ''; pw.focus();
  }catch(e){ err.textContent = 'No connection. Check the internet and try again.'; err.hidden = false; }
  go.disabled = false; go.textContent = 'Sign in';
};
})();
</script></body></html>`;
}

// ---------- Checks for the save buttons ----------
const text = (v, max) => String(v ?? "").replace(/\r/g, "").trim().slice(0, max);

function validateLook(body) {
  const look = {
    name: text(body.name, 60),
    subtitle: text(body.subtitle, 120),
    prompt: text(body.prompt, 4000),
    maxPeople: Math.max(1, Math.min(4, parseInt(body.maxPeople, 10) || 4)),
    enabled: body.enabled !== false,
  };
  if (!look.name) return { error: "Please give the look a name." };
  if (look.prompt.length < 20) return { error: "The prompt is too short – describe the outfit, place and lighting." };
  return { look };
}

function validateEvent(body) {
  const ev = {
    name: text(body.name, 80),
    date: String(body.date || ""),
    start: String(body.start || ""),
    end: String(body.end || ""),
    location: text(body.location, 150),
    notes: text(body.notes, 1000),
  };
  if (!ev.name) return { error: "Please give the event a name." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ev.date) || isNaN(Date.parse(ev.date))) return { error: "Please pick the event date." };
  if (!/^\d{2}:\d{2}$/.test(ev.start) || !/^\d{2}:\d{2}$/.test(ev.end)) return { error: "Please fill in the start and end time." };
  if (ev.start === ev.end) return { error: "Start and end time can't be the same." };
  return { ev };
}

// Turn what the cover form sent into a saved cover (new photo is checked + resized by sharp).
async function buildCover(b, old) {
  const cover = {
    ...old,
    topLine: text(b.topLine, 60),
    title: text(b.title, 80), // empty = no big title
    tagline: text(b.tagline, 100),
    buttonText: text(b.buttonText, 30) || DEFAULT_COVER.buttonText,
    textStyle: b.textStyle === "light" ? "light" : "dark",
    logo: ["client", "none"].includes(b.logo) ? b.logo : "ours",
  };
  if (typeof b.logoImage === "string" && b.logoImage.startsWith("data:image/")) {
    const input = Buffer.from(b.logoImage.split(",")[1] || "", "base64");
    const name = `logo-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`;
    await sharp(input).resize({ width: 1200, height: 600, fit: "inside", withoutEnlargement: true }).png().toFile(path.join(ASSET_DIR, name));
    cover.logoFile = name;
  }
  if (cover.logo === "client" && !cover.logoFile) cover.logo = "ours";
  if ("btn" in b) {
    const x = Number(b.btn?.x), y = Number(b.btn?.y);
    cover.btn = b.btn && Number.isFinite(x) && Number.isFinite(y) ? { x: Math.min(95, Math.max(5, x)), y: Math.min(98, Math.max(2, y)) } : null;
  }
  if (typeof b.image === "string" && b.image.startsWith("data:image/")) {
    const input = Buffer.from(b.image.split(",")[1] || "", "base64");
    const name = `cover-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.jpg`;
    // Re-save through sharp: checks it is a real image, fixes rotation, keeps it a sensible size.
    await sharp(input).rotate().resize({ width: 1440, height: 2560, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toFile(path.join(ASSET_DIR, name));
    cover.image = name;
  } else if (b.removeImage) {
    cover.image = null;
  }
  // Background video: already uploaded by /admin/api/upload-video, here we only point to it.
  if (typeof b.video === "string" && VIDEO_NAME.test(b.video) && fs.existsSync(path.join(ASSET_DIR, b.video))) cover.video = b.video;
  else if (b.removeVideo) cover.video = null;
  return cover;
}
const VIDEO_NAME = /^video-\d+-[a-f0-9]{6}\.(mp4|webm)$/;
const VIDEO_MAX_MB = 60;

// Delete cover photos nothing uses any more (default cover + every event's cover are kept).
// Videos uploaded but never saved are removed after a day.
function tidyCovers() {
  const covers = [loadSettings().cover, ...loadEvents().map((e) => e.cover || {})];
  const keep = new Set(covers.flatMap((c) => [c.image, c.video, c.logoFile]).filter(Boolean));
  for (const f of fs.readdirSync(ASSET_DIR)) {
    if (keep.has(f)) continue;
    const full = path.join(ASSET_DIR, f);
    if (f.startsWith("cover-") || f.startsWith("logo-")) fs.rmSync(full, { force: true });
    else if (f.startsWith("video-") && Date.now() - fs.statSync(full).mtimeMs > 24 * 3600e3) fs.rmSync(full, { force: true });
  }
}

// Only accept saves sent by our own dashboard page (blocks other websites from posting with your login).
function sameSiteJson(req, res, next) {
  if (!req.is("application/json")) return res.status(415).json({ error: "Please use the dashboard to save." });
  const origin = req.get("origin");
  if (origin && origin !== `${req.protocol}://${req.get("host")}`) return res.status(403).json({ error: "Not allowed." });
  next();
}

// ---------- Mount everything ----------
export function mountAdmin(app, { adminPassword, adminUser, baseRules, publicUrl }) {
  // Wrong logins: 10 per device per 15 min, and 50 in total per 15 min (so nobody can keep guessing by switching devices).
  const LOGIN_LOCK_MS = 15 * 60 * 1000;
  const loginFails = new Map(); // ip -> { count, since }
  let allLoginFails = { count: 0, since: Date.now() };
  const loginBlocked = (ip) => {
    const now = Date.now();
    if (now - allLoginFails.since > LOGIN_LOCK_MS) allLoginFails = { count: 0, since: now };
    const f = loginFails.get(ip);
    if (f && now - f.since > LOGIN_LOCK_MS) loginFails.delete(ip);
    return (loginFails.get(ip)?.count || 0) >= 10 || allLoginFails.count >= 50;
  };
  const recordLoginFail = (ip) => {
    const f = loginFails.get(ip) || { count: 0, since: Date.now() };
    f.count++;
    loginFails.set(ip, f);
    allLoginFails.count++;
    if (loginFails.size > 5000) loginFails.clear();
  };
  // ----- Sign in (our own login page; a signed cookie keeps staff signed in for 30 days) -----
  // The cookie is signed with the username + password, so changing either in Railway signs everyone out.
  const SESSION_COOKIE = "ccpb_admin";
  const SESSION_MS = 30 * 24 * 3600e3;
  const sessionKey = () => crypto.createHash("sha256").update(`${String(adminUser || "").normalize("NFKC").trim().toLowerCase()}\n${String(adminPassword).normalize("NFKC").trim()}`).digest();
  const sign = (exp) => crypto.createHmac("sha256", sessionKey()).update(`ccpb-admin-v1.${exp}`).digest("hex");
  const hash = (v) => crypto.createHash("sha256").update(String(v)).digest();
  const cookieOf = (req, name) => {
    for (const part of String(req.get("cookie") || "").split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === name) { try { return decodeURIComponent(v.join("=")); } catch { return ""; } }
    }
    return "";
  };
  const signedIn = (req) => {
    const [exp, sig] = cookieOf(req, SESSION_COOKIE).split(".");
    if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
    return crypto.timingSafeEqual(hash(sig), hash(sign(exp)));
  };
  const safeNext = (v) => {
    const n = String(v || "");
    return n.startsWith("/admin") && !n.startsWith("/admin/login") && !/[\\\s]/.test(n) && !n.includes("//") ? n : "/admin/events";
  };
  const sameOrigin = (req) => {
    const origin = req.get("origin");
    return !origin || origin === `${req.protocol}://${req.get("host")}`;
  };

  app.get("/admin/login", (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!adminPassword) return res.status(503).send("Dashboard is switched off. Add ADMIN_PASSWORD in Railway → Variables, then Deploy.");
    if (signedIn(req)) return res.redirect(safeNext(req.query.next));
    res.send(loginPage(safeNext(req.query.next)));
  });
  app.post("/admin/login", (req, res) => {
    if (!adminPassword) return res.status(503).json({ error: "The dashboard is switched off." });
    if (!req.is("application/json") || !sameOrigin(req)) return res.status(403).json({ error: "Please sign in from the login page." });
    if (loginBlocked(req.ip)) return res.status(429).json({ error: "Too many wrong tries. Please wait 15 minutes and try again." });
    // Forgiving about spaces around the values, capitals in the username, and look-alike characters
    // (copying from Railway can add a space at the end; typing on a phone can change quotes).
    const clean = (v) => String(v ?? "").normalize("NFKC").trim();
    const user = clean(req.body?.user).toLowerCase();
    const pass = clean(req.body?.password);
    const userOk = !adminUser || crypto.timingSafeEqual(hash(user), hash(clean(adminUser).toLowerCase()));
    const passOk = crypto.timingSafeEqual(hash(pass), hash(clean(adminPassword)));
    if (!(userOk && passOk)) {
      recordLoginFail(req.ip);
      // Says which part was wrong in the Railway logs only (never on the page), to help staff sort it out.
      console.warn(`[admin] wrong login from ${req.ip}: ${!userOk && !passOk ? "username and password" : !userOk ? "username" : "password"} wrong`);
      const left = Math.max(0, 10 - (loginFails.get(req.ip)?.count || 0));
      return res.status(401).json({ error: left ? `Wrong username or password. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong tries. Please wait 15 minutes and try again." });
    }
    loginFails.delete(req.ip);
    const exp = String(Date.now() + SESSION_MS);
    res.cookie(SESSION_COOKIE, `${exp}.${sign(exp)}`, { httpOnly: true, sameSite: "lax", secure: req.secure, maxAge: SESSION_MS, path: "/admin" });
    console.log(`[admin] signed in from ${req.ip}`);
    res.json({ ok: true, next: safeNext(req.body?.next) });
  });
  app.post("/admin/logout", (req, res) => {
    if (!sameOrigin(req)) return res.status(403).send("Not allowed.");
    res.clearCookie(SESSION_COOKIE, { path: "/admin" });
    res.redirect(303, "/admin/login");
  });

  app.use("/admin", (req, res, next) => {
    if (!adminPassword) {
      return res.status(503).send("Dashboard is switched off. Add ADMIN_PASSWORD in Railway → Variables, then Deploy.");
    }
    if (signedIn(req)) return next();
    res.set("Cache-Control", "no-store");
    // Pages go to the login page (and come back after); dashboard saves get a short message.
    if (req.method === "GET" && !req.path.startsWith("/api/")) return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
    res.status(401).json({ error: "You've been signed out. Please reload the page and sign in again." });
  });
  for (const p of listPhotos()) if (p.deleteRequestedAt) archivePhoto(p.id, "guest");
  // Older guest deletions (before the 24h undo) get 24h from now, then everything past its time is deleted forever.
  for (const p of listArchived()) {
    if (p.reason !== "guest" || p.foreverAt) continue;
    const meta = archivedMeta(p.id);
    fs.writeFileSync(path.join(DELETED_DIR, `${p.id}.json`), JSON.stringify({ ...meta, id: p.id, archivedReason: "guest", foreverAt: new Date(Date.now() + UNDO_MS).toISOString() }));
  }
  const sweep = () => {
    try {
      for (const p of listArchived()) if (p.reason === "guest" && p.foreverAt && new Date(p.foreverAt) <= Date.now()) deleteForever(p.id);
    } catch (e) {
      console.error("[archive] sweep failed", e);
    }
  };
  sweep();
  setInterval(sweep, 5 * 60 * 1000).unref();

  app.use("/admin", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  // Dashboard opens on Events. (Old bookmarks to /admin?page=2 go to All photos.)
  app.get("/admin", (req, res) => res.redirect(req.query.page ? `/admin/photos?page=${parseInt(req.query.page, 10) || 1}` : "/admin/events"));
  app.get("/admin/photos", (req, res) => res.send(photosPage(req)));
  app.get("/admin/cover", (req, res) =>
    res.send(
      coverPage(loadSettings().cover, {
        heading: "Start screen",
        intro: "What the booth shows when <b>no event is on</b>. Each event can have its own start screen (Events → open the event → Start screen). Changes show from the next guest.",
        saveUrl: "/admin/api/cover",
        booth: { values: loadSettings().booth || {}, saveUrl: "/admin/api/booth-settings" },
      })
    )
  );

  // ----- Events -----
  const base = (req) => publicUrl || `${req.protocol}://${req.get("host")}`;
  const findEvent = (id) => loadEvents().find((e) => e.id === id);
  app.get("/admin/events", (req, res) => res.send(eventsPage(base(req))));
  app.get("/admin/events/new", (req, res) => res.send(newEventPage()));
  app.get("/admin/events/:id", async (req, res, next) => {
    const e = findEvent(req.params.id);
    if (!e) return res.status(404).send(page("Not found", "events", `<h1>Event not found</h1><a href="/admin/events">‹ All events</a>`));
    try {
      res.send(await eventPage(e, base(req)));
    } catch (err) {
      next(err);
    }
  });
  app.get("/admin/events/:id/cover", (req, res) => {
    const e = findEvent(req.params.id);
    if (!e) return res.status(404).send("Event not found.");
    res.send(
      coverPage({ ...DEFAULT_COVER, ...e.cover }, {
        heading: `Start screen · ${e.name}`,
        intro: "What guests see on the booth during this event. Changes show from the next guest.",
        saveUrl: `/admin/api/events/${e.id}/cover`,
        active: "events",
        back: { href: `/admin/events/${e.id}`, label: `Back to ${e.name}` },
      })
    );
  });
  app.get("/admin/events/:id/zip", (req, res) => {
    const e = findEvent(req.params.id);
    const photos = e ? photosOfEvent(e.id) : [];
    if (!photos.length) return res.status(404).send("No photos for this event.");
    sendZip(res, photos, `${zipName(e.name)}-${e.date}.zip`);
  });

  // Change one event, safely (load → change → save)
  function updateEvent(id, res, change) {
    const events = loadEvents();
    const e = events.find((x) => x.id === id);
    if (!e) {
      res.status(404).json({ error: "That event no longer exists. Reload the page." });
      return null;
    }
    change(e, events);
    saveEvents(events);
    return e;
  }

  app.post("/admin/api/events", sameSiteJson, (req, res) => {
    const { ev, error } = validateEvent(req.body || {});
    if (error) return res.status(400).json({ error });
    const nice = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }).format(new Date(ev.date)).replace(/\//g, ".");
    const e = {
      id: newEventId(),
      ...ev,
      albumOn: false,
      albumToken: newAlbumToken(),
      code: newEventCode(ev.name, loadEvents()),
      cover: { ...loadSettings().cover, topLine: "Cetak Cetak Photobooth", title: ev.name, tagline: nice },
      createdAt: new Date().toISOString(),
    };
    saveEvents([...loadEvents(), e]);
    console.log(`[admin] event created: ${e.id} ${e.date}`);
    res.json({ ok: true, id: e.id });
  });

  app.post("/admin/api/events/:id", sameSiteJson, (req, res) => {
    const { ev, error } = validateEvent(req.body || {});
    if (error) return res.status(400).json({ error });
    if (updateEvent(req.params.id, res, (e) => Object.assign(e, ev))) res.json({ ok: true, message: "Saved ✓" });
  });

  app.post("/admin/api/events/:id/code", sameSiteJson, (req, res) => {
    const code = cleanCode(req.body?.code);
    if (!CODE_RE.test(code)) return res.status(400).json({ error: "Use 3 to 12 letters or numbers (no spaces)." });
    if (RESERVED_CODES.has(code)) return res.status(400).json({ error: "That word is used by the website. Pick another code." });
    if (loadEvents().some((e) => e.code === code && e.id !== req.params.id)) return res.status(409).json({ error: "Another event already uses that code." });
    if (updateEvent(req.params.id, res, (e) => (e.code = code))) res.json({ ok: true, message: "Saved ✓" });
  });

  app.post("/admin/api/events/:id/delete", sameSiteJson, (req, res) => {
    const events = loadEvents();
    if (!events.some((e) => e.id === req.params.id)) return res.status(404).json({ error: "That event no longer exists." });
    const gone = events.find((e) => e.id === req.params.id);
    saveEvents(events.filter((e) => e.id !== req.params.id));
    if (OVERLAY_NAME.test(gone.overlay?.file || "")) fs.rmSync(path.join(OVERLAY_DIR, gone.overlay.file), { force: true });
    const settings = loadSettings();
    if (settings.pinnedEventId === req.params.id) saveSettings({ ...settings, pinnedEventId: null });
    tidyCovers();
    console.log(`[admin] event deleted: ${req.params.id}`);
    res.json({ ok: true });
  });

  // "Use on booth now" / "Stop using it now"
  app.post("/admin/api/events/:id/booth", sameSiteJson, (req, res) => {
    if (!findEvent(req.params.id)) return res.status(404).json({ error: "That event no longer exists." });
    const settings = loadSettings();
    const on = req.body?.on === true;
    saveSettings({ ...settings, pinnedEventId: on ? req.params.id : settings.pinnedEventId === req.params.id ? null : settings.pinnedEventId });
    console.log(`[admin] booth event ${on ? "set to" : "released from"} ${req.params.id}`);
    res.json({ ok: true, message: on ? "The booth uses this event from the next guest." : "Done." });
  });

  app.post("/admin/api/events/:id/album", sameSiteJson, (req, res) => {
    const b = req.body || {};
    const e = updateEvent(req.params.id, res, (e) => {
      if (typeof b.on === "boolean") e.albumOn = b.on;
      if (b.newLink) e.albumToken = newAlbumToken();
    });
    if (e) res.json({ ok: true, message: e.albumOn ? "Album is shared." : "Album link switched off." });
  });

  app.post("/admin/api/events/:id/cover", sameSiteJson, async (req, res) => {
    const e = findEvent(req.params.id);
    if (!e) return res.status(404).json({ error: "That event no longer exists." });
    try {
      const cover = await buildCover(req.body || {}, { ...DEFAULT_COVER, ...e.cover });
      if (!updateEvent(e.id, res, (x) => (x.cover = cover))) return;
      tidyCovers();
      res.json({ ok: true, message: "Saved ✓ – the booth shows it during this event." });
    } catch (err) {
      console.error("[admin] event cover save failed:", err.message);
      res.status(400).json({ error: "Could not save that photo. Try a different JPG or PNG." });
    }
  });

  // Upload a start-screen video (MP4 / WebM). Streamed straight to disk, so big files don't fill the memory.
  // Returns the file name; the cover is only changed when staff press "Save start screen".
  app.post("/admin/api/upload-video", (req, res) => {
    const origin = req.get("origin");
    if (origin && origin !== `${req.protocol}://${req.get("host")}`) return res.status(403).json({ error: "Not allowed." });
    const ext = req.is("video/mp4") ? "mp4" : req.is("video/webm") ? "webm" : null;
    if (!ext) return res.status(415).json({ error: "Please use an MP4 video (or WebM)." });
    if (Number(req.get("content-length") || 0) > VIDEO_MAX_MB * 1024 * 1024) return res.status(413).json({ error: `That video is too big. Please keep it under ${VIDEO_MAX_MB} MB.` });
    const name = `video-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.${ext}`;
    const full = path.join(ASSET_DIR, name);
    const out = fs.createWriteStream(full);
    let size = 0, failed = false;
    const fail = (status, error) => {
      if (failed) return;
      failed = true;
      out.destroy();
      fs.rmSync(full, { force: true });
      if (!res.headersSent) res.status(status).json({ error });
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > VIDEO_MAX_MB * 1024 * 1024) { fail(413, `That video is too big. Please keep it under ${VIDEO_MAX_MB} MB.`); req.destroy(); }
    });
    req.on("aborted", () => fail(400, "Upload stopped."));
    req.pipe(out);
    out.on("error", () => fail(500, "Could not save the video."));
    out.on("finish", () => {
      if (failed) return;
      // Check it really is a video file: MP4 has "ftyp" at byte 4, WebM starts with 1A 45 DF A3.
      const head = Buffer.alloc(12);
      const fd = fs.openSync(full, "r");
      fs.readSync(fd, head, 0, 12, 0);
      fs.closeSync(fd);
      const ok = ext === "mp4" ? head.toString("latin1", 4, 8) === "ftyp" : head.readUInt32BE(0) === 0x1a45dfa3;
      if (!ok) return fail(415, "That file doesn't look like a video. Export it as MP4 and try again.");
      console.log(`[admin] start-screen video uploaded: ${name} (${Math.round(size / 1e5) / 10} MB)`);
      res.json({ ok: true, file: name, url: `/cover/${name}` });
    });
  });

  // ---------- Event overlay (4x6 PNG frame) ----------
  app.get("/admin/overlay/:file", (req, res, next) => {
    if (!OVERLAY_NAME.test(req.params.file)) return next();
    res.sendFile(path.join(OVERLAY_DIR, req.params.file), { maxAge: "30d", immutable: true }, (err) => err && next());
  });
  // Blank 4x6 template: see-through, with a dashed "safe area" guide to hide before exporting.
  let templatePng = null;
  app.get("/admin/overlay-template.png", async (req, res) => {
    if (!templatePng) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1800">
<rect x="60" y="60" width="1080" height="1680" fill="none" stroke="#ff00aa" stroke-width="4" stroke-dasharray="24 16"/>
<text x="600" y="880" text-anchor="middle" font-family="Helvetica,Arial,sans-serif" font-size="44" font-weight="700" fill="#ff00aa">4 × 6 inch · 1200 × 1800 px</text>
<text x="600" y="940" text-anchor="middle" font-family="Helvetica,Arial,sans-serif" font-size="30" fill="#ff00aa">Keep the middle see-through. Keep text inside the dashed line.</text>
<text x="600" y="985" text-anchor="middle" font-family="Helvetica,Arial,sans-serif" font-size="30" fill="#ff00aa">Hide this guide, then export as PNG with a transparent background.</text></svg>`;
      templatePng = await sharp(Buffer.from(svg)).png().toBuffer();
    }
    res.type("png").send(templatePng);
  });
  app.post("/admin/api/events/:id/overlay", (req, res) => {
    const origin = req.get("origin");
    if (origin && origin !== `${req.protocol}://${req.get("host")}`) return res.status(403).json({ error: "Not allowed." });
    if (!req.is("image/png")) return res.status(415).json({ error: "Please use a PNG file (the overlay needs a see-through middle)." });
    if (!loadEvents().some((e) => e.id === req.params.id)) return res.status(404).json({ error: "That event no longer exists." });
    const MAX = 25 * 1024 * 1024;
    const chunks = [];
    let size = 0, done = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX && !done) { done = true; res.status(413).json({ error: "That file is too big. Please keep the overlay under 25 MB." }); req.destroy(); }
      else chunks.push(c);
    });
    req.on("end", async () => {
      if (done) return;
      done = true;
      const buf = Buffer.concat(chunks);
      let meta;
      try { meta = await sharp(buf).metadata(); } catch { return res.status(400).json({ error: "Could not read that file. Export it again as PNG." }); }
      const { width: w, height: h } = meta;
      if (meta.format !== "png") return res.status(415).json({ error: "Please use a PNG file." });
      if (w > h) return res.status(400).json({ error: `This overlay is landscape (${w} × ${h} px). Booth photos are portrait: 4 inch wide × 6 inch tall, 1200 × 1800 px.` });
      if (Math.abs(w / h - 2 / 3) > 0.015) return res.status(400).json({ error: `This isn't the 4 × 6 shape (it's ${w} × ${h} px), so it would be stretched. Make it 1200 × 1800 px.` });
      if (w < 600) return res.status(400).json({ error: `This is too small (${w} × ${h} px) and would print blurry. Make it 1200 × 1800 px.` });
      if (!meta.hasAlpha) return res.status(400).json({ error: "This PNG has no see-through part, so it would cover the whole photo. Export it with a transparent background." });
      // The middle must be (mostly) see-through, or it would hide the guests.
      const mid = await sharp(buf).ensureAlpha().extract({ left: Math.round(w * 0.3), top: Math.round(h * 0.3), width: Math.round(w * 0.4), height: Math.round(h * 0.3) }).extractChannel(3).stats();
      if (mid.channels[0].mean > 200) return res.status(400).json({ error: "The middle of this overlay isn't see-through, so it would cover the guests. Keep the middle empty and export with a transparent background." });
      const file = `overlay-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`;
      await sharp(buf).resize(1200, 1800, { fit: "fill" }).png().toFile(path.join(OVERLAY_DIR, file));
      let name = "overlay.png";
      try { name = decodeURIComponent(req.get("x-file-name") || name).replace(/[^\w .()&+-]/g, "").slice(0, 80) || name; } catch {}
      let old = null;
      const ok = updateEvent(req.params.id, res, (e) => {
        old = e.overlay?.file;
        e.overlay = { file, name, uploadedAt: new Date().toISOString(), on: true, origW: w, origH: h, kb: Math.round(buf.length / 1024) };
      });
      if (!ok) return fs.rmSync(path.join(OVERLAY_DIR, file), { force: true });
      if (OVERLAY_NAME.test(old || "")) fs.rmSync(path.join(OVERLAY_DIR, old), { force: true });
      console.log(`[admin] overlay uploaded for event ${req.params.id}: ${w}x${h}`);
      res.json({ ok: true, file });
    });
  });
  app.post("/admin/api/events/:id/overlay/on", sameSiteJson, (req, res) => {
    if (updateEvent(req.params.id, res, (e) => { if (e.overlay) e.overlay.on = req.body?.on !== false; })) res.json({ ok: true, message: req.body?.on === false ? "Overlay off ✓" : "Overlay on ✓" });
  });
  app.post("/admin/api/events/:id/overlay/box", sameSiteJson, (req, res) => {
    const box = cleanBox(req.body);
    if (!box) return res.status(400).json({ error: "Please fill in X, Y, width, height and rotation with numbers." });
    if (box.x + box.w < 60 || box.y + box.h < 60 || box.x > 1140 || box.y > 1740) return res.status(400).json({ error: "The photo box is off the 4×6. Drag it back onto the picture." });
    let had = true;
    if (updateEvent(req.params.id, res, (e) => { if (!e.overlay) had = false; else e.overlay.box = box; })) {
      if (!had) return res.status(400).json({ error: "Upload an overlay first." });
      res.json({ ok: true, message: "Layout saved ✓ – used from the next photo" });
    }
  });
  app.post("/admin/api/events/:id/overlay/delete", sameSiteJson, (req, res) => {
    let old = null;
    if (!updateEvent(req.params.id, res, (e) => { old = e.overlay?.file; delete e.overlay; })) return;
    if (OVERLAY_NAME.test(old || "")) fs.rmSync(path.join(OVERLAY_DIR, old), { force: true });
    res.json({ ok: true, message: "Overlay removed ✓" });
  });

  // Booth settings: per event, and the default for the main address
  app.post("/admin/api/events/:id/booth-settings", sameSiteJson, (req, res) => {
    const booth = cleanBooth(req.body || {});
    if (updateEvent(req.params.id, res, (e) => (e.booth = booth))) res.json({ ok: true, message: "Saved ✓ – the booth uses it from the next guest." });
  });
  app.post("/admin/api/booth-settings", sameSiteJson, (req, res) => {
    saveSettings({ ...loadSettings(), booth: cleanBooth(req.body || {}) });
    res.json({ ok: true, message: "Saved ✓ – the booth uses it from the next guest." });
  });

  // Put photos from the event day that aren't in any event into this event
  app.post("/admin/api/events/:id/claim", sameSiteJson, (req, res) => {
    const e = findEvent(req.params.id);
    if (!e) return res.status(404).json({ error: "That event no longer exists." });
    const { start, end } = eventTimes(e);
    const loose = listPhotos().filter((p) => !p.eventId && (p.day === e.date || (+p.date >= start - BOOTH_EARLY_MS && +p.date <= end + BOOTH_LATE_MS)));
    for (const p of loose) writeMeta(p.id, { ...readMeta(p.id), id: p.id, eventId: e.id });
    console.log(`[admin] ${loose.length} photos added to event ${e.id}`);
    res.json({ ok: true, message: `Added ${loose.length} photo${loose.length === 1 ? "" : "s"} ✓` });
  });

  // A photo's guest link + QR picture (what the booth showed the guest)
  const photoExists = (id) => id && fs.existsSync(path.join(PHOTO_DIR, `${id}.jpg`));
  app.get("/admin/api/photos/:id/link", (req, res) => {
    const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
    if (!photoExists(id)) return res.status(404).json({ error: "Photo not found." });
    res.json({ url: `${base(req)}/p/${id}` });
  });
  app.get("/admin/qr/:file", async (req, res, next) => {
    const id = String(req.params.file).replace(/\.png$/, "").replace(/[^a-f0-9]/g, "");
    if (!photoExists(id)) return res.status(404).end();
    try {
      const png = await QRCode.toBuffer(`${base(req)}/p/${id}`, { width: 600, margin: 2 });
      if (req.query.download) res.attachment(`qr-${id}.png`);
      res.type("png").send(png);
    } catch (err) {
      next(err);
    }
  });

  // Staff Delete → Archive (can be restored)
  app.post("/admin/api/photos/:id/delete", sameSiteJson, (req, res) => {
    const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
    if (!id || !archivePhoto(id, "staff")) return res.status(404).json({ error: "That photo is already gone. Reload the page." });
    res.json({ ok: true, message: "Moved to the Archive" });
  });

  // The guest's /p/ page tells us it was opened / Download was pressed.
  app.post("/api/photos/:id/seen", (req, res) => {
    if (!req.is("application/json")) return res.status(415).json({ error: "Not allowed." });
    const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
    if (!id || !markSeen(id, req.body?.what === "download" ? "download" : "open")) return res.status(404).json({ error: "Photo not found." });
    res.json({ ok: true });
  });

  // Guest presses "Request deletion" on their /p/ page → straight to the Archive (gone from album + dashboard).
  app.post("/api/photos/:id/request-delete", (req, res) => {
    if (!req.is("application/json")) return res.status(415).json({ error: "Not allowed." });
    const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
    if (id && fs.existsSync(path.join(DELETED_DIR, `${id}.jpg`))) return res.json({ ok: true }); // already done
    if (!id || !archivePhoto(id, "guest")) return res.status(404).json({ error: "Photo not found." });
    res.json({ ok: true, until: archivedMeta(id).foreverAt });
  });

  // Guest presses Undo within 24h (anyone with the photo link / code can).
  app.post("/api/photos/:id/undo-delete", (req, res) => {
    if (!req.is("application/json")) return res.status(415).json({ error: "Not allowed." });
    const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
    if (id && fs.existsSync(path.join(PHOTO_DIR, `${id}.jpg`))) return res.json({ ok: true }); // already back
    const meta = id ? archivedMeta(id) : {};
    if (!id || !fs.existsSync(path.join(DELETED_DIR, `${id}.jpg`))) return res.status(410).json({ error: "This photo has been deleted forever." });
    if (meta.archivedReason !== "guest") return res.status(403).json({ error: "Please WhatsApp our Admin to bring this photo back." });
    if (!meta.foreverAt || new Date(meta.foreverAt) <= Date.now()) return res.status(410).json({ error: "The 24-hour undo period has passed." });
    restorePhoto(id);
    console.log(`[archive] photo ${id} brought back by the guest (undo)`);
    res.json({ ok: true });
  });

  // Many photos at once (ticked on the dashboard). ids = list of photo ids.
  const idsFrom = (body) =>
    [...new Set((Array.isArray(body?.ids) ? body.ids : []).map((v) => String(v).replace(/[^a-f0-9]/g, "")).filter(Boolean))].slice(0, 2000);
  app.post("/admin/api/photos/bulk-delete", sameSiteJson, (req, res) => {
    const ids = idsFrom(req.body);
    if (!ids.length) return res.status(400).json({ error: "No photos chosen." });
    const done = ids.filter((id) => archivePhoto(id, "staff")).length;
    res.json({ ok: true, done, failed: ids.length - done, message: `${done} moved to the Archive.` });
  });
  app.post("/admin/api/archive/bulk", sameSiteJson, (req, res) => {
    const ids = idsFrom(req.body);
    const action = req.body?.action;
    if (!ids.length) return res.status(400).json({ error: "No photos chosen." });
    if (action !== "restore" && action !== "forever") return res.status(400).json({ error: "Unknown action." });
    const done = ids.filter((id) =>
      action === "restore" ? !fs.existsSync(path.join(PHOTO_DIR, `${id}.jpg`)) && restorePhoto(id) : deleteForever(id)
    ).length;
    res.json({ ok: true, done, failed: ids.length - done, message: `${done} ${action === "restore" ? "restored" : "deleted forever"}.` });
  });

  // Archive pages + actions (staff only, under /admin)
  app.get("/admin/archive", (req, res) => res.send(archivePage(req)));
  app.get("/admin/archive/photo/:file", (req, res) => {
    const id = String(req.params.file).replace(/\.jpg$/, "").replace(/[^a-f0-9]/g, "");
    const f = path.join(DELETED_DIR, `${id}.jpg`);
    if (!id || !fs.existsSync(f)) return res.status(404).end();
    res.sendFile(f);
  });
  app.get("/admin/archive/thumb/:id", (req, res) => serveThumb(String(req.params.id).replace(/[^a-f0-9]/g, ""), res, DELETED_DIR));
  app.post("/admin/api/archive/:id/restore", sameSiteJson, (req, res) => {
    const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
    if (fs.existsSync(path.join(PHOTO_DIR, `${id}.jpg`))) return res.status(409).json({ error: "This photo is already back in Photos." });
    if (!id || !restorePhoto(id)) return res.status(404).json({ error: "That photo is not in the archive. Reload the page." });
    res.json({ ok: true, message: "Restored ✓" });
  });
  app.post("/admin/api/archive/:id/forever", sameSiteJson, (req, res) => {
    const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
    if (!id || !deleteForever(id)) return res.status(404).json({ error: "That photo is not in the archive. Reload the page." });
    res.json({ ok: true, message: "Deleted forever" });
  });

  // ----- Public album (anyone with the secret link, only while sharing is on) -----
  const sharedEvent = (token) => loadEvents().find((e) => e.albumOn && e.albumToken && e.albumToken === String(token));
  const notShared = (res) => res.status(404).send("This album isn't shared (the link may have been changed). Please ask Cetak Cetak Photobooth for a new link.");
  app.get("/album/:token", (req, res) => {
    const e = sharedEvent(req.params.token);
    if (!e) return notShared(res);
    res.set("Cache-Control", "no-store");
    res.send(albumPage(e, albumView(e)));
  });
  app.get("/album/:token/zip", (req, res) => {
    const e = sharedEvent(req.params.token);
    if (!e) return notShared(res);
    const photos = albumView(e);
    if (!photos.length) return res.status(404).send("No photos yet.");
    sendZip(res, photos, `${zipName(e.name)}.zip`);
  });
  // Album pictures by stand-in id only (never the real photo id).
  const albumPhoto = (req) => {
    const e = sharedEvent(req.params.token);
    const alias = String(req.params.id).replace(/\.jpg$/, "").replace(/[^a-f0-9]/g, "");
    return e && alias ? albumView(e).find((p) => p.id === alias) : null;
  };
  app.get("/album/:token/thumb/:id", (req, res) => {
    const p = albumPhoto(req);
    if (!p) return res.status(404).end();
    serveThumb(p.realId, res);
  });
  app.get("/album/:token/photo/:id", (req, res) => {
    const p = albumPhoto(req);
    if (!p) return res.status(404).end();
    res.set("Cache-Control", "no-store");
    res.sendFile(path.join(PHOTO_DIR, `${p.realId}.jpg`));
  });
  app.get("/admin/looks", (req, res) => res.send(looksPage(baseRules)));

  // Small preview image (made once, then kept). Only 2 are made at a time, so opening a
  // gallery with hundreds of new photos can't use up the server's memory.
  let thumbsRunning = 0;
  const thumbQueue = [];
  async function makeThumb(src, thumb) {
    if (thumbsRunning >= 2) await new Promise((r) => thumbQueue.push(r));
    thumbsRunning++;
    try {
      if (!fs.existsSync(thumb)) await sharp(src).resize({ width: 400 }).jpeg({ quality: 80 }).toFile(thumb);
    } finally {
      thumbsRunning--;
      thumbQueue.shift()?.();
    }
  }
  app.get("/admin/thumb/:id", (req, res) => serveThumb(String(req.params.id).replace(/[^a-f0-9]/g, ""), res));
  async function serveThumb(id, res, dir = PHOTO_DIR) {
    const src = path.join(dir, `${id}.jpg`);
    const thumb = path.join(THUMB_DIR, `${id}.jpg`);
    try {
      if (!fs.existsSync(src)) return res.status(404).end();
      if (!fs.existsSync(thumb)) await makeThumb(src, thumb);
      res.set("Cache-Control", "private, max-age=604800");
      res.sendFile(thumb);
    } catch (err) {
      console.error("[thumb] failed:", err.message);
      res.status(500).end();
    }
  }

  // Zip of one day's photos (?day=2026-12-08), chosen photos (?ids=a,b,c), or every photo
  app.get("/admin/zip", (req, res) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || "")) ? String(req.query.day) : null;
    const ids = req.query.ids ? new Set(String(req.query.ids).split(",").map((v) => v.replace(/[^a-f0-9]/g, "")).filter(Boolean)) : null;
    const photos = listPhotos().filter((p) => (!day || p.day === day) && (!ids || ids.has(p.id)));
    if (!photos.length) return res.status(404).send("No photos found (they may have been deleted).");
    sendZip(res, photos, ids ? `cetakcetak-${photos.length}-photos.zip` : `cetakcetak-${day || "all"}.zip`);
  });

  // Save the event cover
  app.post("/admin/api/cover", sameSiteJson, async (req, res) => {
    try {
      const settings = loadSettings();
      const cover = await buildCover(req.body || {}, settings.cover);
      saveSettings({ ...settings, cover });
      tidyCovers();
      console.log(`[admin] default cover saved${cover.image ? " with photo" : ""}`);
      res.json({ ok: true, message: "Saved ✓ – the booth shows it from the next guest." });
    } catch (err) {
      console.error("[admin] cover save failed:", err.message);
      res.status(400).json({ error: "Could not save that photo. Try a different JPG or PNG." });
    }
  });

  // Looks: add, edit, delete, reorder
  app.post("/admin/api/looks", sameSiteJson, (req, res) => {
    const themes = loadThemes();
    const look = {
      id: newThemeId("new-look"),
      name: "New look",
      subtitle: "Short description",
      maxPeople: 4,
      enabled: false, // hidden until staff finish writing it
      prompt: "Transform this photo into ... Describe the outfit, the place, the lighting and the framing. Photorealistic.",
    };
    themes.push(look);
    saveThemes(themes);
    res.json({ ok: true, id: look.id });
  });

  app.post("/admin/api/looks/:id", sameSiteJson, (req, res) => {
    const themes = loadThemes();
    const i = themes.findIndex((t) => t.id === req.params.id);
    if (i < 0) return res.status(404).json({ error: "That look no longer exists. Reload the page." });
    const { look, error } = validateLook(req.body || {});
    if (error) return res.status(400).json({ error });
    if (!look.enabled && themes.filter((t, j) => t.enabled && j !== i).length === 0) {
      return res.status(400).json({ error: "At least one look must stay on the booth." });
    }
    themes[i] = { ...themes[i], ...look };
    saveThemes(themes);
    console.log(`[admin] look saved: ${themes[i].id}`);
    res.json({ ok: true, message: "Saved ✓ – used from the next guest." });
  });

  // Reference pictures for a look (private: only the dashboard and the AI see them)
  app.get("/admin/ref/:file", (req, res, next) => {
    if (!REF_NAME.test(req.params.file)) return next();
    res.sendFile(path.join(REF_DIR, req.params.file), { maxAge: "30d", immutable: true }, (err) => err && next());
  });
  app.post("/admin/api/looks/:id/refs", sameSiteJson, async (req, res) => {
    const themes = loadThemes();
    const look = themes.find((t) => t.id === req.params.id);
    if (!look) return res.status(404).json({ error: "That look no longer exists." });
    const refs = (look.refs || []).filter((f) => REF_NAME.test(f));
    if (refs.length >= MAX_REFS) return res.status(400).json({ error: `A look can have up to ${MAX_REFS} reference pictures. Remove one first.` });
    const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(req.body?.image || ""));
    if (!m) return res.status(400).json({ error: "Please pick a JPG or PNG picture." });
    const name = `ref-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.jpg`;
    try {
      await sharp(Buffer.from(m[2], "base64")).rotate().resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toFile(path.join(REF_DIR, name));
    } catch {
      return res.status(400).json({ error: "Could not read that picture. Try a different JPG or PNG." });
    }
    look.refs = [...refs, name];
    saveThemes(themes);
    console.log(`[admin] reference picture added to ${look.id} (${look.refs.length})`);
    res.json({ ok: true, refs: look.refs, message: "Picture added ✓" });
  });
  // Cover picture for a look (guests see it on the booth). image: null removes it.
  app.post("/admin/api/looks/:id/cover", sameSiteJson, async (req, res) => {
    const gone = () => res.status(404).json({ error: "That look no longer exists. Reload the page." });
    if (!loadThemes().some((t) => t.id === req.params.id)) return gone();
    let name = null;
    if (req.body?.image !== null) {
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(req.body?.image || ""));
      if (!m) return res.status(400).json({ error: "Please pick a JPG or PNG picture." });
      name = `look-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.jpg`;
      try {
        await sharp(Buffer.from(m[2], "base64")).rotate().resize({ width: 1000, height: 1500, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 84 }).toFile(path.join(ASSET_DIR, name));
      } catch {
        return res.status(400).json({ error: "Could not read that picture. Try a different JPG or PNG." });
      }
    }
    const themes = loadThemes(); // read again: something else may have been saved while the picture was processed
    const look = themes.find((t) => t.id === req.params.id);
    if (!look) {
      if (name) fs.rmSync(path.join(ASSET_DIR, name), { force: true });
      return gone();
    }
    const old = look.cover;
    look.cover = name;
    saveThemes(themes);
    if (LOOK_COVER.test(old || "")) fs.rmSync(path.join(ASSET_DIR, old), { force: true });
    console.log(`[admin] cover picture ${name ? "set for" : "removed from"} ${look.id}`);
    res.json({ ok: true, cover: name, message: name ? "Cover saved ✓ – shown from the next guest." : "Cover removed ✓" });
  });
  app.post("/admin/api/looks/:id/refs/delete", sameSiteJson, (req, res) => {
    const themes = loadThemes();
    const look = themes.find((t) => t.id === req.params.id);
    if (!look) return res.status(404).json({ error: "That look no longer exists." });
    const file = String(req.body?.file || "");
    look.refs = (look.refs || []).filter((f) => f !== file);
    saveThemes(themes);
    if (REF_NAME.test(file)) fs.rmSync(path.join(REF_DIR, file), { force: true });
    res.json({ ok: true, refs: look.refs, message: "Picture removed ✓" });
  });

  app.post("/admin/api/looks/:id/delete", sameSiteJson, (req, res) => {
    const themes = loadThemes();
    const look = themes.find((t) => t.id === req.params.id);
    if (!look) return res.status(404).json({ error: "That look no longer exists." });
    const rest = themes.filter((t) => t.id !== look.id);
    if (look.enabled && !rest.some((t) => t.enabled)) return res.status(400).json({ error: "At least one look must stay on the booth." });
    saveThemes(rest);
    for (const f of look.refs || []) if (REF_NAME.test(f)) fs.rmSync(path.join(REF_DIR, f), { force: true });
    if (LOOK_COVER.test(look.cover || "")) fs.rmSync(path.join(ASSET_DIR, look.cover), { force: true });
    console.log(`[admin] look deleted: ${look.id}`);
    res.json({ ok: true });
  });

  app.post("/admin/api/looks/:id/move", sameSiteJson, (req, res) => {
    const themes = loadThemes();
    const i = themes.findIndex((t) => t.id === req.params.id);
    const j = i + (req.body?.dir === -1 ? -1 : 1);
    if (i < 0 || j < 0 || j >= themes.length) return res.json({ ok: true });
    [themes[i], themes[j]] = [themes[j], themes[i]];
    saveThemes(themes);
    res.json({ ok: true });
  });
}
