# Monaguillo

Altar server service-hour ledger, paired sacristy PIN kiosk, public opt-in recognition board, and coordinator admin desk — built as a self-contained single-instance Node.js app with SQLite persistence.

## Directory Structure

```text
.
├── .dockerignore
├── .env.example
├── .gitignore
├── Dockerfile
├── README.md
├── db.js
├── docs/
│   └── Monaguillo_MVP_Blueprint_v2.docx
├── package-lock.json
├── package.json
├── public/
│   └── sprites/
│       ├── README.md
│       ├── guillo.svg
│       └── mona.svg
├── server.js
└── test/
    └── smoke.test.js
```

> This tree lists the tracked application files; it excludes installed dependencies and generated data. `node_modules/` is installed via `npm ci` / `npm install`. `db.js` creates `DATA_DIR` with `monaguillo.db`, WAL sidecar files, and `backups/` at runtime; local database files are excluded from version control.

## Stack & Architecture

- **Runtime & HTTP**: Node.js (`>=22` in `package.json`; Docker image uses `node:24-bookworm-slim`) and Express 5 (`^5.3.0`) with `x-powered-by` disabled and a `10kb` JSON body limit.
- **Database (`db.js`)**: `better-sqlite3` (`^13.2.0`) storing `monaguillo.db` inside `DATA_DIR`:
  - Pragmas: `journal_mode = WAL`, `synchronous = FULL`, `foreign_keys = ON`, `busy_timeout = 5000`.
  - Schema `user_version = 2` (refuses to start if a v1 database is found: `user_version === 0` with an existing `servers` table).
  - Tables: `parents`, `servers`, `service_logs` (indexed by `idx_logs_server_time`), `tiers` (seeded with `Acolyte` 0h, `Torchbearer` 10h, `Thurifer` 25h, `Master of Ceremonies` 50h), and `audit_log` (never stores PINs or phone numbers).
  - Online backups via `db.backup()` write `backups/monaguillo-YYYY-MM-DD.db` on startup and every 24 hours, retaining up to the 14 most recent `.db` files (a rolling two-week window when daily backups run; retention is by file count, not file age). Backups are safe with WAL — do not copy the live `.db` file directly.
- **Single-instance / 1 replica**: SQLite WAL storage, in-memory admin sessions (`sessions` `Map`, 1-hour expiry), and in-memory rate limiters (`pinLimit`: 10 failed tries / 5 min; `authLimit`: 5 failed tries / 15 min) all reside in a single process. Run exactly **1 replica**.
- **Self-hosted animation**: `animejs` (`^5.1.0`) is served directly from `node_modules/animejs/dist/bundles/anime.umd.min.js` at `GET /vendor/anime.js` (no external CDN). Animations respect `prefers-reduced-motion: reduce`.
- **Security & CSP**:
  - Per-request 16-byte random base64 nonce (`crypto.randomBytes(16).toString("base64")`) applied to every `<script>` tag.
  - `Content-Security-Policy`: `default-src 'self'; script-src 'nonce-<nonce>'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`.
  - Additional headers: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`.
  - CSRF protection: non-`GET`/`HEAD` requests must send `Content-Type: application/json` and, when `Origin` is present, match the `Host` header.
  - Auth cookies are `HttpOnly` and `SameSite=Strict`, with `Secure` enabled in production (or controlled by `COOKIE_SECURE`). `kiosk` is a rolling 400-day HMAC-SHA256 cookie derived from `KIOSK_KEY`; `admin` is a 1-hour random 32-byte hex session token.
  - Server-rendered pages populate dynamic text via `textContent` (never `innerHTML`).
- **Mona & Guillo SVG sprites**: `public/sprites/mona.svg` and `public/sprites/guillo.svg` (`140×160`) are inlined into the arched lectern portrait stage by `server.js`, which prefixes internal IDs (`#halo-glow`, `#body`, `#arms`, `#head`) with `mona-` / `guillo-` to avoid duplicate IDs while preserving shared classes for Anime.js states (`idle`, `celebrate`, `cooldown` / `shake`). See [public/sprites/README.md](public/sprites/README.md) for sprite details.

## Environment Variables & Fail-Fast Rules

Copy `.env.example` to `.env` for local runs. Its `KIOSK_KEY` and `ADMIN_PASS` values are placeholders, not usable production secrets; generate real secrets with a command such as `openssl rand -hex 24`.

