# CLAUDE.md – CCPB AI Portrait Booth

## Who / why
- Owner: Shaf, founder of Cetak Cetak Photobooth (CCPB), Selangor, Malaysia. Runs 60–80 events/month (weddings, corporate, government).
- She is learning to code; Claude does the coding. Explain steps plainly, be direct, no fluff.
- Goal: an AI portrait photobooth (like competitor @aiprismbooth / kotakphotobooth) running on a **PRISM+ Roam Ultra 32" (Android 13, 4K touch, 8MP magnetic camera, model 3252U Pro)**.

## Why this app exists (decisions already made)
- LumaBooth for Android has NO AI Portraits (only Windows/Apple). Roam does not pass touch to a PC over USB-C/HDMI (tested with a laptop whose USB-C is data-only; result inconclusive but mini-PC route abandoned).
- Chosen route: **web app in Chrome on the Roam** (touch + Roam camera work natively) + small Node server + **OpenRouter** for the image model.
- Model: Shaf first chose ChatGPT's image model, then after a side-by-side test (16 Nov 2026, 3 hijab women, Glam Gown) switched default to **`google/gemini-3.1-flash-image`** (9s). Gemini 3 Pro: 20s; `openai/gpt-5.4-image-2`: 81s but best likeness/poses. `openai/gpt-5-image` is dead (OpenAI retired gpt-image-1). Test requests can pass `model` (allowlist `ALLOWED_MODELS` in server.js); booth UI uses the default.
- Inspiration: Derek Cheung "I Built an AI Photobooth with OpenRouter + Claude Code" (YouTube). We skip his voice/video/TTS extras for v1.

## Current state (v1, built 16 Nov 2026)
- `server.js` – Express. `POST /api/generate` (photo + themeId + people → OpenRouter chat/completions with `modalities:["image","text"]`, `image_config.aspect_ratio:"2:3"` → saves 1200×1800 JPG, optional `public/frame.png` overlay → returns image URL + QR). `GET /p/:id` guest download page. Demo mode when `OPENROUTER_API_KEY` is unset (tints photo, no AI).
- `public/index.html` – booth UI: start → theme → people (1–4) → camera + 3-2-1 → loading → result + QR → idle auto-reset. Brand: bg #E7E6E7, Crimson Pro + DM Sans, light/luxury/minimal (never super-dark).
- `themes.json` – 3 looks: Lady – Glam Gown, Baju Melayu Raya, Corporate Headshot.
- `BASE_RULES` in server.js: keep faces identical, keep hijab on + modest clothing, same number of people, no text.
- Hijab colour/fabric is restyled to match the theme outfit (same wrap style, hair always covered). No extra people in background.
- Decision (16 Nov 2026): modest-clothing rule applies ONLY to hijab wearers, not everyone. Don't change without asking Shaf.
- Tested: demo mode end to end, simulated OpenRouter response, frame overlay, download page. **NOT yet tested against the real OpenRouter API** (no key yet).
- Admin gallery (8 Dec 2026): `/admin` behind HTTP Basic auth (`ADMIN_PASSWORD`, any username; off if unset). Photos grouped by day (Malaysia time), thumbnails in `DATA_DIR/thumbs`, per-day zip at `/admin/zip?day=YYYY-MM-DD`. New photos save details to `DATA_DIR/meta/<id>.json` (theme, people, model, seconds); photos before 8 Dec have none.
- Dashboard (8 Dec 2026, `admin.js` + `store.js`): `/admin` has 3 tabs. **Photos** (paged 240/page, lightbox viewer, per-day + all zip). **Event cover** (start-screen photo resized in browser to 1440×2560, saved to `DATA_DIR/assets/cover-<ts>.jpg`; top line, title, tagline, button text, dark/light text; stored in `DATA_DIR/settings.json`). **Looks** (edit name/subtitle/prompt/max people/show-on-booth, add, delete, reorder; BASE_RULES shown read-only). Looks now live in `DATA_DIR/themes.json` – the repo `themes.json` is only the starter copy used on first run, so editing it in code changes nothing on the live booth. Booth reloads looks + cover after each guest. Admin saves need JSON + same Origin (CSRF guard).
- Events (8 Dec 2026): `/admin/events`. Each event (in `DATA_DIR/events.json`): name, date, start/end (Malaysia time; end < start = past midnight), location, staff notes, own cover, photos, shareable album. **Booth picks the event automatically** from 3h before start to 3h after end (`boothEvent()` in store.js); 'Use on booth now' pins one by hand (`settings.pinnedEventId`, lasts until 3h after its end). New photos get `eventId` in meta. 'Add them to this event' adopts unassigned photos from that day. Public album `/album/<random token>` only while 'Share album by link' is on; 'Make a new link' revokes the old one; guest `/p/` page links to it. Deleting an event keeps its photos. Default cover tab = start screen when no event is on.
- Photo delete (8 Dec 2026): Delete button on dashboard photo cards + big viewer (Photos tab and event pages, never on the public album). Moves the photo + meta to `DATA_DIR/deleted/` (recoverable by hand), removes thumb; guest `/p/` link and album then 404.
- Booth PIN lock (8 Dec 2026): `BOOTH_PIN` env (unset = open). Keypad screen `s-lock`; `POST /api/unlock` sets httpOnly cookie `ccpb_booth` = HMAC(BOOTH_PIN), 400 days, so changing the PIN re-locks all devices. `/api/generate` returns 401 `{locked:true}` without it. Wrong-PIN limit: 5/IP + 20 total per 10 min (in memory). `trust proxy` is 1 (real client IP). Guest `/p/` and `/photos/` stay public.
- Stability (8 Dec 2026): Railway's 'Deployment crashed' emails were NOT real crashes: when a deploy replaces the old container, Railway sends SIGTERM and `npm start` reported 'npm error signal SIGTERM / command failed'. Fixed with `railway.json` startCommand `node server.js` (no npm wrapper) + restart policy ON_FAILURE. Soak test (300 demo photos, 4 at a time) passed 300/300 but used 350–490 MB → fixed with `sharp.concurrency(1)`, `sharp.cache(false)`, max 2 image jobs at once, → 185–215 MB flat (MALLOC_ARENA_MAX dropped; not needed). Also: unhandledRejection logged, uncaughtException exits for Railway restart, SIGTERM waits ≤25s for in-flight photos. `/api/health` has `uptimeSec` (resets on restart), `memMB`, `generating`. Never change Railway settings during an event (restarts ~1 min).
- Backup model (8 Dec 2026): if main model fails (no image, 429, 5xx, network, >60s) the booth retries once with `FALLBACK_MODEL` (default `google/gemini-3-pro-image`, 100s timeout). Not for 401/402/403 (key/credits). No backup when a test request picks `model`. Meta + response get `usedFallback`; gallery shows '(backup)'. `FALLBACK_MODEL=none` turns it off. Tested with fake OpenRouter (scratch mock) for ok/noimage/500/402/hang.
- Env vars: `FALLBACK_MODEL`, `BOOTH_PIN`, `ADMIN_PASSWORD`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `PUBLIC_URL`, `DATA_DIR`, `OPENROUTER_BASE_URL` (testing only), `PORT`.

