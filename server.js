// Cetak Cetak Photobooth – AI Portrait Booth (v1)
// Small server: receives the guest photo, asks the AI image model (via OpenRouter)
// to restyle it, saves the result, and gives back a QR code for download.

import express from "express";
import QRCode from "qrcode";
import sharp from "sharp";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { PHOTO_DIR, META_DIR, ASSET_DIR, DELETED_DIR, REF_DIR, REF_NAME, LOOK_COVER, eventOverlay, closestShape, loadVisibleThemes, loadEvents, eventTimes, boothEvent, boothCover, boothSettings, eventByCode, CODE_RE, cleanCode, RESERVED_CODES } from "./store.js";
import { mountAdmin } from "./admin.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Keep image processing lean so the small Railway server never runs out of memory:
// one thread per image, no image cache.
sharp.concurrency(1);
sharp.cache(false);

// ---------- Settings (set these in Railway "Variables", or a .env-style shell) ----------
const PORT = process.env.PORT || 3000;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || ""; // empty = DEMO MODE
const OPENROUTER_BASE_URL = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/$/, "");
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "google/gemini-3.1-flash-image";
// Backup: if the main model fails or is too slow on a photo, try this one before showing the guest an error.
// Set FALLBACK_MODEL to "none" in Railway to switch the backup off.
const FALLBACK_MODEL = (process.env.FALLBACK_MODEL || "google/gemini-3-pro-image").trim();
const MAIN_TIMEOUT_MS = 60_000; // main model normally takes ~10s; after 60s we give up and use the backup
const FALLBACK_TIMEOUT_MS = 100_000;
// Models a request may pick for side-by-side testing (booth screen always uses the default).
const ALLOWED_MODELS = [
  "openai/gpt-5.4-image-2",
  "openai/gpt-5-image-mini",
  "google/gemini-3.1-flash-image",
  "google/gemini-3-pro-image",
  "google/gemini-2.5-flash-image",
];
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, ""); // e.g. https://ccpb-booth.up.railway.app
const escapeHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ""; // empty = admin gallery switched off
const ADMIN_USER = String(process.env.ADMIN_USER || "").trim(); // dashboard username (empty = any username)
const BOOTH_PIN = String(process.env.BOOTH_PIN || "").trim(); // empty = booth open to anyone (no PIN screen)
const FRAME_PATH = path.join(__dirname, "public", "frame.png"); // optional branding frame
const DEMO_MODE = !OPENROUTER_API_KEY;

// Rules added to EVERY theme prompt. This is where face/hijab accuracy is protected.
const BASE_RULES = `
STRICT RULES:
- Keep every person's face, skin tone, facial features, age and expression exactly as in the original photo. They must be clearly recognisable as the same people.
- If a person wears a hijab or any head covering, keep it fully on, covering the hair and neck, in the same wrapping style. Never remove it and never show hair. Restyle the hijab's colour and fabric so it matches the new outfit and theme (for example the same or a complementary shade, in a fabric that suits the outfit), like a stylist would. Keep all clothing for that person modest (long sleeves, loose, nothing tight or revealing).
- Keep exactly the same number of people. Do not add or remove anyone, and do not put any other people (staff, guests, passers-by) in the background.
- No text, logos, watermarks or signatures in the image.
- The picture is a plain photograph that fills the canvas edge to edge. Do not draw any border, frame, outline, gold line, coloured bar, strip, panel or empty band anywhere, including along the edges.
- Output a single photorealistic image in portrait orientation.`;


const app = express();
app.set("trust proxy", 1); // Railway sits in front of us: use its https address in QR links, and the real guest IP
app.use(express.json({ limit: "15mb" }));
// Booth pages are for our Roams only. A phone that isn't unlocked (no booth cookie) is sent to our main website.
// Staff unlock a Roam once at /setup (or /setup/<CODE> to land on that event's booth) with BOOTH_PIN.
// Needs BOOTH_PIN set in Railway – without it the booth stays open to anyone, as before.
const MAIN_SITE = "https://cetakcetakphotobooth.com";
const boothPage = (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "public", "index.html"));
};
app.get(["/", "/index.html"], (req, res) => {
  if (!boothUnlocked(req)) return res.redirect(302, MAIN_SITE);
  boothPage(req, res);
});
app.get(["/setup", "/setup/:code"], boothPage);
app.use(express.static(path.join(__dirname, "public"), { index: false }));
app.get("/favicon.ico", (req, res) => res.type("png").sendFile(path.join(__dirname, "public", "favicon-32.png"), { maxAge: "7d" }));
app.use("/photos", express.static(PHOTO_DIR, { maxAge: "7d" }));
app.use("/cover", express.static(ASSET_DIR, { maxAge: "30d", immutable: true })); // event cover photos (new name each upload)

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    version: 64,
    demoMode: DEMO_MODE,
    model: DEMO_MODE ? null : OPENROUTER_MODEL,
    fallbackModel: DEMO_MODE || FALLBACK_MODEL === "none" ? null : FALLBACK_MODEL,
    uptimeSec: Math.round(process.uptime()), // drops to 0 after any restart or crash
    memMB: Math.round(process.memoryUsage().rss / 1048576),
    generating: inFlight,
  });
});