| Variable | Default | Startup Validation / Behavior |
| --- | --- | --- |
| `KIOSK_KEY` | *(required)* | **Fail-fast** if shorter than 16 characters. Signs the paired kiosk cookie. |
| `ADMIN_PASS` | *(required)* | **Fail-fast** if shorter than 12 characters. Coordinator desk login password. |
| `DATA_DIR` | `./data` (dev) | **Fail-fast** if unset when `NODE_ENV=production`. Set to `/data` in `Dockerfile`. |
| `NODE_ENV` | `development` (`.env.example`) | When `"production"`, requires `DATA_DIR` and defaults `COOKIE_SECURE` to `true`. |
| `COOKIE_SECURE` | `NODE_ENV === "production"` | Overrides the `Secure` cookie flag. Keep `true` behind HTTPS. |
| `TRUST_PROXY` | `0` | Passed to Express `trust proxy`. Set to `1` behind a single reverse proxy (Railway, Caddy, Nginx). |
| `PARISH_TZ` | `America/New_York` | IANA time zone for `service_date` and displayed local times. **Fail-fast** on an invalid time zone. |
| `PUNCH_COOLDOWN_MIN` | `75` | Minimum minutes between non-admin punches for the same server. **Fail-fast** if not `>= 1`. |
| `MAX_PUNCHES_PER_DAY` | `4` | Maximum non-admin punches per server per local `service_date`. **Fail-fast** if not `>= 1`. |
| `PORT` | `3000` | HTTP listen port. |

## Routes

### Pages, Assets & Health
- `GET /` — Public opt-in leaderboard and upcoming 60-day birthdays board (auto-refreshes every 60s; omits IDs, phones, and birth years).
- `GET /kiosk` — Paired altar-server PIN pad (`+1.0` hr per punch), offline `localStorage` queue (`monaguillo.queue`, retried every 20s and on `online`), 3-minute undo, and optional Web Audio cues.
- `GET /admin` — Coordinator desk for login, roster/PIN/consent management, manual service entries, edits/voids, CSV export, backup download, and rejected offline punch review.
- `GET /vendor/anime.js` — Self-hosted Anime.js UMD bundle served from `node_modules`.
- `GET /healthz` — Runs `SELECT 1` against SQLite and returns `ok`.
- Static files are served from `public/` (for example `/sprites/mona.svg` and `/sprites/guillo.svg`).

### Public API
- `GET /api/board` — Returns `{ leaderboard, birthdays }` for active, consented servers (`public_ok = 1`; ties share rank; colliding `First L.` labels disambiguate to 2 letters of last name). Parent birthdays appear only when `show_birthday = 1`; `02-29` maps to `02-28` in non-leap years.

### Kiosk API
- `POST /api/kiosk/pair` — Validates `{ key }` against `KIOSK_KEY` and sets the rolling `kiosk` cookie.
- `GET /api/kiosk/status` — Requires `kiosk` cookie; returns `{ ok: true }`.
- `POST /api/punch` — Requires `kiosk` cookie; records `+1.0` hr idempotently by `request_id` (`32–36` hex/hyphen chars). Enforces `PUNCH_COOLDOWN_MIN` and `MAX_PUNCHES_PER_DAY`. Accepts optional `queued_at` for offline punches within 48 hours (future tolerance 5 min) and logs rejected offline punches to `audit_log`.
- `POST /api/punch/undo` — Requires `kiosk` cookie; soft-voids (`voided_at`) a punch within 3 minutes using its `request_id`.

### Admin API
- `POST /api/admin/login` — Validates `{ password }` against `ADMIN_PASS` and sets a 1-hour `admin` session cookie.
- `POST /api/admin/logout` — Requires `admin` cookie; clears session and cookie.
- `GET /api/admin/overview` — Servers, last 200 service logs (optionally filtered by `?server_id=`, flagging non-admin punches `< 2h` apart as `short_gap`), and last 10 `offline_rejected` audit entries.
- `POST /api/admin/servers` / `PUT /api/admin/servers/:id` — Create (auto-generating a unique non-weak 4-digit PIN if blank) or update a server and associated parent/consent record.
- `POST /api/admin/servers/:id/reset-pin` — Replaces a server's PIN with a new unique non-weak 4-digit PIN.
- `POST /api/admin/servers/:id/active` — Activates or deactivates a server (`{ active: boolean }`).
- `DELETE /api/admin/servers/:id` — Permanently erases a server (requires `{ confirm: "<first_name>" }`); older backups age out in 14 days.
- `POST /api/admin/logs` — Adds a manual `admin` entry (`0.25` to `12` hours in quarter-hour increments; date cannot be in the future).
- `PATCH /api/admin/logs/:id` — Edits `hours` and/or `note` on a log entry.
- `POST /api/admin/logs/:id/void` — Soft-voids or restores a log entry (`{ voided: boolean }`).
- `GET /api/admin/export.csv` — Downloads `monaguillo-hours.csv` (UTF-8 BOM, spreadsheet formula neutralization, optional `server_id`, `from`, `to` query params; excludes phone numbers).
- `GET /api/admin/backup` — Creates a fresh WAL-safe snapshot via `backupNow()` and downloads it.

