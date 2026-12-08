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
import archiver from "archiver";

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
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const PHOTO_DIR = path.join(DATA_DIR, "photos");
const META_DIR = path.join(DATA_DIR, "meta"); // photo details (theme, model, time) – not public
const THUMB_DIR = path.join(DATA_DIR, "thumbs"); // small previews for the admin gallery
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ""; // empty = admin gallery switched off
const BOOTH_PIN = String(process.env.BOOTH_PIN || "").trim(); // empty = booth open to anyone (no PIN screen)
const TIME_ZONE = "Asia/Kuala_Lumpur";
const FRAME_PATH = path.join(__dirname, "public", "frame.png"); // optional branding frame
const DEMO_MODE = !OPENROUTER_API_KEY;

for (const d of [PHOTO_DIR, META_DIR, THUMB_DIR]) fs.mkdirSync(d, { recursive: true });

// Rules added to EVERY theme prompt. This is where face/hijab accuracy is protected.
const BASE_RULES = `
STRICT RULES:
- Keep every person's face, skin tone, facial features, age and expression exactly as in the original photo. They must be clearly recognisable as the same people.
- If a person wears a hijab or any head covering, keep it fully on, covering the hair and neck, in the same wrapping style. Never remove it and never show hair. Restyle the hijab's colour and fabric so it matches the new outfit and theme (for example the same or a complementary shade, in a fabric that suits the outfit), like a stylist would. Keep all clothing for that person modest (long sleeves, loose, nothing tight or revealing).
- Keep exactly the same number of people. Do not add or remove anyone, and do not put any other people (staff, guests, passers-by) in the background.
- No text, logos, watermarks or signatures in the image.
- Output a single photorealistic image in portrait orientation.`;

function loadThemes() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "themes.json"), "utf8"));
}

const app = express();
app.set("trust proxy", 1); // Railway sits in front of us: use its https address in QR links, and the real guest IP
app.use(express.json({ limit: "15mb" }));
app.use(express.static(path.join(__dirname, "public")));
app.use("/photos", express.static(PHOTO_DIR, { maxAge: "7d" }));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    version: 15,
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

app.get("/api/themes", (req, res) => {
  const themes = loadThemes().map(({ id, name, subtitle, maxPeople }) => ({ id, name, subtitle, maxPeople }));
  res.json({ themes, demoMode: DEMO_MODE, locked: !boothUnlocked(req) });
});

