// Staff dashboard at /admin (password protected): Photos · Event cover · Looks.
// Browser asks for a username + password. Username can be anything; password = ADMIN_PASSWORD.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import sharp from "sharp";
import archiver from "archiver";
import {
  PHOTO_DIR, META_DIR, THUMB_DIR, ASSET_DIR,
  loadThemes, saveThemes, newThemeId, loadSettings, saveSettings, DEFAULT_COVER,
} from "./store.js";

const TIME_ZONE = "Asia/Kuala_Lumpur";
const PHOTOS_PER_PAGE = 240;

const escapeHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Safe way to hand data to a page's <script>
const jsonForScript = (v) => JSON.stringify(v).replace(/</g, "\\u003c");
const dayKey = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); // 2026-12-08
const dayLabel = (d) => new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(d);
const timeLabel = (d) => new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit", hour12: true }).format(d);

// Every saved photo, newest first, with whatever details we have for it.
function listPhotos() {
  return fs
    .readdirSync(PHOTO_DIR)
    .filter((f) => /^[a-f0-9]+\.jpg$/.test(f))
    .map((f) => {
      const id = f.slice(0, -4);
      let meta = {};
      try {
        meta = JSON.parse(fs.readFileSync(path.join(META_DIR, `${id}.json`), "utf8"));
      } catch {} // older photos (before 8 Dec 2026) have no details file
      const date = meta.createdAt ? new Date(meta.createdAt) : fs.statSync(path.join(PHOTO_DIR, f)).mtime;
      return { ...meta, id, date, day: dayKey(date) };
    })
    .sort((a, b) => b.date - a.date);
}

// ---------- Shared page layout ----------
function page(title, active, body) {
  const tab = (href, label, key) => `<a href="${href}" class="${active === key ? "on" : ""}">${label}</a>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · CCPB Dashboard</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Crimson+Pro:wght@500;600&family=DM+Sans:wght@400;500;700&display=swap" rel="stylesheet">
<style>
:root{--bg:#E7E6E7;--card:#fff;--ink:#1d1b1c;--muted:#6d6a6c;--line:#d3d1d3;--gold:#b08d57;--ok:#2f7a4a;--bad:#a1342d}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font-family:"DM Sans",system-ui,sans-serif;padding:0 16px 60px}
.wrap{max-width:1200px;margin:0 auto}
.top{display:flex;flex-wrap:wrap;align-items:center;gap:8px 20px;padding:18px 0 14px;border-bottom:1px solid var(--line);margin-bottom:20px}
.brand{font-family:"Crimson Pro",serif;font-size:24px;font-weight:600;margin-right:auto}
nav{display:flex;gap:6px;flex-wrap:wrap}
nav a{padding:8px 16px;border-radius:999px;text-decoration:none;color:var(--ink);font-weight:500;font-size:15px}
nav a.on{background:var(--ink);color:#fff}
h1{font-family:"Crimson Pro",serif;font-size:32px;margin:0 0 4px}
h2{font-family:"Crimson Pro",serif;font-size:23px;margin:0}
.muted{color:var(--muted);font-size:14px}
.btn{display:inline-block;border:0;padding:10px 20px;background:var(--ink);color:#fff;border-radius:999px;text-decoration:none;font:700 14px "DM Sans",sans-serif;cursor:pointer}
.btn.ghost{background:transparent;color:var(--ink);border:1.5px solid var(--ink)}
.btn.danger{background:transparent;color:var(--bad);border:1.5px solid var(--bad)}
.btn:disabled{opacity:.5;cursor:default}
.panel{background:var(--card);border-radius:16px;padding:20px;box-shadow:0 4px 14px rgba(0,0,0,.06)}
label{display:block;font-weight:700;font-size:14px;margin:14px 0 6px}
label small{font-weight:400;color:var(--muted)}
input[type=text],textarea,select{width:100%;padding:10px 12px;border:1.5px solid var(--line);border-radius:10px;font:15px "DM Sans",sans-serif;color:var(--ink);background:#fff}
textarea{min-height:150px;line-height:1.45;resize:vertical}
input:focus,textarea:focus,select:focus{outline:none;border-color:var(--gold)}
.msg{font-size:14px;font-weight:700;min-height:20px}
.msg.ok{color:var(--ok)} .msg.bad{color:var(--bad)}
</style></head><body><div class="wrap">
<div class="top"><div class="brand">Cetak Cetak · Dashboard</div>
<nav>${tab("/admin", "Photos", "photos")}${tab("/admin/cover", "Event cover", "cover")}${tab("/admin/looks", "Looks", "looks")}</nav></div>
${body}
</div>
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
</script>
</body></html>`;
}