// ---------- Booth PIN lock ----------
// Staff enter BOOTH_PIN once on the Roam; Chrome then keeps an unlock cookie for ~1 year.
// Changing BOOTH_PIN in Railway locks every device again (old cookies stop working).
const UNLOCK_COOKIE = "ccpb_booth";
const unlockToken = () => crypto.createHmac("sha256", BOOTH_PIN).update("ccpb-booth-unlock-v1").digest("hex");
const sameSecret = (a, b) => {
  const h = (v) => crypto.createHash("sha256").update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
function readCookie(req, name) {
  for (const part of String(req.get("cookie") || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return "";
}
const boothUnlocked = (req) => !BOOTH_PIN || sameSecret(readCookie(req, UNLOCK_COOKIE), unlockToken());

// Wrong-PIN limits: 5 tries per device per 10 min, and 20 tries in total per 10 min
// (so nobody can guess the PIN by switching phones). An already-unlocked Roam is never affected.
const LOCKOUT_MS = 10 * 60 * 1000;
const pinFails = new Map(); // ip -> { count, since }
let allFails = { count: 0, since: Date.now() };
function pinBlocked(ip) {
  const now = Date.now();
  if (now - allFails.since > LOCKOUT_MS) allFails = { count: 0, since: now };
  const f = pinFails.get(ip);
  if (f && now - f.since > LOCKOUT_MS) pinFails.delete(ip);
  return (pinFails.get(ip)?.count || 0) >= 5 || allFails.count >= 20;
}
function recordPinFail(ip) {
  const f = pinFails.get(ip) || { count: 0, since: Date.now() };
  f.count++;
  pinFails.set(ip, f);
  allFails.count++;
  if (pinFails.size > 5000) pinFails.clear(); // never let this grow without limit
}

app.post("/api/unlock", (req, res) => {
  if (!BOOTH_PIN) return res.json({ ok: true });
  if (pinBlocked(req.ip)) return res.status(429).json({ error: "Too many wrong PINs. Wait 10 minutes and try again." });
  const pin = String(req.body?.pin || "").trim();
  if (!pin || !sameSecret(pin, BOOTH_PIN)) {
    recordPinFail(req.ip);
    console.warn(`[unlock] wrong PIN from ${req.ip}`);
    return res.status(401).json({ error: "Wrong PIN. Please try again." });
  }
  pinFails.delete(req.ip);
  res.cookie(UNLOCK_COOKIE, unlockToken(), { httpOnly: true, sameSite: "lax", secure: req.secure, maxAge: 400 * 24 * 60 * 60 * 1000, path: "/" });
  console.log(`[unlock] booth unlocked from ${req.ip}`);
  res.json({ ok: true });
});

// Everything the booth screen needs: the looks guests can pick, and the event cover.
app.get("/api/themes", (req, res) => {
  const themes = loadVisibleThemes().map(({ id, name, subtitle, maxPeople, cover }) => ({ id, name, subtitle, maxPeople, coverUrl: LOOK_COVER.test(cover || "") ? `/cover/${cover}` : null }));
  // ?event=MAS27 when the booth was opened with an event's own link
  const code = String(req.query.event || "");
  const { image, ...coverText } = boothCover(code); // that event's / the live event's cover, or the default one
  const ev = boothEvent(Date.now(), code);
  res.set("Cache-Control", "no-store");
  res.json({
    themes,
    cover: {
      ...coverText,
      imageUrl: image ? `/cover/${image}` : null,
      videoUrl: coverText.video ? `/cover/${coverText.video}` : null,
      logo: coverText.logo === "none" ? "none" : coverText.logo === "client" && coverText.logoFile ? "client" : "ours",
      logoUrl: coverText.logo === "client" && coverText.logoFile ? `/cover/${coverText.logoFile}` : null,
    },
    event: ev ? { name: ev.name, code: ev.code, fixed: !!(code && ev.code === cleanCode(code)) } : null,
    codeNotFound: !!code && !eventByCode(code),
    booth: boothSettings(code), // countdowns, review time, mirror
    demoMode: DEMO_MODE,
    locked: !boothUnlocked(req),
  });
});

let inFlight = 0; // photos being made right now
app.post("/api/generate", async (req, res) => {
  const started = Date.now();
  inFlight++;
  res.on("close", () => inFlight--);
  if (!boothUnlocked(req)) return res.status(401).json({ error: "This booth is locked. Staff: enter the booth PIN.", locked: true });
  try {
    const { image, themeId, people, model, eventCode } = req.body || {};
    const eventId = boothEvent(Date.now(), String(eventCode || ""))?.id || null; // which event this photo belongs to (decided when it was taken)
    const pickedModel = ALLOWED_MODELS.includes(model) ? model : null; // only side-by-side tests pick a model
    let useModel = pickedModel || OPENROUTER_MODEL;
    let usedFallback = false;
    if (!image || !image.startsWith("data:image/")) {
      return res.status(400).json({ error: "No photo received." });
    }
    const theme = loadVisibleThemes().find((t) => t.id === themeId);
    if (!theme) return res.status(400).json({ error: "Unknown theme." });

    const peopleCount = Math.max(1, Math.min(Number(people) || 1, theme.maxPeople || 4));
    // Reference pictures staff added to this look (style guide only – see REF_RULES)
    const refs = (theme.refs || [])
      .filter((f) => REF_NAME.test(f) && fs.existsSync(path.join(REF_DIR, f)))
      .map((f) => `data:image/jpeg;base64,${fs.readFileSync(path.join(REF_DIR, f)).toString("base64")}`);
    // This event's 4x6 overlay. With a frame window: AI makes the window's shape and keeps faces clear of the frame.
    const overlay = await eventOverlay(eventId);
    const aspect = overlay && !overlay.full ? closestShape(overlay.box.w, overlay.box.h) : "2:3";
    const framing = overlay && (overlay.cover.top > 0.03 || overlay.cover.bottom > 0.05) ? framingRule(overlay.cover) : "";
    const prompt = `${theme.prompt}\nThere ${peopleCount === 1 ? "is 1 person" : `are ${peopleCount} people`} in the photo.\n${refs.length ? REF_RULES(refs.length) + "\n" : ""}${framing ? framing + "\n" : ""}${BASE_RULES}`;

    let resultBuffer;
    if (DEMO_MODE) {
      resultBuffer = await demoTransform(image);
    } else {
      try {
        resultBuffer = await callOpenRouter(image, prompt, useModel, pickedModel ? 170_000 : MAIN_TIMEOUT_MS, refs, aspect);
      } catch (err) {
        // A model picked on purpose for testing gets no backup, so the test shows that model's real result.
        if (pickedModel || !canUseBackup(err)) throw err;
        console.warn(`[generate] ${useModel} failed (${String(err.message).slice(0, 200)}) – trying backup ${FALLBACK_MODEL}`);
        useModel = FALLBACK_MODEL;
        usedFallback = true;
        resultBuffer = await callOpenRouter(image, prompt, useModel, FALLBACK_TIMEOUT_MS, refs, aspect);
      }
    }

    const finalBuffer = await applyFrame(resultBuffer, overlay);
    const id = crypto.randomBytes(6).toString("hex");
    fs.writeFileSync(path.join(PHOTO_DIR, `${id}.jpg`), finalBuffer);
    const seconds = Math.round((Date.now() - started) / 1000);
    fs.writeFileSync(
      path.join(META_DIR, `${id}.json`),
      JSON.stringify({ id, createdAt: new Date().toISOString(), track: 1, eventId, themeId: theme.id, themeName: theme.name, people: peopleCount, refs: refs.length, overlay: overlay ? overlay.file : null, photoBox: overlay && !overlay.full ? overlay.box : null, model: DEMO_MODE ? "demo" : useModel, usedFallback, seconds })
    );

    const base = PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
    const shareUrl = `${base}/p/${id}`;
    const qr = await QRCode.toDataURL(shareUrl, { margin: 1, width: 400 });

    console.log(`[generate] model=${DEMO_MODE ? "demo" : useModel}${usedFallback ? " (backup)" : ""} theme=${theme.id} people=${peopleCount} id=${id} ${((Date.now() - started) / 1000).toFixed(1)}s`);
    res.json({ id, model: DEMO_MODE ? null : useModel, usedFallback, imageUrl: `/photos/${id}.jpg`, shareUrl, qr, seconds });
  } catch (err) {
    console.error("[generate] failed:", err.message);
    res.status(500).json({ error: friendlyError(err), detail: String(err.message).slice(0, 500) });
  }
});

// Guest download page (what the QR code opens on their phone)
// What a guest sees on their link after the photo was removed
// Guests who removed their photo by mistake: WhatsApp the admin (message already has the photo code) or visit the printing station.
const ADMIN_WHATSAPP = "601154237298"; // shown as +60 11-5423 7298
const photoCode = (id) => String(id).slice(0, 6);
// Pre-filled message: event name + date + photo code, so the admin finds it fast in the Archive.
const whatsappLink = (id, ev) =>
  `https://wa.me/${ADMIN_WHATSAPP}?text=${encodeURIComponent(
    [
      "Hi Cetak Cetak Photobooth, I removed my AI photo by mistake. Can you bring it back?",
      "",
      ev ? `Event: ${ev.name}` : "",
      ev ? `Date: ${ev.day} (${ev.time})` : "",
      `Photo code: ${photoCode(id)}`,
    ]
      .filter((l, i) => l || i === 1)
      .join("\n")
  )}`;
// The event a photo belongs to: name, "Tue, 8 Dec 2026", "8:00 pm – 11:00 pm", and whether the booth is still running.
const MY_TZ = "Asia/Kuala_Lumpur";
function photoEvent(meta) {
  const e = meta && meta.eventId && loadEvents().find((x) => x.id === meta.eventId);
  if (!e) return null;
  const { start, end } = eventTimes(e);
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: MY_TZ, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(start);
  const t = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: MY_TZ, hour: "numeric", minute: "2-digit", hour12: true }).format(ms);
  return { name: e.name, day, time: `${t(start)} – ${t(end)}`, endTime: t(end), endMs: end, location: e.location || "", open: Date.now() < end };
}
// ---------- Guest "photo removed" design (Draft A "Clean & elegant", chosen by Shaf 9 Dec 2026) ----------
// White card, thin rainbow line on top (the logo's dot colours), colour only in small accents.
const BRAND = { red: "#ff0012", yellow: "#ffc900", green: "#3eb607", blue: "#0080ff", purple: "#b600ff", booth: "#c83935" };
const gIcon = (d, size = 17) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const GICON = {
  cal: gIcon(`<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>`),
  clock: gIcon(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`),
  pin: gIcon(`<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>`),
  chat: gIcon(`<path d="M4 20l1.3-3.9A8 8 0 1 1 8 19.2z"/>`, 20),
  check: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path pathLength="1" d="m5 12.5 4.5 4.5L19 7.5"/></svg>`,
};
const rainbowDots = () =>
  `<div class="rd" aria-hidden="true">${[BRAND.red, BRAND.red, BRAND.yellow, BRAND.yellow, BRAND.green, BRAND.green, BRAND.blue, BRAND.blue, BRAND.purple, BRAND.purple].map((c) => `<i style="background:${c}"></i>`).join("")}</div>`;
const phoneB = `<b style="white-space:nowrap">+60 11-5423 7298</b>`;

// Event details: name, date, time, place
const eventBox = (ev) =>
  ev
    ? `<div class="ev"><b>${escapeHtml(ev.name)}</b><div><span style="color:${BRAND.blue}">${GICON.cal}</span>${escapeHtml(ev.day)}</div>
<div><span style="color:${BRAND.purple}">${GICON.clock}</span>${escapeHtml(ev.time)}</div>${ev.location ? `<div><span style="color:${BRAND.booth}">${GICON.pin}</span>${escapeHtml(ev.location)}</div>` : ""}</div>`
    : "";

// "Removed it by mistake?" – while the event is on: printing station or WhatsApp. After it ends: WhatsApp only.
// Undo box: until = ISO time it's deleted forever (or "__UNTIL__", filled in by the page after the guest presses Request deletion).
const undoBox = (id, until) => `<div class="ub" data-id="${id}" data-until="${until ? escapeHtml(String(until)) : ""}">
<div class="ulive"><p class="help">Tap <b>Undo</b> to bring it back.<br>After 24 hours, it will be deleted forever.</p>
<span class="udn"></span>
<button class="undo" type="button"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg> Undo – bring my photo back</button>
<p class="uerr" hidden></p></div>
<p class="help ugone" hidden><b>This photo has been deleted forever.</b><br>Sorry, it can no longer be restored.</p></div>`;
// Animated hourglass for the countdown pills: sand runs down, then the glass flips over. Pure SVG + CSS (nothing to download).
const HG_PATH = "M5 3h10c0 5-4.2 7-4.2 9s4.2 4 4.2 9H5c0-5 4.2-7 4.2-9S5 8 5 3z";
const HOURGLASS = `<svg class="hg" viewBox="0 0 20 24" width="17" height="20" aria-hidden="true"><clipPath id="hgc"><path d="${HG_PATH}"/></clipPath><g clip-path="url(#hgc)"><rect class="st" x="4" y="3" width="12" height="9.2" fill="#e8a317"/><rect class="sb" x="4" y="12" width="12" height="9.2" fill="#e8a317"/><rect class="ss" x="9.4" y="11" width="1.2" height="10.5" fill="#e8a317"/></g><path d="${HG_PATH}" fill="rgba(255,255,255,.5)" fill-opacity="0" stroke="#7a5230" stroke-width="1.3" stroke-linejoin="round"/><path d="M3 2.2h14M3 21.8h14" stroke="#5b3a1e" stroke-width="2.2" stroke-linecap="round"/></svg>`;
const HG_CSS = `
.cdn,.ub .udn{display:flex!important;align-items:center;gap:7px}
.hg{flex:none;display:block;overflow:visible;animation:hgflip 2.4s infinite;transform-origin:50% 50%}
.hg .st,.hg .sb{transform-box:fill-box;transform-origin:50% 100%}
.hg .st{animation:hgtop 2.4s linear infinite}
.hg .sb{animation:hgbot 2.4s linear infinite}
.hg .ss{animation:hgstream 2.4s linear infinite}
@keyframes hgtop{0%{transform:scaleY(1)}75%,100%{transform:scaleY(0)}}
@keyframes hgbot{0%{transform:scaleY(0)}75%,100%{transform:scaleY(1)}}
@keyframes hgstream{0%,72%{opacity:1}74%,100%{opacity:0}}
@keyframes hgflip{0%,78%{transform:rotate(0)}78%{animation-timing-function:cubic-bezier(.5,0,.3,1.25)}100%{transform:rotate(180deg)}}
@media (prefers-reduced-motion:reduce){.hg,.hg *{animation:none!important}.hg .sb{transform:scaleY(.5)}.hg .st{transform:scaleY(.5)}}`;
const UNDO_CSS = `${HG_CSS}
.ub .udn{display:block;width:max-content;margin:12px auto 0;padding:8px 16px;border-radius:999px;background:#fff6d6;color:#1d1b1c;font-size:14px;font-weight:600}
.ub .udn b{font-variant-numeric:tabular-nums;color:${BRAND.booth}}
.undo{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;margin:14px 0 0;padding:13px;border:0;border-radius:999px;background:#1d1b1c;color:#fff;font:700 15px "Montserrat",system-ui,sans-serif;cursor:pointer}
.undo:disabled{opacity:.6}
.uerr{color:${BRAND.booth};font-size:13px;font-weight:600;margin:8px 0 0}
.mk .need{margin-top:22px;padding-top:18px;border-top:1px solid #eee}`;
const UNDO_JS = `<script>
(function(){
  var HG = ${JSON.stringify(HOURGLASS)};
  var p = function(n){ return (n < 10 ? '0' : '') + n; };
  function tick(){
    document.querySelectorAll('.ub').forEach(function(ub){
      var until = Date.parse(ub.dataset.until); if (!until) return;
      var left = until - Date.now();
      if (left <= 0){ ub.querySelector('.ulive').hidden = true; ub.querySelector('.ugone').hidden = false; return; }
      var s = Math.floor(left / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
      var u = ub.querySelector('.udn'); if (!u.firstChild) u.innerHTML = HG + '<span class="t"></span>';
      u.lastChild.innerHTML = 'Deleted forever in <b>' + (h ? h + 'h ' + p(m) + 'm ' + p(sec) + 's' : m ? m + 'm ' + p(sec) + 's' : sec + 's') + '</b>';
    });
  }
  tick(); setInterval(tick, 1000);
  document.addEventListener('click', async function(e){
    var b = e.target.closest('.undo'); if (!b) return;
    var ub = b.closest('.ub'), err = ub.querySelector('.uerr');
    b.disabled = true; b.lastChild.textContent = ' Bringing it back…'; err.hidden = true;
    try {
      var r = await fetch('/api/photos/' + ub.dataset.id + '/undo-delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      var d = await r.json().catch(function(){ return {}; });
      if (!r.ok) throw new Error(d.error || 'Something went wrong. Please try again.');
      location.replace('/p/' + ub.dataset.id + '?back=' + Date.now());
    } catch (x) { b.disabled = false; b.lastChild.textContent = ' Undo – bring my photo back'; err.textContent = x.message; err.hidden = false; }
  });
})();
</script>`;
const mistakeHelp = (id, ev, until) => {
  // Both texts are on the page; the countdown script swaps to "ended" when the time runs out.
  const ended = ev ? `<span class="ended"><b>The event ended at ${escapeHtml(ev.endTime)}.</b><br>Please WhatsApp our Admin.</span>` : "";
  const how = ev
    ? `<span class="live"${ev.open ? "" : " hidden"}>Our crew at the printing station can help until <b>${escapeHtml(ev.endTime)}</b>.
<span class="cdn" data-end="${ev.endMs}"></span>Or WhatsApp our Admin.</span>${ev.open ? ended.replace('class="ended"', 'class="ended" hidden') : ended}`
    : `Please WhatsApp our Admin, or visit our printing station if the booth is still running.`;
  return `<div class="mk"><h3>Removed it by mistake?</h3>${undoBox(id, until)}
<div class="need"><h3 style="margin-top:0">Need help?</h3><p class="help">${how}</p></div>
<a class="wa" href="${whatsappLink(id, ev)}" target="_blank" rel="noopener">${GICON.chat} WhatsApp our Admin</a>
<div class="code">${phoneB.replace('<b ', '<span ').replace('</b>', '</span>')} · Photo code <b>${photoCode(id)}</b></div></div>`;
};
const MISTAKE_CSS = `
.mk h3{font-size:15px;font-weight:700;margin:20px 0 6px;color:#1d1b1c}
.mk .help{font-size:14px;color:#4a4749;line-height:1.55;margin:0}
.mk .help b{color:#1d1b1c}
.wa{display:flex;align-items:center;justify-content:center;gap:8px;margin:16px 0 0;padding:13px;border-radius:999px;background:#25D366;color:#fff!important;font-weight:700;text-decoration:none;font-size:15px}
.wa{animation:breathe 2.6s ease-in-out infinite;will-change:transform}
@keyframes breathe{0%,100%{transform:scale(1);box-shadow:0 4px 12px rgba(37,211,102,.25)}50%{transform:scale(1.035);box-shadow:0 8px 26px rgba(37,211,102,.5)}}
@media (prefers-reduced-motion:reduce){.wa{animation:none}}
.code{margin-top:14px;font-size:13px;color:#8a8789}.code b{color:#1d1b1c;letter-spacing:.08em}
.ev{margin:20px 0 0;padding:16px 0;border-top:1px solid #eee;border-bottom:1px solid #eee}
.ev b{display:block;font-size:16px;margin-bottom:8px;color:#1d1b1c}
.ev div{display:flex;align-items:center;justify-content:center;gap:7px;font-size:14px;color:#4a4749;margin-top:4px}
.ev svg{display:block}
.rd{display:flex;gap:6px;justify-content:center}.rd i{width:7px;height:7px;border-radius:50%;display:block}
.cdn{display:block;width:max-content;margin:10px auto;padding:8px 16px;border-radius:999px;background:#fff6d6;color:#1d1b1c;font-size:14px;font-weight:600}
.cdn b{font-variant-numeric:tabular-nums;color:${BRAND.booth}}
[hidden]{display:none!important}${UNDO_CSS}`;
// Ticks every second: "Closes in 1h 23m 45s". When it reaches 0, shows "The event has ended".
const COUNTDOWN_JS = `<script>
var HG = ${JSON.stringify(HOURGLASS)};
setInterval(function tick(){
  document.querySelectorAll('.cdn').forEach(function(el){
    var left = +el.dataset.end - Date.now(), help = el.closest('.help');
    if (left <= 0){ var l = help.querySelector('.live'), e = help.querySelector('.ended'); if (l) l.hidden = true; if (e) e.hidden = false; return; }
    var s = Math.floor(left / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60, p = function(n){ return (n < 10 ? '0' : '') + n; };
    if (!el.firstChild) el.innerHTML = HG + '<span class="t"></span>';
    el.lastChild.innerHTML = 'Closes in <b>' + (h >= 24 ? Math.floor(h / 24) + 'd ' + (h % 24) + 'h ' + p(m) + 'm' : h ? h + 'h ' + p(m) + 'm ' + p(sec) + 's' : m ? m + 'm ' + p(sec) + 's' : sec + 's') + '</b>';
  });
  return tick;
}(), 1000);
</script>`;

function removedPage(id, byGuest, ev, until, gone = false) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>Photo removed · Cetak Cetak Photobooth</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:#E7E6E7;color:#1d1b1c;font-family:"Montserrat",system-ui,sans-serif;text-align:center}
.card{position:relative;width:100%;max-width:420px;background:#fff;border-radius:22px;padding:30px 24px 24px;box-shadow:0 12px 36px rgba(0,0,0,.08);overflow:hidden}
.card:before{content:"";position:absolute;left:0;right:0;top:0;height:5px;background:linear-gradient(90deg,${BRAND.red},${BRAND.yellow},${BRAND.green},${BRAND.blue},${BRAND.purple})}
.logo{width:84px;display:block;margin:0 auto}
.ok{width:46px;height:46px;border-radius:50%;background:${BRAND.green};color:#fff;display:flex;align-items:center;justify-content:center;margin:20px auto 12px}
/* Tick loop (3.2s): rises up + pops in, tick draws, holds, fades out, repeats */
.ok{animation:tickrise 3.2s ease-in-out infinite;will-change:transform,opacity}
.ok path{stroke-dasharray:1;stroke-dashoffset:1;animation:tickdraw 3.2s infinite}
@keyframes tickrise{
  0%{opacity:0;transform:translateY(16px) scale(.6)}
  12%{opacity:1;transform:translateY(-3px) scale(1.06);animation-timing-function:ease-out}
  18%{opacity:1;transform:translateY(0) scale(1)}
  86%{opacity:1;transform:translateY(0) scale(1)}
  100%{opacity:0;transform:translateY(-6px) scale(.95)}}
@keyframes tickdraw{
  0%,14%{stroke-dashoffset:1;animation-timing-function:cubic-bezier(.65,0,.35,1)}
  26%,100%{stroke-dashoffset:0}}
@media (prefers-reduced-motion:reduce){.ok,.ok path{animation:none;stroke-dashoffset:0}}
h1{font-size:22px;font-weight:700;line-height:1.3;margin:0}
.sub{color:#6d6a6c;font-size:14px;margin:8px 0 0}
.foot{margin-top:22px}.foot p{font-size:12px;color:#8a8789;margin:10px 0 0}
${MISTAKE_CSS}
</style></head><body><main class="card">
<img class="logo" src="/logo-day.png" alt="Cetak Cetak Photobooth">
${gone ? "<div style=\"height:18px\"></div>" : `<div class="ok">${GICON.check}</div>`}
<h1>${gone ? "This photo is no longer available" : byGuest ? "We've removed your photo, as you requested" : "This photo has been removed"}</h1>
<p class="sub">${gone ? "It may have been deleted forever after a deletion request." : "It's no longer in the event album."}</p>
${eventBox(ev)}
${
  byGuest
    ? mistakeHelp(id, ev, until)
    : `<div class="mk"><h3>Questions?</h3><p class="help">Please WhatsApp our Admin.</p><a class="wa" href="${whatsappLink(id, ev)}" target="_blank" rel="noopener">${GICON.chat} WhatsApp our Admin</a><div class="code"><span style="white-space:nowrap">+60 11-5423 7298</span> · Photo code <b>${photoCode(id)}</b></div></div>`
}
<div class="foot">${rainbowDots()}<p>Cetak Cetak Photobooth · <a href="https://cetakcetakphotobooth.com" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline;text-underline-offset:2px">cetakcetakphotobooth.com</a></p></div>
</main>${COUNTDOWN_JS}${UNDO_JS}</body></html>`;
}

app.get("/p/:id", (req, res) => {
  const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
  if (!fs.existsSync(path.join(PHOTO_DIR, `${id}.jpg`))) {
    // Removed (guest asked, or staff deleted) – it's in the archive, so say so kindly.
    if (id && fs.existsSync(path.join(DELETED_DIR, `${id}.jpg`))) {
      let meta = {};
      try {
        meta = JSON.parse(fs.readFileSync(path.join(DELETED_DIR, `${id}.json`), "utf8"));
      } catch {}
      res.set("Cache-Control", "no-store");
      return res.status(410).send(removedPage(id, meta.archivedReason !== "staff", photoEvent(meta), meta.foreverAt));
    }
    res.set("Cache-Control", "no-store");
    return res.status(404).send(removedPage(id, false, null, null, true));
  }
  let albumLink = "";
  let deleteRequested = false;
  let photoEv = null;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(META_DIR, `${id}.json`), "utf8"));
    photoEv = photoEvent(meta);
    deleteRequested = !!meta.deleteRequestedAt;
    const ev = meta.eventId && loadEvents().find((e) => e.id === meta.eventId && e.albumOn);
    if (ev && !deleteRequested) albumLink = `<a class="btn line" href="/album/${ev.albumToken}">${gIcon(`<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>`, 18)} See all event photos</a>`;
  } catch {} // older photos have no details file
  res.set("Cache-Control", "no-store");
  res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>Your AI Portrait · Cetak Cetak Photobooth</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}
/* "Gallery print" design (picked by Shaf 9 Dec 2026): warm off-white page, photo mounted like a framed print */
body{margin:0;background:#f6f3ee;color:#1d1b1c;font-family:"Montserrat",system-ui,sans-serif;text-align:center;padding:26px 22px 20px}
main{max-width:480px;margin:0 auto}
.logo{width:76px;height:auto;display:block;margin:0 auto}
.eyebrow{font-size:11px;letter-spacing:.28em;font-weight:700;color:${BRAND.booth};margin:18px 0 6px}
h1{font-size:24px;font-weight:700;line-height:1.25;margin:0}
.meta{font-size:13px;color:#7a7678;margin:6px 0 20px}
.mount{background:#fff;padding:10px;border-radius:6px;box-shadow:0 1px 2px rgba(0,0,0,.06),0 18px 40px rgba(80,60,40,.16)}
.photo{display:block;width:100%;border-radius:2px}
.btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;margin:22px 0 0;padding:15px 24px;background:#1d1b1c;color:#fff;border:0;border-radius:999px;text-decoration:none;font:700 16px "Montserrat",sans-serif;cursor:pointer}
.btn.line{background:transparent;color:#1d1b1c;border:1.5px solid #1d1b1c;margin-top:10px;font-size:15px}
.tip{color:#8a8789;font-size:12.5px;margin:12px 0 0}
.privacy{margin:26px 0 0;padding:20px 0 0;border-top:1px solid #e6e0d8}
.privacy h3{font-size:15px;font-weight:700;margin:0 0 6px;display:flex;align-items:center;justify-content:center;gap:7px}
.privacy h3 svg{color:${BRAND.green}}
.privacy p{margin:0;line-height:1.55;color:#5a5759;font-size:13.5px}
.privacy .done{color:#2f7a4a;font-weight:700}
.reqbtn{margin-top:12px;background:none;border:1.5px solid #cfcdcf;border-radius:999px;padding:10px 22px;font:600 14px "Montserrat",sans-serif;color:#1d1b1c;cursor:pointer}
.foot{margin-top:26px}.foot p{font-size:12px;color:#8a8789;margin:10px 0 0}
${MISTAKE_CSS}
.mk h3{display:block}
#ask{position:fixed;inset:0;background:rgba(29,27,28,.45);display:none;align-items:center;justify-content:center;padding:20px;z-index:10}
#ask.on{display:flex}
#ask .box{background:#fff;border-radius:20px;max-width:400px;width:100%;padding:24px;text-align:left;box-shadow:0 20px 60px rgba(0,0,0,.25)}
#ask h3{font-size:20px;font-weight:700;margin:0 0 8px}
#ask p{color:#4a4749;font-size:15px;line-height:1.5;margin:0}
#ask .row{display:flex;flex-direction:column-reverse;gap:10px;margin-top:20px}
#ask .btn{margin:0;padding:13px 22px;font-size:15px}
#ask .btn.ghost{background:transparent;color:#1d1b1c;border:1.5px solid #1d1b1c}
#ask .red{background:#a1342d}</style></head><body><main>
<img class="logo" src="/logo-day.png" alt="Cetak Cetak Photobooth">
${photoEv
    ? `<div class="eyebrow">YOUR AI PORTRAIT</div><h1>${escapeHtml(photoEv.name)}</h1><div class="meta">${escapeHtml(photoEv.day)}${photoEv.location ? ` · ${escapeHtml(photoEv.location)}` : ""}</div>`
    : `<h1 style="margin-top:18px">Your AI Portrait</h1><div class="meta"></div>`}
<div class="mount"><img class="photo" src="/photos/${id}.jpg" alt="Your photo"></div>
<a class="btn" id="dlBtn" href="/photos/${id}.jpg" download="cetakcetak-${id}.jpg">${gIcon(`<path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5"/><path d="M5 19h14"/>`, 19)} Download photo</a>${albumLink}
<p class="tip">iPhone: press and hold the photo, then tap "Save to Photos".</p>
<div class="privacy" id="privacy">${
    deleteRequested
      ? `<h3>Deletion requested ✓</h3><p class="done">This photo has been removed.</p>`
      : `<h3>${gIcon(`<path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6z"/><path d="m9 12 2 2 4-4"/>`, 17)} Your privacy matters to us</h3><p>After you've downloaded your photo, you can ask us to delete it. Tap <b>Request deletion</b> and it will be removed from the event album straight away.</p>
<button class="reqbtn" id="reqBtn" type="button">Request deletion</button>`
  }</div>
<div class="foot">${rainbowDots()}<p>Cetak Cetak Photobooth · <a href="https://cetakcetakphotobooth.com" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline;text-underline-offset:2px">cetakcetakphotobooth.com</a></p></div>
</main>
<div id="ask" role="alertdialog" aria-modal="true"><div class="box"><h3>Request deletion?</h3>
<p>Please make sure you've downloaded your photo first. It will be removed from the event album right away.</p>
<div class="row"><button class="btn ghost" id="no" type="button">Cancel</button><button class="btn red" id="yes" type="button">Yes, request deletion</button></div></div></div>
<script>
// Tells the dashboard this page was opened / Download was pressed. Skipped when staff open it (?staff=1).
(function(){
  if (new URLSearchParams(location.search).has('staff')) return;
  const note = (what) => fetch('/api/photos/${id}/seen', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ what }) }).catch(() => {});
  note('open');
  document.getElementById('dlBtn').addEventListener('click', () => note('download'));
})();
const ask = document.getElementById('ask'), btn = document.getElementById('reqBtn');
if (btn) btn.onclick = () => ask.classList.add('on');
document.getElementById('no').onclick = () => ask.classList.remove('on');
ask.onclick = (e) => { if (e.target === ask) ask.classList.remove('on'); };
document.getElementById('yes').onclick = async () => {
  const yes = document.getElementById('yes'); yes.disabled = true; yes.textContent = 'Sending…';
  try{
    const r = await fetch('/api/photos/${id}/request-delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!r.ok) throw new Error();
    const d = await r.json().catch(() => ({}));
    ask.classList.remove('on');
    document.getElementById('privacy').innerHTML = ${JSON.stringify(`<h3>Photo removed ✓</h3><p class="done">We've removed your photo, as you requested.</p>${mistakeHelp(id, photoEv, "__UNTIL__")}`).replace(/</g, "\\u003c")}.replace('__UNTIL__', d.until || new Date(Date.now() + 864e5).toISOString());
    document.querySelectorAll('a.btn.line').forEach(a => a.remove()); // album link
  }catch(e){ yes.disabled = false; yes.textContent = 'Try again'; }
};
</script>${COUNTDOWN_JS}${UNDO_JS}</body></html>`);
});

// ---------- Staff dashboard (/admin) – see admin.js ----------
mountAdmin(app, { adminPassword: ADMIN_PASSWORD, adminUser: ADMIN_USER, baseRules: BASE_RULES, publicUrl: PUBLIC_URL });

// An event's own booth link: ai.cetakcetakphotobooth.com/MAS27 → the booth, fixed to that event.
app.get("/:code", (req, res, next) => {
  const code = cleanCode(req.params.code);
  if (!CODE_RE.test(code) || RESERVED_CODES.has(code) || code !== req.params.code.toUpperCase()) return next();
  if (!boothUnlocked(req)) return res.redirect(302, MAIN_SITE);
  if (!eventByCode(code)) return res.status(404).send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><body style="font-family:Montserrat,sans-serif;background:#E7E6E7;text-align:center;padding:60px 20px"><h2>No event with code ${escapeHtml(code)}</h2><p>Check the booth link in the dashboard (Events → the event → Booth).</p></body>`);
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ---------- AI call ----------
// Worth trying the backup model? Not for key or credit problems (the backup would fail the same way).
function canUseBackup(err) {
  if (!FALLBACK_MODEL || FALLBACK_MODEL === "none" || FALLBACK_MODEL === OPENROUTER_MODEL) return false;
  if ([401, 402, 403].includes(err.status)) return false;
  return true; // model refused / returned no image, too slow, overloaded (429), provider down (5xx), network blip
}

// Added to the prompt when a look has reference pictures: copy the style, never the people in them.
const REF_RULES = (n) => `REFERENCE PICTURES: after the guests' photo there ${n === 1 ? "is 1 reference picture" : `are ${n} reference pictures`}. Use them ONLY as a style guide for the outfit, colours, fabrics, setting, decor, lighting and mood. Never copy any face, person, body or text from them and never add their people to the result. The only people in the final image are the guests from the FIRST photo, with their faces unchanged.`;

// Added to the prompt when the event's frame covers part of the picture (e.g. a title banner on top).
function framingRule(cover) {
  const top = Math.ceil(cover.top * 100) + 9; // the AI places heads a few % higher than asked, so ask for extra space
  const bottom = Math.ceil(cover.bottom * 100) + 3;
  // Never mention a frame, border or print here: the AI then paints its own gold bars and lines.
  return `COMPOSITION: one continuous full-bleed photograph. The real scene (sky, buildings, walls, floor, flowers, fabric…) carries on naturally to all four edges. HEADROOM (important): place the people lower in the picture, at the same size; it is fine if their legs or feet are cut off at the bottom edge. The highest point of the tallest person (top of the hair, hijab or headwear) sits about ${top}% of the way down from the top edge, never higher. Everything above that is open background scenery only.${bottom > 5 ? ` The bottom ${bottom}% shows only clothing or floor, with no faces or hands.` : ""}`;
}

async function callOpenRouter(imageDataUrl, prompt, model = OPENROUTER_MODEL, timeoutMs = 170_000, refs = [], aspect = "2:3") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "X-Title": "Cetak Cetak Photobooth AI Booth",
      },
      body: JSON.stringify({
        model,
        modalities: ["image", "text"],
        image_config: { aspect_ratio: aspect },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: imageDataUrl } },
              ...(refs.length ? [{ type: "text", text: "Reference pictures (style only, not the guests):" }, ...refs.map((url) => ({ type: "image_url", image_url: { url } }))] : []),
            ],
          },
        ],
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = data?.error?.message || `HTTP ${r.status}`;
      const e = new Error(msg);
      e.status = r.status;
      throw e;
    }
    const url = extractImageUrl(data);
    if (!url) {
      const choice = data?.choices?.[0];
      const text = choice?.message?.content;
      const why = [
        `finish=${choice?.finish_reason ?? choice?.native_finish_reason ?? "?"}`,
        choice?.error ? `error=${JSON.stringify(choice.error).slice(0, 300)}` : "",
        data?.provider ? `provider=${data.provider}` : "",
        choice?.message?.refusal ? `refusal=${String(choice.message.refusal).slice(0, 200)}` : "",
        typeof text === "string" && text ? `text=${text.slice(0, 300)}` : "",
        !choice ? `raw=${JSON.stringify(data).slice(0, 300)}` : "",
      ].filter(Boolean).join(" | ");
      throw new Error(`Model returned no image: ${why}`);
    }
    return await urlToBuffer(url);
  } finally {
    clearTimeout(timer);
  }
}

