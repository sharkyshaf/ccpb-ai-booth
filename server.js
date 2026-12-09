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
import { PHOTO_DIR, META_DIR, ASSET_DIR, DELETED_DIR, loadVisibleThemes, loadEvents, eventTimes, boothEvent, boothCover, boothSettings, eventByCode, CODE_RE, cleanCode, RESERVED_CODES } from "./store.js";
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
- Output a single photorealistic image in portrait orientation.`;


const app = express();
app.set("trust proxy", 1); // Railway sits in front of us: use its https address in QR links, and the real guest IP
app.use(express.json({ limit: "15mb" }));
app.use(express.static(path.join(__dirname, "public")));
app.get("/favicon.ico", (req, res) => res.type("png").sendFile(path.join(__dirname, "public", "favicon-32.png"), { maxAge: "7d" }));
app.use("/photos", express.static(PHOTO_DIR, { maxAge: "7d" }));
app.use("/cover", express.static(ASSET_DIR, { maxAge: "30d", immutable: true })); // event cover photos (new name each upload)

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    version: 36,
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
  const themes = loadVisibleThemes().map(({ id, name, subtitle, maxPeople }) => ({ id, name, subtitle, maxPeople }));
  // ?event=MAS27 when the booth was opened with an event's own link
  const code = String(req.query.event || "");
  const { image, ...coverText } = boothCover(code); // that event's / the live event's cover, or the default one
  const ev = boothEvent(Date.now(), code);
  res.set("Cache-Control", "no-store");
  res.json({
    themes,
    cover: { ...coverText, imageUrl: image ? `/cover/${image}` : null, videoUrl: coverText.video ? `/cover/${coverText.video}` : null },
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
    const prompt = `${theme.prompt}\nThere ${peopleCount === 1 ? "is 1 person" : `are ${peopleCount} people`} in the photo.\n${BASE_RULES}`;

    let resultBuffer;
    if (DEMO_MODE) {
      resultBuffer = await demoTransform(image);
    } else {
      try {
        resultBuffer = await callOpenRouter(image, prompt, useModel, pickedModel ? 170_000 : MAIN_TIMEOUT_MS);
      } catch (err) {
        // A model picked on purpose for testing gets no backup, so the test shows that model's real result.
        if (pickedModel || !canUseBackup(err)) throw err;
        console.warn(`[generate] ${useModel} failed (${String(err.message).slice(0, 200)}) – trying backup ${FALLBACK_MODEL}`);
        useModel = FALLBACK_MODEL;
        usedFallback = true;
        resultBuffer = await callOpenRouter(image, prompt, useModel, FALLBACK_TIMEOUT_MS);
      }
    }

    const finalBuffer = await applyFrame(resultBuffer);
    const id = crypto.randomBytes(6).toString("hex");
    fs.writeFileSync(path.join(PHOTO_DIR, `${id}.jpg`), finalBuffer);
    const seconds = Math.round((Date.now() - started) / 1000);
    fs.writeFileSync(
      path.join(META_DIR, `${id}.json`),
      JSON.stringify({ id, createdAt: new Date().toISOString(), eventId, themeId: theme.id, themeName: theme.name, people: peopleCount, model: DEMO_MODE ? "demo" : useModel, usedFallback, seconds })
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
  return { name: e.name, day, time: `${t(start)} – ${t(end)}`, endTime: t(end), location: e.location || "", open: Date.now() < end };
}
// ---------- Guest "photo removed" design (lively, brand colours from the logo's rainbow dots) ----------
const BRAND = { red: "#ff0012", yellow: "#ffc900", green: "#3eb607", blue: "#0080ff", purple: "#b600ff", booth: "#c83935" };
const gIcon = (d, extra = "") => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${d}</svg>`;
const GICON = {
  cal: gIcon(`<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>`),
  clock: gIcon(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`),
  pin: gIcon(`<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>`),
  printer: gIcon(`<path d="M7 9V3h10v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M7 14h10v7H7z"/>`),
  chat: gIcon(`<path d="M4 20l1.3-3.9A8 8 0 1 1 8 19.2z"/><path d="M9 9.5c.3 2 2.2 4 4.5 4.6l1-1.1 2 .8-.4 1.6c-3.7.2-7.4-3.4-7.3-7.2l1.6-.4.8 2z" fill="currentColor" stroke="none"/>`),
  check: `<svg viewBox="0 0 24 24" width="46" height="46" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`,
};
const rainbowDots = (n = 10) =>
  `<div class="rdots" aria-hidden="true">${Array.from({ length: n }, (_, i) => `<i style="background:${[BRAND.red, BRAND.yellow, BRAND.green, BRAND.blue, BRAND.purple][Math.floor(i / 2) % 5]}"></i>`).join("")}</div>`;
// Confetti in the background: fixed positions so the page looks the same every time.
const CONFETTI = [
  [6, 8, 14, "red", "c"], [88, 6, 10, "blue", "c"], [14, 30, 9, "yellow", "s"], [92, 26, 16, "green", "s"], [4, 58, 12, "purple", "c"],
  [95, 52, 9, "red", "s"], [10, 84, 16, "blue", "s"], [86, 80, 13, "yellow", "c"], [48, 3, 8, "green", "c"], [52, 96, 10, "purple", "s"],
  [26, 94, 9, "red", "c"], [74, 95, 12, "green", "c"], [2, 40, 7, "blue", "c"], [98, 66, 8, "purple", "c"], [70, 4, 11, "yellow", "s"],
];
const confetti = () =>
  `<div class="confetti" aria-hidden="true">${CONFETTI.map(
    ([x, y, s, c, k], i) => `<i class="${k}" style="left:${x}%;top:${y}%;width:${s}px;height:${k === "s" ? Math.round(s * 0.45) : s}px;background:${BRAND[c]};animation-delay:-${(i * 0.7).toFixed(1)}s"></i>`
  ).join("")}</div>`;

// Event "ticket": name, date, time, place
const eventBox = (ev) =>
  ev
    ? `<div class="ticket"><div class="tk-name">${escapeHtml(ev.name)}</div>
<div class="tk-row"><span style="color:${BRAND.blue}">${GICON.cal}</span>${escapeHtml(ev.day)}</div>
<div class="tk-row"><span style="color:${BRAND.purple}">${GICON.clock}</span>${escapeHtml(ev.time)}</div>
${ev.location ? `<div class="tk-row"><span style="color:${BRAND.booth}">${GICON.pin}</span>${escapeHtml(ev.location)}</div>` : ""}</div>`
    : "";

// "Removed it by mistake?" – while the event is on: printing station or WhatsApp. After it ends: WhatsApp only.
const mistakeHelp = (id, ev) => {
  const wa = `<a class="opt opt-wa" href="${whatsappLink(id, ev)}" target="_blank" rel="noopener"><span class="oi">${GICON.chat}</span><span class="ot"><b>WhatsApp our admin</b><small>+60 11-5423 7298 · tap to send</small></span><span class="go">›</span></a>`;
  const station = `<div class="opt opt-st"><span class="oi">${GICON.printer}</span><span class="ot"><b>Visit our printing station</b><small>${
    ev && ev.open ? `Open now until <b>${escapeHtml(ev.endTime)}</b> – show this page to our crew` : "If the booth is still running at your event"
  }</small></span></div>`;
  const closed = ev && !ev.open ? `<p class="closed">The booth has closed – no worries, our admin can still help.</p>` : "";
  return `<div class="mistake"><h3>Oops, removed it by mistake?</h3>${closed}<div class="opts">${ev && !ev.open ? wa : station + wa}</div>
<div class="code">Photo code <b>${photoCode(id)}</b></div></div>`;
};
const MISTAKE_CSS = `
.mistake{margin-top:22px;text-align:center}
.mistake h3{font-size:18px;font-weight:700;margin:0 0 4px;color:#1d1b1c}
.closed{font-size:14px;color:#6d6a6c;margin:2px 0 0}
.opts{display:flex;flex-direction:column;gap:10px;margin-top:14px;text-align:left}
.opt{display:flex;align-items:center;gap:14px;padding:14px 16px;border-radius:16px;text-decoration:none;color:#1d1b1c;border:2px solid transparent}
.opt .oi{flex:none;width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff}
.opt .oi svg{width:22px;height:22px}
.opt .ot{flex:1;display:flex;flex-direction:column;gap:2px}
.opt .ot > b{font-size:15px} .opt small{font-size:13px;color:#5d5a5c;line-height:1.4} .opt small b{color:#1d1b1c}
.opt .go{font-size:28px;font-weight:300;color:#25a244;line-height:1}
.opt-st{background:#fff7d6;border-color:#ffe48a} .opt-st .oi{background:${BRAND.yellow};color:#1d1b1c}
.opt-wa{background:#e7f8ea;border-color:#b6e8bf;transition:transform .15s} .opt-wa .oi{background:#25D366}
.opt-wa:active{transform:scale(.98)}
.code{display:inline-block;margin-top:16px;padding:7px 14px;border:2px dashed #d9c2f5;border-radius:10px;font-size:13px;color:#6d6a6c;background:#faf5ff}
.code b{font-size:15px;letter-spacing:.12em;color:${BRAND.purple};margin-left:4px}
.ticket{position:relative;margin:18px auto 0;max-width:320px;padding:14px 18px 14px 22px;border-radius:14px;background:#fff;border:2px dashed #d3d1d3;text-align:left}
.ticket:before{content:"";position:absolute;left:-2px;top:10px;bottom:10px;width:6px;border-radius:3px;background:linear-gradient(${BRAND.red},${BRAND.yellow},${BRAND.green},${BRAND.blue},${BRAND.purple})}
.tk-name{font-weight:700;font-size:16px;margin-bottom:6px}
.tk-row{display:flex;align-items:center;gap:8px;font-size:14px;color:#4a4749;margin-top:3px}
.tk-row svg{width:17px;height:17px;display:block}
.rdots{display:flex;gap:7px;justify-content:center}
.rdots i{width:9px;height:9px;border-radius:50%;display:block}`;

function removedPage(id, byGuest, ev) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>Photo removed · Cetak Cetak Photobooth</title><meta name="robots" content="noindex"><meta name="theme-color" content="#fdf6e9">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:ital,wght@0,400;0,500;0,600;0,700;0,800;1,500;1,600&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:28px 16px;color:#1d1b1c;font-family:"Montserrat",system-ui,sans-serif;text-align:center;overflow-x:hidden;
  background:radial-gradient(circle at 12% 10%,#ffe9ee 0,transparent 38%),radial-gradient(circle at 90% 18%,#e3f0ff 0,transparent 40%),radial-gradient(circle at 85% 92%,#fff3c9 0,transparent 40%),radial-gradient(circle at 8% 88%,#f1e4ff 0,transparent 40%),#fbf8f4}
.confetti{position:fixed;inset:0;pointer-events:none;z-index:0}
.confetti i{position:absolute;border-radius:50%;opacity:.8;animation:float 7s ease-in-out infinite}
.confetti i.s{border-radius:3px;transform:rotate(25deg)}
@keyframes float{0%,100%{translate:0 0}50%{translate:0 -10px}}
.card{position:relative;z-index:1;width:100%;max-width:430px;background:#fff;border-radius:28px;padding:22px 22px 24px;box-shadow:0 18px 50px rgba(80,40,40,.12)}
.card > .rdots{margin:0 0 14px}
.logo{width:84px;display:block;margin:0 auto}
.pola{position:relative;width:132px;margin:18px auto 4px;padding:8px 8px 28px;background:#fff;border-radius:6px;box-shadow:0 10px 24px rgba(0,0,0,.14),0 0 0 1px rgba(0,0,0,.04);transform:rotate(-5deg);animation:drop .7s cubic-bezier(.2,1.4,.4,1) both}
.pola .pic{height:112px;border-radius:3px;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#ff8a9a,${BRAND.yellow} 35%,#7fd65a 55%,#5aaeff 75%,#cf7bff)}
.pola .pic span{width:62px;height:62px;border-radius:50%;background:rgba(29,27,28,.22);display:flex;align-items:center;justify-content:center;backdrop-filter:blur(2px)}
.pola .cap{position:absolute;left:0;right:0;bottom:6px;font-style:italic;font-weight:600;font-size:13px;color:#4a4749;white-space:nowrap}
.pola:after{content:"";position:absolute;top:-10px;left:50%;width:56px;height:20px;margin-left:-28px;background:rgba(255,201,0,.55);transform:rotate(3deg);border-radius:2px}
@keyframes drop{from{transform:translateY(-24px) rotate(-14deg);opacity:0}}
.eyebrow{display:inline-block;margin-top:14px;padding:5px 12px;border-radius:999px;background:#e7f8ea;color:#25803d;font-weight:700;font-size:12px;letter-spacing:.08em;text-transform:uppercase}
h1{font-size:25px;font-weight:800;line-height:1.2;margin:10px 0 0}
h1 em{font-style:normal;background:linear-gradient(transparent 62%,#ffe27a 62%)}
.sub{color:#5d5a5c;font-size:15px;margin:10px 0 0}
.foot{margin-top:22px;padding-top:16px;border-top:2px dotted #eee}
.foot p{margin:8px 0 0;font-size:13px;color:#8a8789}
.foot .slogan{font-style:italic;font-weight:600;color:${BRAND.booth};font-size:14px}
${MISTAKE_CSS}
</style></head><body>${confetti()}
<main class="card">${rainbowDots()}
<img class="logo" src="/logo-day.png" alt="Cetak Cetak Photobooth">
<div class="pola" aria-hidden="true"><div class="pic"><span>${GICON.check}</span></div><div class="cap">${byGuest ? "all gone ✓" : "removed"}</div></div>
${
  byGuest
    ? `<div class="eyebrow">✓ Done</div><h1>We have removed the photo <em>based on your request</em></h1>`
    : `<h1>This photo has been <em>removed</em></h1>`
}
${eventBox(ev)}
<p class="sub">It's no longer in the event album.</p>
${
  byGuest
    ? mistakeHelp(id, ev)
    : `<div class="mistake"><h3>Questions?</h3><div class="opts"><a class="opt opt-wa" href="${whatsappLink(id, ev)}" target="_blank" rel="noopener"><span class="oi">${GICON.chat}</span><span class="ot"><b>WhatsApp our admin</b><small>+60 11-5423 7298 · tap to send</small></span><span class="go">›</span></a></div><div class="code">Photo code <b>${photoCode(id)}</b></div></div>`
}
<div class="foot">${rainbowDots()}<p class="slogan">Ingat photobooth, ingat Cetak Cetak</p><p>Cetak Cetak Photobooth · cetakcetakphotobooth.com</p></div>
</main></body></html>`;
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
      return res.status(410).send(removedPage(id, meta.archivedReason !== "staff", photoEvent(meta)));
    }
    return res.status(404).send("Photo not found.");
  }
  let albumLink = "";
  let deleteRequested = false;
  let photoEv = null;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(META_DIR, `${id}.json`), "utf8"));
    photoEv = photoEvent(meta);
    deleteRequested = !!meta.deleteRequestedAt;
    const ev = meta.eventId && loadEvents().find((e) => e.id === meta.eventId && e.albumOn);
    if (ev && !deleteRequested) albumLink = `<a class="btn ghost" href="/album/${ev.albumToken}">See all photos from ${escapeHtml(ev.name)}</a>`;
  } catch {} // older photos have no details file
  res.set("Cache-Control", "no-store");
  res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>Your AI Portrait · Cetak Cetak Photobooth</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500&display=swap" rel="stylesheet">
<style>body{margin:0;background:#E7E6E7;color:#1d1b1c;font-family:"Montserrat",system-ui,sans-serif;text-align:center;padding:20px}
h2,h3{font-family:"Montserrat",sans-serif;font-weight:600}
h2{font-size:30px;margin:8px 0 16px}
.logo{width:150px;height:auto;display:block;margin:4px auto 0}
.photo{display:block;width:100%;max-width:480px;margin:0 auto;border-radius:14px;box-shadow:0 10px 30px rgba(0,0,0,.15)}
.btn{display:inline-block;margin:18px 0 8px;padding:14px 32px;background:#1d1b1c;color:#fff;border:0;border-radius:999px;text-decoration:none;font:700 16px "Montserrat",sans-serif;cursor:pointer}
.btn.ghost{background:transparent;color:#1d1b1c;border:1.5px solid #1d1b1c;margin-top:0}
.btn.sm{padding:11px 24px;font-size:14px;margin:12px 0 0}
p{color:#6d6a6c;font-size:14px}
.privacy{max-width:440px;margin:26px auto 6px;background:#fff;border-radius:16px;padding:18px 20px;box-shadow:0 4px 14px rgba(0,0,0,.06)}
.privacy h3{font-size:21px;margin:0 0 6px}
.privacy p{margin:0;line-height:1.5;color:#4a4749}
.privacy .done{color:#2f7a4a;font-weight:700}
${MISTAKE_CSS}
#ask{position:fixed;inset:0;background:rgba(29,27,28,.45);display:none;align-items:center;justify-content:center;padding:20px}
#ask.on{display:flex}
#ask .box{background:#fff;border-radius:20px;max-width:400px;width:100%;padding:24px;text-align:left;box-shadow:0 20px 60px rgba(0,0,0,.25)}
#ask h3{font-size:24px;margin:0 0 8px}
#ask p{color:#4a4749;font-size:15px;line-height:1.5;margin:0}
#ask .row{display:flex;justify-content:flex-end;gap:10px;margin-top:20px;flex-wrap:wrap}
#ask .btn{margin:0;padding:11px 22px;font-size:14px}
#ask .red{background:#a1342d}</style></head><body>
<img class="logo" src="/logo-day.png" alt="Cetak Cetak Photobooth"><h2>Your AI Portrait</h2><img class="photo" src="/photos/${id}.jpg" alt="Your photo">
<br><a class="btn" href="/photos/${id}.jpg" download="cetakcetak-${id}.jpg">Download photo</a>${albumLink ? `<br>${albumLink}` : ""}
<p>iPhone: press and hold the photo, then tap "Save to Photos".</p>
<div class="privacy" id="privacy">${
    deleteRequested
      ? `<h3>Deletion requested ✓</h3><p class="done">This photo has been removed.</p>`
      : `<h3>Your privacy matters to us</h3><p>After you've downloaded your photo, you can ask us to delete it. Tap <b>Request deletion</b> and it will be removed from the event album straight away.</p>
<button class="btn ghost sm" id="reqBtn" type="button">Request deletion</button>`
  }</div>
<p>Cetak Cetak Photobooth · cetakcetakphotobooth.com</p>
<div id="ask" role="alertdialog" aria-modal="true"><div class="box"><h3>Request deletion?</h3>
<p>Please make sure you've downloaded your photo first. It will be removed from the event album right away.</p>
<div class="row"><button class="btn ghost" id="no" type="button">Cancel</button><button class="btn red" id="yes" type="button">Yes, request deletion</button></div></div></div>
<script>
const ask = document.getElementById('ask'), btn = document.getElementById('reqBtn');
if (btn) btn.onclick = () => ask.classList.add('on');
document.getElementById('no').onclick = () => ask.classList.remove('on');
ask.onclick = (e) => { if (e.target === ask) ask.classList.remove('on'); };
document.getElementById('yes').onclick = async () => {
  const yes = document.getElementById('yes'); yes.disabled = true; yes.textContent = 'Sending…';
  try{
    const r = await fetch('/api/photos/${id}/request-delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!r.ok) throw new Error();
    ask.classList.remove('on');
    document.getElementById('privacy').innerHTML = ${JSON.stringify(`<h3>Photo removed ✓</h3><p class="done">We have removed the photo based on your request.</p>${mistakeHelp(id, photoEv)}`).replace(/</g, "\\u003c")};
    document.querySelectorAll('a.btn.ghost').forEach(a => a.remove()); // album link
  }catch(e){ yes.disabled = false; yes.textContent = 'Try again'; }
};
</script></body></html>`);
});

// ---------- Staff dashboard (/admin) – see admin.js ----------
mountAdmin(app, { adminPassword: ADMIN_PASSWORD, baseRules: BASE_RULES, publicUrl: PUBLIC_URL });

// An event's own booth link: ai.cetakcetakphotobooth.com/MAS27 → the booth, fixed to that event.
app.get("/:code", (req, res, next) => {
  const code = cleanCode(req.params.code);
  if (!CODE_RE.test(code) || RESERVED_CODES.has(code) || code !== req.params.code.toUpperCase()) return next();
  if (!eventByCode(code)) return res.status(404).send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><body style="font-family:Montserrat,sans-serif;background:#E7E6E7;text-align:center;padding:60px 20px"><h2>No event with code ${escapeHtml(code)}</h2><p>Check the booth link in the dashboard (Events → the event → Booth).</p><p><a href="/">Open the booth without an event</a></p></body>`);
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

async function callOpenRouter(imageDataUrl, prompt, model = OPENROUTER_MODEL, timeoutMs = 170_000) {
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
        image_config: { aspect_ratio: "2:3" },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: imageDataUrl } },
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

async function applyFrame(buffer) {
  return limitImageWork(() => applyFrameNow(buffer));
}
async function applyFrameNow(buffer) {
  let img = sharp(buffer).rotate().resize({ width: 1200, height: 1800, fit: "cover" });
  if (fs.existsSync(FRAME_PATH)) {
    const frame = await sharp(FRAME_PATH).resize(1200, 1800, { fit: "fill" }).png().toBuffer();
    img = sharp(await img.png().toBuffer()).composite([{ input: frame }]);
  }
  return img.jpeg({ quality: 92 }).toBuffer();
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
