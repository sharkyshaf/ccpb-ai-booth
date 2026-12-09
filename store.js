// Where the booth keeps things that staff change from the dashboard (looks, event cover).
// Everything lives in DATA_DIR (the Railway volume), so it survives restarts and code updates.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
export const PHOTO_DIR = path.join(DATA_DIR, "photos");
export const META_DIR = path.join(DATA_DIR, "meta"); // photo details (theme, model, time) – not public
export const THUMB_DIR = path.join(DATA_DIR, "thumbs"); // small previews for the dashboard
export const ASSET_DIR = path.join(DATA_DIR, "assets"); // event cover images (public, served at /cover)
export const DELETED_DIR = path.join(DATA_DIR, "deleted"); // photos staff deleted (kept here, not shown anywhere)
export const REF_DIR = path.join(DATA_DIR, "refs"); // reference pictures for AI looks (dashboard only, sent to the AI)
export const REF_NAME = /^ref-\d+-[0-9a-f]{6}\.jpg$/;
export const MAX_REFS = 5;
export const OVERLAY_DIR = path.join(DATA_DIR, "overlays"); // per-event 4x6 overlay frames (PNG 1200x1800)
export const OVERLAY_NAME = /^overlay-\d+-[0-9a-f]{6}\.png$/;
const THEMES_FILE = path.join(DATA_DIR, "themes.json");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const STARTER_THEMES = path.join(__dirname, "themes.json"); // the looks the booth started with

for (const d of [PHOTO_DIR, META_DIR, THUMB_DIR, ASSET_DIR, DELETED_DIR, REF_DIR, OVERLAY_DIR]) fs.mkdirSync(d, { recursive: true });

// Write to a temp file first, then swap it in, so a crash mid-save never leaves a broken file.
function writeJsonSafely(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// ---------- Looks (themes) ----------
// First run: copy the starter looks from the code into the volume. After that the volume copy
// is the one that counts, so edits made in the dashboard are never overwritten by a code update.
export function loadThemes() {
  if (!fs.existsSync(THEMES_FILE)) writeJsonSafely(THEMES_FILE, JSON.parse(fs.readFileSync(STARTER_THEMES, "utf8")));
  return JSON.parse(fs.readFileSync(THEMES_FILE, "utf8")).map((t) => ({ ...t, enabled: t.enabled !== false }));
}
export const loadVisibleThemes = () => loadThemes().filter((t) => t.enabled);
export const saveThemes = (themes) => writeJsonSafely(THEMES_FILE, themes);

export function newThemeId(name) {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "look";
  return `${slug}-${crypto.randomBytes(2).toString("hex")}`;
}

// ---------- Event cover (booth start screen) ----------
export const DEFAULT_COVER = {
  image: null, // file name in ASSET_DIR, e.g. cover-1733650000000.jpg
  topLine: "Cetak Cetak Photobooth",
  title: "AI Portrait\nStudio",
  tagline: "Ingat photobooth, ingat Cetak Cetak",
  buttonText: "Tap to start",
  textStyle: "dark", // "dark" text for light photos, "light" text for dark photos
};

export function loadSettings() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
  } catch {} // no settings saved yet
  return { ...saved, cover: { ...DEFAULT_COVER, ...(saved.cover || {}) } };
}
export const saveSettings = (settings) => writeJsonSafely(SETTINGS_FILE, settings);