## Kiosk Audio Cues

`/kiosk` includes optional, zero-asset Web Audio API synthesis inside the existing CSP nonce script (no external audio URLs or extra files; kept off `/` and `/admin`).

- **Toggle button**: Compact `#soundBtn` (`Sound: On` / `Sound: Off`, `aria-pressed`) in `.kiosk-footer` of `.kiosk-panel`.
- **Persistence & defaults**: Stored in `localStorage` under `"monaguillo.soundMuted"`. When unset, it defaults to muted if `prefers-reduced-motion: reduce` is active; otherwise it defaults to unmuted and lazily creates/resumes a single `AudioContext` only after a user gesture on `/kiosk`.
- **Cues**:
  - **Keypad tap (`0–9` / `CLR`)**: Soft low wooden/ivory click (bandpass-filtered noise burst + short triangle pulse).
  - **Celebrate (`+1.0 hr`)**: Warm brass altar-bell / harmonic chime (4 gentle sine partials decaying over `~0.85s`).
  - **Cooldown / duplicate (`409`)**: Muted low double-tap (two lowpass-filtered triangle taps).
  - **Error / invalid PIN (`400`/`401`/`404`/`429`, incomplete PIN, offline save)**: Subtle dull thud (lowpass-filtered sine pitch drop).
  - **Undo**: Soft reverse/lowered tick (swelled descending triangle pulse + quiet low tick).

## Local Development

```bash
cp .env.example .env

# Edit .env with strong KIOSK_KEY (16+ chars) and ADMIN_PASS (12+ chars)
npm install
node --env-file=.env server.js
```

## Docker & Railway Deployment

`Dockerfile` builds on `node:24-bookworm-slim`, installs `python3`, `make`, and `g++` to compile `better-sqlite3` during `npm ci --omit=dev`, sets `NODE_ENV=production` and `DATA_DIR=/data`, copies `db.js`, `server.js`, and `public/`, prepares `/data` owned by `node:node`, runs as `USER node`, and exposes port `3000`.

### Local Docker

```bash
docker build -t monaguillo .
docker run --rm -p 3000:3000 \
  -v monaguillo-data:/data \
  -e KIOSK_KEY="$(openssl rand -hex 24)" \
  -e ADMIN_PASS="$(openssl rand -hex 24)" \
  -e COOKIE_SECURE=false \
  -e TRUST_PROXY=0 \
  -e PARISH_TZ=America/New_York \
  monaguillo
```

*(Set `COOKIE_SECURE=true` and `TRUST_PROXY=1` when serving over HTTPS behind a reverse proxy.)*

### Railway

1. Deploy from this repository using the included `Dockerfile` with **1 replica** (single instance).
2. Attach a persistent **Volume** mounted at `/data` and keep `DATA_DIR=/data`.
3. Set `RAILWAY_RUN_UID=0` if the mounted volume is root-owned (the image defaults to `USER node`, which otherwise cannot write to a root-owned mount).
4. Configure environment variables:
   - `NODE_ENV=production`
   - `DATA_DIR=/data`
   - `KIOSK_KEY` (16+ chars, generated securely)
   - `ADMIN_PASS` (12+ chars, generated securely)
   - `TRUST_PROXY=1`
   - `COOKIE_SECURE=true`
   - `PARISH_TZ` (e.g., `America/New_York`)
   - Optional: `PUNCH_COOLDOWN_MIN`, `MAX_PUNCHES_PER_DAY`
5. Set the service healthcheck path to `/healthz`.

## Verification

Run the test suite with:

```bash
npm test
```

`npm test` executes `node --test` against `test/smoke.test.js`, which uses an isolated temporary `DATA_DIR` to verify:
- Birthday year-rollover and leap-day (`02-29` → `02-28`) calculations.
- End-to-end API behavior: auth enforcement (`401`), kiosk pairing, server creation/duplicate/weak-PIN checks, punch idempotency/cooldown/offline queuing/3-minute undo, CSV export formula escaping and phone redaction, public board consent filtering, PIN reset, deactivation/erasure, HTML page routes (`/`, `/kiosk`, `/admin`, `/healthz`), and PIN rate limiting (`429`).