## Deployment (done 16 Nov 2026)
- GitHub: https://github.com/sharkyshaf/ccpb-ai-booth (private, branch `main`). Railway auto-deploys on push (Railway GitHub app was given repo access).
- Custom domain (8 Dec 2026): **https://ai.cetakcetakphotobooth.com** → Railway (CNAME `ai` → `tqq0q1p9.up.railway.app` + TXT `_railway-verify.ai`, added via Railway's Cloudflare one-click). DNS for cetakcetakphotobooth.com is on Cloudflare (registrar Hostinger). The `ai` record MUST stay **DNS only (grey cloud)**: Cloudflare proxy cuts requests at 100s (backup-model photos take up to ~160s) and hides the real client IP (breaks PIN rate limit). Old railway.app address still works.
- Live: https://ccpb-ai-booth-production.up.railway.app – volume at /data, `DATA_DIR=/data`, `PUBLIC_URL` set. Photos survive restarts. AI is ON (OpenRouter key set in Railway).
- Railway plan: **Hobby** (upgraded 8 Dec 2026; was trial). Usage limits: compute hard limit $20/month (booth STOPS if reached), email alert at $10. Normal cost ~$5/month (idle ~60 MB RAM). Region: **Southeast Asia (Singapore)** (moved from US East 8 Dec 2026; ~40s offline, volume + photos kept; health ~0.07s from Malaysia vs 0.3s).
- Gotcha: Railway holds variable changes until you click Deploy / Apply changes.

## Next steps
1. (done) Deploy to Railway.
2. (done) First real AI photo worked: gpt-5.4-image-2, Glam Gown, 74s. Response format OK. Errors now return a `detail` field; `/api/health` has a `version` number to check deploys for free (never poll /api/generate – it costs money).
3. Prompt tuning on staff photos: face likeness, hijab accuracy, groups of 1–4, time per photo (<60s), cost per photo.
4. Then: printing to dye-sub printer (hardest – Android browser), per-event white-label branding/frame, PDPA consent screen, event gallery.