// ---------- Photos tab ----------
function photosPage(req) {
  const all = listPhotos();
  const pages = Math.max(1, Math.ceil(all.length / PHOTOS_PER_PAGE));
  const pageNo = Math.min(pages, Math.max(1, parseInt(req.query.page, 10) || 1));
  const photos = all.slice((pageNo - 1) * PHOTOS_PER_PAGE, pageNo * PHOTOS_PER_PAGE);
  const perDay = new Map();
  for (const p of all) perDay.set(p.day, (perDay.get(p.day) || 0) + 1);

  const modelShort = (m) => (m ? String(m).split("/").pop() : "");
  const caption = (p) =>
    [timeLabel(p.date), p.themeName, p.people ? `${p.people} pax` : "", p.model ? modelShort(p.model) + (p.usedFallback ? " (backup)" : "") : "", p.seconds != null ? `${p.seconds}s` : ""]
      .filter(Boolean)
      .join(" · ");

  const days = new Map();
  photos.forEach((p, i) => (days.get(p.day) || days.set(p.day, []).get(p.day)).push({ ...p, i }));
  const sections = [...days.entries()]
    .map(([day, list]) => {
      const cards = list
        .map(
          (p) => `<figure><button class="open" data-i="${p.i}" aria-label="View photo"><img loading="lazy" src="/admin/thumb/${p.id}" alt=""></button>
<figcaption>${escapeHtml(caption(p))}</figcaption><a class="dl" href="/photos/${p.id}.jpg" download="cetakcetak-${p.id}.jpg">Download</a></figure>`
        )
        .join("");
      const n = perDay.get(day);
      return `<section><div class="dayhead"><h2>${escapeHtml(dayLabel(list[0].date))}</h2><span class="muted">${n} photo${n === 1 ? "" : "s"}</span>
<a class="btn" href="/admin/zip?day=${day}">Download day (zip)</a></div><div class="grid">${cards}</div></section>`;
    })
    .join("");

  const pager =
    pages > 1
      ? `<div class="pager">${pageNo > 1 ? `<a class="btn ghost" href="/admin?page=${pageNo - 1}">‹ Newer</a>` : ""}
<span class="muted">Page ${pageNo} of ${pages}</span>${pageNo < pages ? `<a class="btn ghost" href="/admin?page=${pageNo + 1}">Older ›</a>` : ""}</div>`
      : "";
  const viewer = photos.map((p) => ({ src: `/photos/${p.id}.jpg`, id: p.id, caption: `${dayLabel(p.date)} · ${caption(p)}` }));

  return page(
    "Photos",
    "photos",
    `<style>
.head{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:12px}
.dayhead{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;margin:28px 0 12px;padding-top:16px;border-top:1px solid var(--line)}
.dayhead .btn{margin-left:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:14px}
figure{margin:0;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 14px rgba(0,0,0,.08)}
.open{display:block;width:100%;padding:0;border:0;background:none;cursor:zoom-in}
figure img{display:block;width:100%;aspect-ratio:2/3;object-fit:cover;background:#f2f1f2}
figcaption{padding:8px 10px 2px;font-size:12px;color:#4a4749;line-height:1.4}
a.dl{display:block;padding:4px 10px 10px;font-size:13px;font-weight:700;color:var(--ink)}
.pager{display:flex;align-items:center;justify-content:center;gap:16px;margin:30px 0}
.empty{margin-top:40px;text-align:center}
#lb{position:fixed;inset:0;background:rgba(29,27,28,.94);display:none;flex-direction:column;align-items:center;justify-content:center;z-index:10;padding:16px}
#lb.on{display:flex}
#lb img{max-width:100%;max-height:78vh;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.4)}
#lb .cap{color:#e7e6e7;font-size:14px;margin:12px 0;text-align:center}
#lb .row{display:flex;gap:10px;align-items:center}
#lb .nav{position:absolute;top:50%;transform:translateY(-50%);background:rgba(255,255,255,.12);color:#fff;border:0;width:48px;height:64px;border-radius:12px;font-size:30px;cursor:pointer}
#lb .prev{left:12px} #lb .next{right:12px}
#lb .close{position:absolute;top:14px;right:16px;background:none;border:0;color:#fff;font-size:30px;cursor:pointer}
#lb .btn{background:#fff;color:var(--ink)}
</style>
<div class="head"><div><h1>Photos</h1><span class="muted">${all.length} photos in total · Malaysia time · tap a photo to view it large</span></div>
${all.length ? `<a class="btn ghost" href="/admin/zip">Download everything (zip)</a>` : ""}</div>
${sections || `<p class="empty muted">No photos yet.</p>`}
${pager}
<div id="lb" role="dialog" aria-modal="true"><button class="close" aria-label="Close">✕</button>
<button class="nav prev" aria-label="Previous">‹</button><img alt=""><button class="nav next" aria-label="Next">›</button>
<div class="cap"></div><div class="row"><a class="btn dl2" download>Download</a></div></div>
<script>
const photos = ${jsonForScript(viewer)};
const lb = document.getElementById('lb'), img = lb.querySelector('img'), cap = lb.querySelector('.cap'), dl = lb.querySelector('.dl2');
let cur = 0;
function show(i){ cur = (i + photos.length) % photos.length; const p = photos[cur];
  img.src = p.src; cap.textContent = p.caption + '  (' + (cur + 1) + ' of ' + photos.length + ')'; dl.href = p.src; dl.download = 'cetakcetak-' + p.id + '.jpg';
  lb.classList.add('on'); }
function hide(){ lb.classList.remove('on'); img.removeAttribute('src'); }
document.querySelectorAll('.open').forEach(b => b.onclick = () => show(+b.dataset.i));
lb.querySelector('.prev').onclick = () => show(cur - 1);
lb.querySelector('.next').onclick = () => show(cur + 1);
lb.querySelector('.close').onclick = hide;
lb.onclick = (e) => { if (e.target === lb) hide(); };
document.addEventListener('keydown', (e) => { if (!lb.classList.contains('on')) return;
  if (e.key === 'ArrowLeft') show(cur - 1); else if (e.key === 'ArrowRight') show(cur + 1); else if (e.key === 'Escape') hide(); });
let x0 = null; lb.addEventListener('touchstart', e => x0 = e.touches[0].clientX, {passive:true});
lb.addEventListener('touchend', e => { if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0; x0 = null;
  if (Math.abs(dx) > 50) show(cur + (dx < 0 ? 1 : -1)); });
</script>`
  );
}