function extractImageUrl(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return null;
  const img = msg.images?.[0];
  if (img) return img.image_url?.url || img.url || null;
  if (Array.isArray(msg.content)) {
    const part = msg.content.find((p) => p.type === "image_url" || p.type === "output_image");
    if (part) return part.image_url?.url || part.image_url || part.url || null;
  }
  return null;
}

async function urlToBuffer(url) {
  if (url.startsWith("data:")) return Buffer.from(url.split(",")[1], "base64");
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Could not download generated image (HTTP ${r.status})`);
  return Buffer.from(await r.arrayBuffer());
}

// ---------- Image helpers ----------
// At most 2 photos are processed at the same moment; others wait a second or two.
let imageJobs = 0;
const imageQueue = [];
async function limitImageWork(fn) {
  if (imageJobs >= 2) await new Promise((r) => imageQueue.push(r));
  imageJobs++;
  try {
    return await fn();
  } finally {
    imageJobs--;
    imageQueue.shift()?.();
  }
}

// Photo → 1200x1800 (4x6 inch at 300 dpi) JPG, with the event's overlay on top (else the old global frame.png, if any).
// "Fit inside the window": the photo fills only the frame's see-through window (a soft blurred copy fills behind it).
async function applyFrame(buffer, overlay = null) {
  return limitImageWork(() => applyFrameNow(buffer, overlay));
}
async function applyFrameNow(buffer, overlay) {
  if (overlay && (!overlay.full || overlay.front)) {
    // Staff's photo box: photo cropped to the box, rotated, placed on a blurred copy of itself (so no white gaps
    // where the frame's window is bigger than the box), frame behind or in front.
    const { x, y, w, h, r } = overlay.box;
    buffer = await cutPlainBands(await cutWhiteBands(buffer));
    let photo = await sharp(buffer).rotate().resize(w, h, { fit: "cover" }).png().toBuffer();
    if (r) photo = await sharp(photo).rotate(r, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    const m = await sharp(photo).metadata();
    const layer = await onCanvas(photo, m.width, m.height, Math.round(x + w / 2 - m.width / 2), Math.round(y + h / 2 - m.height / 2));
    const frame = await sharp(overlay.path).resize(1200, 1800, { fit: "fill" }).png().toBuffer();
    const layers = overlay.front ? [{ input: frame }, { input: layer }] : [{ input: layer }, { input: frame }];
    const back = await sharp(buffer).rotate().resize(1200, 1800, { fit: "cover" }).blur(30).png().toBuffer();
    return sharp(back).composite(layers).jpeg({ quality: 92 }).toBuffer();
  }
  let img = sharp(buffer).rotate().resize({ width: 1200, height: 1800, fit: "cover" });
  const framePath = overlay?.path || (fs.existsSync(FRAME_PATH) ? FRAME_PATH : null);
  if (framePath) {
    const frame = await sharp(framePath).resize(1200, 1800, { fit: "fill" }).png().toBuffer();
    img = sharp(await img.png().toBuffer()).composite([{ input: frame }]);
  }
  return img.jpeg({ quality: 92 }).toBuffer();
}

// Safety net: if the AI left a blank white band along an edge (it sometimes does when told the frame covers part
// of the picture), cut it off so the photo still fills its box. Only plain white bands up to 35% of a side are cut.
async function cutWhiteBands(buffer) {
  try {
    const src = await sharp(buffer).rotate().toBuffer({ resolveWithObject: true });
    const { data, info } = await sharp(src.data).trim({ background: "#ffffff", threshold: 12 }).toBuffer({ resolveWithObject: true });
    const W = src.info.width, H = src.info.height;
    const left = -(info.trimOffsetLeft || 0), top = -(info.trimOffsetTop || 0);
    const right = W - left - info.width, bottom = H - top - info.height;
    const cut = [left / W, right / W, top / H, bottom / H];
    if (cut.every((c) => c < 0.01) || cut.some((c) => c > 0.35)) return src.data; // nothing to cut, or not a band
    console.log(`[frame] cut white bands from the AI picture (l ${left}, r ${right}, t ${top}, b ${bottom} px)`);
    return data;
  } catch {
    return buffer;
  }
}

// Same safety net for bars of any colour (gold, black…). A bar = the lines from the edge inwards all look the same,
// then nearly the whole width changes at one straight line. Only bars up to 15% of a side are cut.
async function cutPlainBands(buffer) {
  try {
    const W = 300, H = 450;
    const { data: px } = await sharp(buffer).rotate().removeAlpha().toColourspace("srgb").resize(W, H, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
    const diff = (a, b) => Math.max(Math.abs(px[a] - px[b]), Math.abs(px[a + 1] - px[b + 1]), Math.abs(px[a + 2] - px[b + 2]));
    const band = (depth, len, at) => {
      let bar = 0;
      for (let b = 3; b <= depth * 0.15; b++) {
        let wobble = 0, steps = 0;
        for (let i = 0; i < len; i++) {
          wobble += diff(at(b - 1, i), at(0, i));
          if (diff(at(b + 2, i), at(b - 1, i)) > 28) steps++;
        }
        if (wobble / len > 12) break; // not a plain bar
        if (steps / len >= 0.85) { bar = (b + 2) / depth; break; }
      }
      // A painted picture frame (moulding): every line from the edge inwards is one even colour along its length,
      // even if the lines differ from each other. It ends where the lines turn into real scenery.
      const from = Math.round(len * 0.2), to = Math.round(len * 0.8);
      const uneven = (d) => {
        let sum = 0;
        for (let i = from; i < to; i++) sum += diff(at(d, i), at(d, from + ((i - from + ((to - from) >> 1)) % (to - from))));
        return sum / (to - from);
      };
      let n = 0, changes = 0;
      while (n < depth * 0.15 && (uneven(n) < 26 || (n > 2 && uneven(n + 1) < 26))) { // one odd line inside the moulding is fine
        if (n && diff(at(n, len >> 1), at(n - 1, len >> 1)) > 25) changes++;
        n++;
      }
      // Needs clear mouldings (light/dark lines), so plain skies, walls and dark backgrounds are never cut.
      if (n >= 5 && n < depth * 0.15 && changes >= 2) return Math.max(bar, (n + 1) / depth);
      return bar;
    };
    const at = (x, y) => (y * W + x) * 3;
    const top = band(H, W, (d, i) => at(i, d)), bottom = band(H, W, (d, i) => at(i, H - 1 - d));
    const left = band(W, H, (d, i) => at(d, i)), right = band(W, H, (d, i) => at(W - 1 - d, i));
    if (!top && !bottom && !left && !right) return buffer;
    const src = await sharp(buffer).rotate().toBuffer({ resolveWithObject: true });
    const w = src.info.width, h = src.info.height;
    const x = Math.ceil(left * w), y = Math.ceil(top * h);
    console.log(`[frame] cut plain bars from the AI picture (l ${Math.round(left * 100)}%, r ${Math.round(right * 100)}%, t ${Math.round(top * 100)}%, b ${Math.round(bottom * 100)}%)`);
    const kept = await sharp(src.data).extract({ left: x, top: y, width: w - x - Math.ceil(right * w), height: h - y - Math.ceil(bottom * h) }).png().toBuffer();
    if (!y) return kept;
    // Top bar: fill it with soft, blurred background instead of only cutting, so the photo isn't zoomed and heads stay
    // clear of the event's frame.
    const kw = (await sharp(kept).metadata()).width;
    const strip = await sharp(kept).extract({ left: 0, top: 0, width: kw, height: y }).flip().blur(Math.max(4, y / 3)).png().toBuffer();
    return await sharp(kept).extend({ top: y, background: "#000" }).composite([{ input: strip, left: 0, top: 0 }]).png().toBuffer();
  } catch {
    return buffer;
  }
}

// Put an image at (left, top) on a see-through 1200x1800 layer, cutting off whatever hangs outside the print.
async function onCanvas(img, pw, ph, left, top) {
  const sx = Math.max(0, -left), sy = Math.max(0, -top);
  const ex = Math.min(pw, 1200 - left), ey = Math.min(ph, 1800 - top);
  const base = sharp({ create: { width: 1200, height: 1800, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } });
  if (ex <= sx || ey <= sy) return base.png().toBuffer();
  const part = await sharp(img).extract({ left: sx, top: sy, width: ex - sx, height: ey - sy }).png().toBuffer();
  return base.composite([{ input: part, left: left + sx, top: top + sy }]).png().toBuffer();
}

// Demo mode: no API key yet, so we fake a "transformation" to test the whole flow.
async function demoTransform(imageDataUrl) {
  await new Promise((r) => setTimeout(r, 2500)); // pretend the AI is thinking
  return limitImageWork(() => demoTransformNow(imageDataUrl));
}
async function demoTransformNow(imageDataUrl) {
  const input = Buffer.from(imageDataUrl.split(",")[1], "base64");
  const base = await sharp(input).rotate().resize(1200, 1800, { fit: "cover" }).modulate({ saturation: 0.6 }).tint({ r: 230, g: 190, b: 140 }).png().toBuffer();
  const label = Buffer.from(`<svg width="1200" height="1800"><rect x="0" y="1620" width="1200" height="180" fill="rgba(0,0,0,0.55)"/>
<text x="600" y="1730" font-family="sans-serif" font-size="64" font-weight="700" fill="#fff" text-anchor="middle">DEMO MODE – no AI key yet</text></svg>`);
  return sharp(base).composite([{ input: label }]).jpeg().toBuffer();
}

function friendlyError(err) {
  if (err.name === "AbortError") return "The AI took too long. Please try again.";
  if (err.status === 401 || err.status === 403) return "AI key problem – check the OpenRouter API key.";
  if (err.status === 402) return "AI credits ran out – top up OpenRouter.";
  if (err.status === 429) return "Too many requests – wait a few seconds and try again.";
  if (/no image/i.test(err.message)) return "The AI refused or failed this photo. Please try again or pick another theme.";
  return "Something went wrong. Please try again.";
}

// ---------- Staying up during events ----------
// A stray error must never take the booth down mid-event: log it and keep serving.
process.on("unhandledRejection", (err) => console.error("[unhandledRejection]", err));
process.on("uncaughtException", (err) => {
  // After this kind of error Node may be in a bad state, so log it and exit; Railway restarts us in seconds.
  console.error("[uncaughtException] restarting:", err);
  process.exit(1);
});

const server = app.listen(PORT, () => {
  console.log(`CCPB AI Booth running on port ${PORT} ${DEMO_MODE ? "(DEMO MODE – no OPENROUTER_API_KEY set)" : `(model: ${OPENROUTER_MODEL})`}`);
});
server.requestTimeout = 200_000; // AI can take a while; don't cut guests off early

// When Railway replaces this copy (a deploy or a variable change), let photos that are being
// made right now finish (up to 25s) instead of cutting them off.
process.on("SIGTERM", () => {
  console.log(`[shutdown] Railway asked us to stop; waiting for ${inFlight} photo(s) in progress`);
  server.close(() => process.exit(0));
  const wait = setInterval(() => {
    if (inFlight === 0) process.exit(0);
  }, 250);
  setTimeout(() => process.exit(0), 25_000).unref();
  wait.unref();
});