// ---------- Events ----------
// Each event: { id, name, date "YYYY-MM-DD", start "HH:MM", end "HH:MM", location, notes,
//   albumOn, albumToken, code (short booth code, e.g. "MAS27"), cover: {...same fields as DEFAULT_COVER}, createdAt }
// Times are Malaysia time. An end time earlier than the start means it ends after midnight.
const EVENTS_FILE = path.join(DATA_DIR, "events.json");
export function loadEvents() {
  let events;
  try {
    events = JSON.parse(fs.readFileSync(EVENTS_FILE, "utf8"));
  } catch {
    return []; // no events yet
  }
  // Events made before booth codes existed get one now (saved once).
  if (events.some((e) => !e.code)) {
    for (const e of events) if (!e.code) e.code = newEventCode(e.name, events);
    saveEvents(events);
  }
  return events;
}
export const saveEvents = (events) => writeJsonSafely(EVENTS_FILE, events);
export const newEventId = () => crypto.randomBytes(4).toString("hex");
// Booth codes: the short part of the event's booth link, e.g. ai.cetakcetakphotobooth.com/MAS27
// Words the site already uses can't be codes.
export const RESERVED_CODES = new Set(["ADMIN", "ALBUM", "API", "P", "PHOTOS", "COVER", "INDEX", "MANIFEST", "LOGO", "FAVICON", "ROBOTS", "HEALTH"]);
export const CODE_RE = /^[A-Z0-9]{3,12}$/;
export const cleanCode = (v) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export function newEventCode(name, events = []) {
  const taken = new Set(events.map((e) => e.code));
  const initials = String(name || "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((w) => w && !["DAN", "AND", "THE", "OF", "DI", "MAJLIS"].includes(w))
    .map((w) => w[0])
    .join("")
    .slice(0, 4)
    .padEnd(2, "E");
  for (let i = 0; i < 500; i++) {
    const code = initials + String(10 + crypto.randomInt(90));
    if (!taken.has(code) && !RESERVED_CODES.has(code)) return code;
  }
  return "E" + crypto.randomBytes(3).toString("hex").toUpperCase();
}
export const eventByCode = (code) => {
  const c = cleanCode(code);
  return c ? loadEvents().find((e) => e.code === c) || null : null;
};
export const newAlbumToken = () => crypto.randomBytes(12).toString("base64url"); // long + random = can't be guessed

export function eventTimes(e) {
  const start = Date.parse(`${e.date}T${e.start || "00:00"}:00+08:00`);
  let end = Date.parse(`${e.date}T${e.end || "23:59"}:00+08:00`);
  if (end <= start) end += 24 * 3600e3; // ends after midnight
  return { start, end };
}

// The booth uses an event from 3 hours before it starts until 3 hours after it ends,
// so setup test shots and late guests still land in the right event.
export const BOOTH_EARLY_MS = 3 * 3600e3;
export const BOOTH_LATE_MS = 3 * 3600e3;

// Which event is on the booth right now (or null = no event, use the default cover).
// code = the booth was opened with an event's own link (ai.../MAS27): always that event.
// Otherwise: staff can pick one by hand ("Use on booth now", lasts until 3 hours after it ends),
// else the event whose time window is now.
export function boothEvent(now = Date.now(), code = "") {
  const byCode = code ? eventByCode(code) : null;
  if (byCode) return byCode;
  const events = loadEvents();
  const pinned = events.find((e) => e.id === loadSettings().pinnedEventId);
  if (pinned && now <= eventTimes(pinned).end + BOOTH_LATE_MS) return pinned;
  const live = events.filter((e) => {
    const t = eventTimes(e);
    return now >= t.start - BOOTH_EARLY_MS && now <= t.end + BOOTH_LATE_MS;
  });
  live.sort((a, b) => Math.abs(eventTimes(a).start - now) - Math.abs(eventTimes(b).start - now));
  return live[0] || null;
}

// Booth timing + flip. Each event can have its own; the main address uses settings.booth.
export const DEFAULT_BOOTH = {
  countFirst: 3, // seconds of countdown before the first photo
  countOther: 3, // countdown after Retake / Try again
  review: 3, // seconds the guest sees their photo before it goes to the AI (0 = no review)
  mirror: true, // save the photo mirrored, like the screen (false = true left/right, text reads correctly)
};
const clampInt = (v, min, max, dflt) => (Number.isFinite(+v) ? Math.min(max, Math.max(min, Math.round(+v))) : dflt);
export function cleanBooth(b = {}) {
  return {
    countFirst: clampInt(b.countFirst, 1, 10, DEFAULT_BOOTH.countFirst),
    countOther: clampInt(b.countOther, 1, 10, DEFAULT_BOOTH.countOther),
    review: clampInt(b.review, 0, 10, DEFAULT_BOOTH.review),
    mirror: b.mirror === undefined ? DEFAULT_BOOTH.mirror : !!b.mirror,
  };
}
export function boothSettings(code = "") {
  const ev = boothEvent(Date.now(), code);
  return cleanBooth({ ...DEFAULT_BOOTH, ...(loadSettings().booth || {}), ...((ev && ev.booth) || {}) });
}

// The cover the booth should show right now.
export function boothCover(code = "") {
  const ev = boothEvent(Date.now(), code);
  return ev ? { ...DEFAULT_COVER, ...(ev.cover || {}) } : loadSettings().cover;
}

// ---------- Event overlay (4x6 frame printed on every photo of the event) ----------
// Returns the overlay file to use for new photos of this event, or null (none, switched off, or file missing).
export function eventOverlayPath(eventId) {
  const o = eventId && loadEvents().find((e) => e.id === eventId)?.overlay;
  if (!o || o.on === false || !OVERLAY_NAME.test(o.file || "")) return null;
  const full = path.join(OVERLAY_DIR, o.file);
  return fs.existsSync(full) ? full : null;
}