// ---------- Event cover tab ----------
function coverPage() {
  const c = loadSettings().cover;
  const imgUrl = c.image ? `/cover/${c.image}` : "";
  return page(
    "Event cover",
    "cover",
    `<style>
.cols{display:grid;grid-template-columns:minmax(0,320px) minmax(0,1fr);gap:28px;align-items:start}
@media (max-width:760px){.cols{grid-template-columns:1fr}}
.preview{position:relative;width:100%;max-width:320px;aspect-ratio:9/16;border-radius:18px;overflow:hidden;background:#E7E6E7 center/cover no-repeat;box-shadow:0 10px 30px rgba(0,0,0,.15);margin:0 auto}
.preview .shade{position:absolute;inset:0}
.preview .txt{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;padding:0 18px 16%;text-align:center}
.preview .eb{letter-spacing:.3em;text-transform:uppercase;font-size:9px;opacity:.75;margin-bottom:6px}
.preview .ti{font-family:"Crimson Pro",serif;font-weight:600;font-size:34px;line-height:1.05;white-space:pre-line}
.preview .tg{font-family:"Crimson Pro",serif;font-style:italic;font-size:14px;opacity:.8;margin-top:6px}
.preview .bt{margin-top:14px;border-radius:999px;padding:9px 22px;font-weight:700;font-size:12px}
.preview.dark{color:#1d1b1c} .preview.dark .bt{background:#1d1b1c;color:#fff}
.preview.light{color:#fff} .preview.light .bt{background:#fff;color:#1d1b1c}
.preview.dark.has-img .shade{background:linear-gradient(to top,rgba(231,230,231,.92) 0%,rgba(231,230,231,.55) 40%,rgba(231,230,231,0) 70%)}
.preview.light.has-img .shade{background:linear-gradient(to top,rgba(20,18,19,.72) 0%,rgba(20,18,19,.35) 40%,rgba(20,18,19,0) 70%)}
.radio{display:flex;gap:16px;flex-wrap:wrap;font-size:15px}
.radio label{display:flex;gap:6px;align-items:center;font-weight:500;margin:0}
.actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:20px}
.file{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
</style>
<h1>Event cover</h1><p class="muted">The first screen guests see. Changes show on the booth from the next guest, with no reload needed.</p>
<div class="cols">
<div><div id="pv" class="preview ${escapeHtml(c.textStyle)}${imgUrl ? " has-img" : ""}" style="${imgUrl ? `background-image:url('${imgUrl}')` : ""}">
<div class="shade"></div><div class="txt"><div class="eb" id="pvTop"></div><div class="ti" id="pvTitle"></div><div class="tg" id="pvTag"></div><div class="bt" id="pvBtn"></div></div></div>
<p class="muted" style="text-align:center">Preview (the Roam screen)</p></div>
<div class="panel">
<label>Background photo <small>– portrait works best, e.g. 1080×1920 or bigger</small></label>
<div class="file"><input type="file" id="file" accept="image/*"><button class="btn ghost" id="remove" type="button" ${imgUrl ? "" : "hidden"}>Remove photo</button></div>
<label for="topLine">Small line at the top <small>– e.g. client or event name</small></label><input type="text" id="topLine" maxlength="60">
<label for="title">Big title <small>– press Enter for a second line</small></label><textarea id="title" maxlength="80" style="min-height:70px"></textarea>
<label for="tagline">Tagline <small>– e.g. "Aiman &amp; Sofea · 12.12.2026"</small></label><input type="text" id="tagline" maxlength="100">
<label for="buttonText">Button text</label><input type="text" id="buttonText" maxlength="30">
<label>Text colour</label>
<div class="radio"><label><input type="radio" name="ts" value="dark"> Dark text (for light photos)</label>
<label><input type="radio" name="ts" value="light"> White text (for dark photos)</label></div>
<div class="actions"><button class="btn" id="save" type="button">Save cover</button><button class="btn ghost" id="reset" type="button">Back to default text</button><span class="msg" id="msg"></span></div>
</div></div>
<script>
const saved = ${jsonForScript(c)}, defaults = ${jsonForScript(DEFAULT_COVER)};
const $ = (id) => document.getElementById(id), pv = $('pv');
let newImage = null, removeImage = false;
function fill(c){ $('topLine').value = c.topLine; $('title').value = c.title; $('tagline').value = c.tagline; $('buttonText').value = c.buttonText;
  document.querySelector('input[name=ts][value=' + (c.textStyle === 'light' ? 'light' : 'dark') + ']').checked = true; draw(); }
function style(){ return document.querySelector('input[name=ts]:checked').value; }
function draw(){
  $('pvTop').textContent = $('topLine').value; $('pvTitle').textContent = $('title').value;
  $('pvTag').textContent = $('tagline').value; $('pvBtn').textContent = $('buttonText').value || 'Tap to start';
  pv.classList.toggle('dark', style() === 'dark'); pv.classList.toggle('light', style() === 'light');
}
['topLine','title','tagline','buttonText'].forEach(id => $(id).addEventListener('input', draw));
document.querySelectorAll('input[name=ts]').forEach(r => r.addEventListener('change', draw));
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
    $('msg').className = 'msg'; $('msg').textContent = 'Photo ready – press Save cover.';
  }catch(e){ $('msg').className = 'msg bad'; $('msg').textContent = 'Could not read that photo. Try a JPG or PNG.'; }
});
$('remove').onclick = () => { newImage = null; removeImage = true; $('file').value = ''; pv.style.backgroundImage = ''; pv.classList.remove('has-img'); $('remove').hidden = true;
  $('msg').className = 'msg'; $('msg').textContent = 'Photo will be removed – press Save cover.'; };
$('reset').onclick = () => fill({ ...defaults, textStyle: style() });
$('save').onclick = async () => {
  $('save').disabled = true;
  try{
    await send('/admin/api/cover', { topLine: $('topLine').value, title: $('title').value, tagline: $('tagline').value,
      buttonText: $('buttonText').value, textStyle: style(), image: newImage || undefined, removeImage }, $('msg'));
    newImage = null; removeImage = false; $('file').value = '';
  }catch(e){} finally{ $('save').disabled = false; }
};
fill(saved);
</script>`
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
<label>Prompt <small>– what the AI should do. Describe outfit, place, lighting, framing.</small></label>
<textarea class="f-prompt" maxlength="4000">${escapeHtml(t.prompt)}</textarea>
<div class="two"><div><label>Most people allowed</label><select class="f-max">${[1, 2, 3, 4].map((n) => `<option ${n === (t.maxPeople || 4) ? "selected" : ""}>${n}</option>`).join("")}</select></div>
<div><label>Show on the booth?</label><label class="check"><input type="checkbox" class="f-enabled" ${t.enabled ? "checked" : ""}> Yes, guests can pick this look</label></div></div>
<div class="actions"><button class="btn save">Save</button><span class="msg"></span><span class="spacer"></span><button class="btn danger del">Delete</button></div>
</div>`
    )
    .join("");

  return page(
    "Looks",
    "looks",
    `<style>
.look{margin-bottom:18px}
.lookhead{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.tag{font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;background:#efeeef;color:var(--muted)}
.tag.on{background:#e3efe7;color:var(--ok)}
.spacer{flex:1}
.btn.sm{padding:6px 12px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:0 16px}
@media (max-width:640px){.two{grid-template-columns:1fr}}
label.check{display:flex;gap:8px;align-items:center;font-weight:500;padding:10px 0}
.actions{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:16px}
details{margin:6px 0 22px}
summary{cursor:pointer;font-weight:700;font-size:14px}
pre{white-space:pre-wrap;background:#fff;border-radius:12px;padding:14px;font:13px/1.5 "DM Sans",sans-serif;color:#4a4749}
.head{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:12px;margin-bottom:8px}
</style>
<div class="head"><div><h1>Looks</h1><span class="muted">The choices guests see on the booth. Changes apply from the next guest.</span></div>
<button class="btn" id="add">+ Add a new look</button></div>
<details><summary>Rules always added to every look (you don't need to repeat these)</summary><pre>${escapeHtml(baseRules.trim())}</pre></details>
${cards}
<script>
document.querySelectorAll('.look').forEach(card => {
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
    if (!confirm('Delete the look "' + q('.f-name').value + '"? This cannot be undone.')) return;
    try{ await send('/admin/api/looks/' + encodeURIComponent(id) + '/delete', {}, msg); location.reload(); }catch(e){}
  };
  card.querySelectorAll('[data-move]').forEach(b => b.onclick = async () => {
    try{ await send('/admin/api/looks/' + encodeURIComponent(id) + '/move', { dir: +b.dataset.move }, msg); location.reload(); }catch(e){}
  });
});
document.getElementById('add').onclick = async () => {
  try{ const d = await send('/admin/api/looks', {}); location.href = '/admin/looks#' + d.id; location.reload(); }catch(e){ alert(e.message); }
};
</script>`
  );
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

// Only accept saves sent by our own dashboard page (blocks other websites from posting with your login).
function sameSiteJson(req, res, next) {
  if (!req.is("application/json")) return res.status(415).json({ error: "Please use the dashboard to save." });
  const origin = req.get("origin");
  if (origin && origin !== `${req.protocol}://${req.get("host")}`) return res.status(403).json({ error: "Not allowed." });
  next();
}

// ---------- Mount everything ----------
export function mountAdmin(app, { adminPassword, baseRules }) {
  app.use("/admin", (req, res, next) => {
    if (!adminPassword) {
      return res.status(503).send("Dashboard is switched off. Add ADMIN_PASSWORD in Railway → Variables, then Deploy.");
    }
    const [scheme, encoded] = String(req.get("authorization") || "").split(" ");
    const given = scheme === "Basic" && encoded ? Buffer.from(encoded, "base64").toString().split(":").slice(1).join(":") : "";
    const hash = (v) => crypto.createHash("sha256").update(v).digest();
    if (given && crypto.timingSafeEqual(hash(given), hash(adminPassword))) return next();
    res.set("WWW-Authenticate", 'Basic realm="CCPB Admin", charset="UTF-8"');
    res.status(401).send("Password needed.");
  });
  app.use("/admin", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  app.get("/admin", (req, res) => res.send(photosPage(req)));
  app.get("/admin/cover", (req, res) => res.send(coverPage()));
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
  app.get("/admin/thumb/:id", async (req, res) => {
    const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
    const src = path.join(PHOTO_DIR, `${id}.jpg`);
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
  });

  // Zip of one day's photos (?day=2026-12-08), or every photo if no day is given
  app.get("/admin/zip", (req, res) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || "")) ? String(req.query.day) : null;
    const photos = listPhotos().filter((p) => !day || p.day === day);
    if (!photos.length) return res.status(404).send("No photos for that day.");
    res.attachment(`cetakcetak-${day || "all"}.zip`);
    const zip = archiver("zip", { store: true }); // JPGs are already compressed
    zip.on("error", (err) => {
      console.error("[zip] failed:", err.message);
      res.destroy(err);
    });
    zip.pipe(res);
    for (const p of photos) {
      const stamp = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(p.date).replace(/:/g, "");
      zip.file(path.join(PHOTO_DIR, `${p.id}.jpg`), { name: `${p.day}_${stamp}_${p.id}.jpg` });
    }
    zip.finalize();
  });

  // Save the event cover
  app.post("/admin/api/cover", sameSiteJson, async (req, res) => {
    try {
      const b = req.body || {};
      const settings = loadSettings();
      const cover = {
        ...settings.cover,
        topLine: text(b.topLine, 60),
        title: text(b.title, 80) || DEFAULT_COVER.title,
        tagline: text(b.tagline, 100),
        buttonText: text(b.buttonText, 30) || DEFAULT_COVER.buttonText,
        textStyle: b.textStyle === "light" ? "light" : "dark",
      };
      if (typeof b.image === "string" && b.image.startsWith("data:image/")) {
        const input = Buffer.from(b.image.split(",")[1] || "", "base64");
        const name = `cover-${Date.now()}.jpg`;
        // Re-save through sharp: checks it is a real image, fixes rotation, keeps it a sensible size.
        await sharp(input).rotate().resize({ width: 1440, height: 2560, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toFile(path.join(ASSET_DIR, name));
        cover.image = name;
      } else if (b.removeImage) {
        cover.image = null;
      }
      saveSettings({ ...settings, cover });
      // tidy up old cover photos
      for (const f of fs.readdirSync(ASSET_DIR)) if (f.startsWith("cover-") && f !== cover.image) fs.rmSync(path.join(ASSET_DIR, f), { force: true });
      console.log(`[admin] cover saved${cover.image ? " with photo" : ""}`);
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

  app.post("/admin/api/looks/:id/delete", sameSiteJson, (req, res) => {
    const themes = loadThemes();
    const look = themes.find((t) => t.id === req.params.id);
    if (!look) return res.status(404).json({ error: "That look no longer exists." });
    const rest = themes.filter((t) => t.id !== look.id);
    if (look.enabled && !rest.some((t) => t.enabled)) return res.status(400).json({ error: "At least one look must stay on the booth." });
    saveThemes(rest);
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