let inFlight = 0; // photos being made right now
app.post("/api/generate", async (req, res) => {
  const started = Date.now();
  inFlight++;
  res.on("close", () => inFlight--);
  if (!boothUnlocked(req)) return res.status(401).json({ error: "This booth is locked. Staff: enter the booth PIN.", locked: true });
  try {
    const { image, themeId, people, model } = req.body || {};
    const pickedModel = ALLOWED_MODELS.includes(model) ? model : null; // only side-by-side tests pick a model
    let useModel = pickedModel || OPENROUTER_MODEL;
    let usedFallback = false;
    if (!image || !image.startsWith("data:image/")) {
      return res.status(400).json({ error: "No photo received." });
    }
    const theme = loadThemes().find((t) => t.id === themeId);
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
      JSON.stringify({ id, createdAt: new Date().toISOString(), themeId: theme.id, themeName: theme.name, people: peopleCount, model: DEMO_MODE ? "demo" : useModel, usedFallback, seconds })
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
app.get("/p/:id", (req, res) => {
  const id = String(req.params.id).replace(/[^a-f0-9]/g, "");
  if (!fs.existsSync(path.join(PHOTO_DIR, `${id}.jpg`))) return res.status(404).send("Photo not found.");
  res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Your Cetak Cetak Photo</title>
<link href="https://fonts.googleapis.com/css2?family=Crimson+Pro:wght@600&family=DM+Sans:wght@400;700&display=swap" rel="stylesheet">
<style>body{margin:0;background:#E7E6E7;color:#1d1b1c;font-family:"DM Sans",system-ui,sans-serif;text-align:center;padding:20px}
h2{font-family:"Crimson Pro",serif;font-size:30px;margin:8px 0 16px}
img{max-width:100%;border-radius:14px;box-shadow:0 10px 30px rgba(0,0,0,.15)}
a.btn{display:inline-block;margin:18px 0 8px;padding:14px 32px;background:#1d1b1c;color:#fff;border-radius:999px;text-decoration:none;font-weight:700}
p{color:#6d6a6c;font-size:14px}</style></head><body>
<h2>Your AI Portrait</h2><img src="/photos/${id}.jpg" alt="Your photo">
<br><a class="btn" href="/photos/${id}.jpg" download="cetakcetak-${id}.jpg">Download photo</a>
<p>iPhone: press and hold the photo, then tap "Save to Photos".</p>
<p>Cetak Cetak Photobooth · cetakcetakphotobooth.com</p></body></html>`);
});

// ---------- Admin gallery (password protected) ----------
// Browser asks for a username + password. Username can be anything; password = ADMIN_PASSWORD.
function requireAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) {
    return res.status(503).send("Admin gallery is switched off. Add ADMIN_PASSWORD in Railway → Variables, then Deploy.");
  }
  const [scheme, encoded] = String(req.get("authorization") || "").split(" ");
  const given = scheme === "Basic" && encoded ? Buffer.from(encoded, "base64").toString().split(":").slice(1).join(":") : "";
  const hash = (v) => crypto.createHash("sha256").update(v).digest();
  if (given && crypto.timingSafeEqual(hash(given), hash(ADMIN_PASSWORD))) return next();
  res.set("WWW-Authenticate", 'Basic realm="CCPB Admin", charset="UTF-8"');
  res.status(401).send("Password needed.");
}

const escapeHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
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

app.use("/admin", requireAdmin);

app.get("/admin", (req, res) => {
  const photos = listPhotos();
  const days = new Map();
  for (const p of photos) (days.get(p.day) || days.set(p.day, []).get(p.day)).push(p);

  const modelShort = (m) => (m ? String(m).split("/").pop() : "");
  const sections = [...days.entries()]
    .map(([day, list]) => {
      const cards = list
        .map((p) => {
          const details = [timeLabel(p.date), p.themeName, p.people ? `${p.people} pax` : "", modelShort(p.model) + (p.usedFallback ? " (backup)" : ""), p.seconds != null ? `${p.seconds}s` : ""]
            .filter(Boolean)
            .map(escapeHtml)
            .join(" · ");
          return `<figure><a href="/photos/${p.id}.jpg" target="_blank"><img loading="lazy" src="/admin/thumb/${p.id}" alt=""></a>
<figcaption>${details}</figcaption><a class="dl" href="/photos/${p.id}.jpg" download="cetakcetak-${p.id}.jpg">Download</a></figure>`;
        })
        .join("");
      return `<section><div class="dayhead"><h2>${escapeHtml(dayLabel(list[0].date))}</h2><span>${list.length} photo${list.length === 1 ? "" : "s"}</span>
<a class="btn" href="/admin/zip?day=${day}">Download day (zip)</a></div><div class="grid">${cards}</div></section>`;
    })
    .join("");

  res.set("Cache-Control", "no-store");
  res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CCPB Gallery</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Crimson+Pro:wght@600&family=DM+Sans:wght@400;700&display=swap" rel="stylesheet">
<style>
body{margin:0;background:#E7E6E7;color:#1d1b1c;font-family:"DM Sans",system-ui,sans-serif;padding:20px 16px 60px}
.wrap{max-width:1200px;margin:0 auto}
header{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:8px}
h1{font-family:"Crimson Pro",serif;font-size:34px;margin:0}
h2{font-family:"Crimson Pro",serif;font-size:24px;margin:0}
.muted{color:#6d6a6c;font-size:14px}
.dayhead{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;margin:28px 0 12px;padding-top:16px;border-top:1px solid #d3d1d3}
.dayhead span{color:#6d6a6c;font-size:14px}
.btn{margin-left:auto;padding:9px 18px;background:#1d1b1c;color:#fff;border-radius:999px;text-decoration:none;font-weight:700;font-size:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px}
figure{margin:0;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 14px rgba(0,0,0,.08)}
figure img{display:block;width:100%;aspect-ratio:2/3;object-fit:cover;background:#f2f1f2}
figcaption{padding:8px 10px 2px;font-size:12px;color:#4a4749;line-height:1.4}
a.dl{display:block;padding:4px 10px 10px;font-size:13px;font-weight:700;color:#1d1b1c}
.empty{margin-top:40px;text-align:center;color:#6d6a6c}
</style></head><body><div class="wrap">
<header><h1>Photo Gallery</h1><span class="muted">${photos.length} photos in total · times in Malaysia time</span></header>
${sections || `<p class="empty">No photos yet.</p>`}
</div></body></html>`);
});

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
        "X-Title": "Cetak Cetak AI Booth",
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
