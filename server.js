const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { db, getTierForHours, audit, backupNow } = require("./db");

// ---------- Configuration (fail fast, no default secrets) ----------
const { KIOSK_KEY = "", ADMIN_PASS = "" } = process.env;
if (KIOSK_KEY.length < 16 || ADMIN_PASS.length < 12) {
  throw new Error("Set KIOSK_KEY (16+ chars) and ADMIN_PASS (12+ chars).");
}
const PORT = process.env.PORT || 3000;
const TZ = process.env.PARISH_TZ || "America/New_York";
new Intl.DateTimeFormat("en-US", { timeZone: TZ }); // throws on a bad zone
const COOLDOWN_MIN = Number(process.env.PUNCH_COOLDOWN_MIN || 75);
const MAX_PER_DAY = Number(process.env.MAX_PUNCHES_PER_DAY || 4);
if (!(COOLDOWN_MIN >= 1) || !(MAX_PER_DAY >= 1)) throw new Error("Bad punch limits.");
const SECURE = (process.env.COOKIE_SECURE ?? String(process.env.NODE_ENV === "production")) === "true";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", Number(process.env.TRUST_PROXY || 0));

app.use((req, res, next) => {
  res.locals.nonce = crypto.randomBytes(16).toString("base64");
  res.set({
    "Content-Security-Policy":
      `default-src 'self'; script-src 'nonce-${res.locals.nonce}'; ` +
      "style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; " +
      "form-action 'self'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow"
  });
  // CSRF: state-changing calls must be JSON and, if Origin is sent, same host.
  if (!["GET", "HEAD"].includes(req.method)) {
    const origin = req.get("origin");
    let sameHost = true;
    try { if (origin) sameHost = new URL(origin).host === req.get("host"); }
    catch { sameHost = false; }
    if (!sameHost || !req.is("application/json")) {
      return res.status(403).json({ error: "Request blocked." });
    }
  }
  next();
});
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

const ANIME_BUNDLE = path.join(__dirname, "node_modules", "animejs", "dist", "bundles", "anime.umd.min.js");
app.get("/vendor/anime.js", (req, res) => {
  res.type("application/javascript; charset=utf-8").sendFile(ANIME_BUNDLE);
});

// ---------- Helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const getCookie = (req, name) =>
  (req.headers.cookie || "").split(";").map((c) => c.trim().split("="))
    .find(([k]) => k === name)?.[1] || "";
const setCookie = (res, name, value, maxAgeMs) =>
  res.cookie(name, value, { httpOnly: true, sameSite: "strict", secure: SECURE, maxAge: maxAgeMs, path: "/" });

// In-memory failure limiter (single instance; resets on restart).
function limiter(max, windowMs) {
  const hits = new Map();
  const recent = (k) => (hits.get(k) || []).filter((t) => Date.now() - t < windowMs);
  return {
    check(k) { if (recent(k).length >= max) fail(429, "Too many tries. Please wait a few minutes."); },
    miss(k) { hits.set(k, [...recent(k), Date.now()]); }
  };
}
const pinLimit = limiter(10, 5 * 60e3);
const authLimit = limiter(5, 15 * 60e3);

const dateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const timeFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" });
const localDate = (d) => dateFmt.format(d); // YYYY-MM-DD

function text(v, label, max = 50, required = true) {
  if (v === undefined || v === null) v = "";
  if (typeof v !== "string") fail(400, `${label} is invalid.`);
  const s = v.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (required && !s) fail(400, `${label} is required.`);
  if (s.length > max) fail(400, `${label} is too long.`);
  return s;
}
function mmdd(v) {
  const s = text(v, "Birthday", 5, false);
  if (!s) return null;
  const m = /^(\d{1,2})[-/](\d{1,2})$/.exec(s);
  const [mo, d] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  const last = new Date(Date.UTC(2024, mo, 0)).getUTCDate(); // leap year allows 02-29
  if (mo < 1 || mo > 12 || d < 1 || d > last) fail(400, "Birthday must be a real MM-DD date.");
  return `${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
function phone(v) {
  let d = text(v, "Phone", 25, false).replace(/\D/g, "");
  if (!d) return null;
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  if (d.length < 10 || d.length > 15) fail(400, "Phone needs 10 to 15 digits.");
  return d;
}
function hoursValue(v) {
  const h = Number(v);
  if (!(h > 0 && h <= 12 && Number.isInteger(h * 4))) fail(400, "Hours must be 0.25 to 12, in quarter hours.");
  return h;
}
const weakPin = (p) => /^(\d)\1{3}$/.test(p) || "01234567890".includes(p) || "09876543210".includes(p);
function newPin() {
  const taken = db.prepare("SELECT 1 FROM servers WHERE pin = ?");
  for (let i = 0; i < 500; i++) {
    const p = String(crypto.randomInt(10000)).padStart(4, "0");
    if (!weakPin(p) && !taken.get(p)) return p;
  }
  fail(500, "Could not generate a PIN.");
}
const totalFor = (id) =>
  db.prepare("SELECT COALESCE(SUM(hours),0) AS t FROM service_logs WHERE server_id=? AND voided_at IS NULL").get(id).t;

// ---------- Auth ----------
const kioskToken = () => crypto.createHmac("sha256", KIOSK_KEY).update("kiosk-v1").digest("hex");
const sessions = new Map(); // token -> expiry
const SESSION_MS = 60 * 60e3;

function requireKiosk(req, res, next) {
  if (!safeEqual(getCookie(req, "kiosk"), kioskToken())) fail(401, "This device is not paired.");
  setCookie(res, "kiosk", kioskToken(), 400 * 864e5); // rolling renewal
  next();
}
function requireAdmin(req, res, next) {
  const t = getCookie(req, "admin");
  if (!(sessions.get(t) > Date.now())) { sessions.delete(t); fail(401, "Please sign in."); }
  next();
}
function secretLogin(req, given, expected) {
  authLimit.check(req.ip);
  if (typeof given !== "string" || !safeEqual(given, expected)) {
    authLimit.miss(req.ip);
    fail(401, "Wrong password or key.");
  }
}

app.post("/api/kiosk/pair", (req, res) => {
  secretLogin(req, req.body?.key, KIOSK_KEY);
  setCookie(res, "kiosk", kioskToken(), 400 * 864e5);
  res.json({ ok: true });
});
app.get("/api/kiosk/status", requireKiosk, (req, res) => res.json({ ok: true }));
app.post("/api/admin/login", (req, res) => {
  secretLogin(req, req.body?.password, ADMIN_PASS);
  for (const [k, exp] of sessions) if (exp < Date.now()) sessions.delete(k);
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, Date.now() + SESSION_MS);
  setCookie(res, "admin", token, SESSION_MS);
  res.json({ ok: true });
});
app.post("/api/admin/logout", requireAdmin, (req, res) => {
  sessions.delete(getCookie(req, "admin"));
  res.clearCookie("admin", { httpOnly: true, sameSite: "strict", secure: SECURE, path: "/" }).json({ ok: true });
});

// ---------- Kiosk ----------
const punch = db.transaction((server, at, source, requestId) => {
  const prior = db.prepare("SELECT * FROM service_logs WHERE request_id = ?").get(requestId);
  if (prior) { // same request retried after a lost response
    if (prior.server_id !== server.id || prior.voided_at) fail(409, "That punch was already handled.");
    return prior.id;
  }
  const iso = at.toISOString();
  const span = COOLDOWN_MIN * 60e3;
  const near = db.prepare(
    `SELECT 1 FROM service_logs WHERE server_id=? AND voided_at IS NULL
     AND source<>'admin' AND punched_at > ? AND punched_at < ?`
  ).get(server.id, new Date(at - span).toISOString(), new Date(+at + span).toISOString());
  if (near) fail(409, `Already logged for this Mass, ${server.first_name}!`);
  const today = db.prepare(
    "SELECT COUNT(*) AS n FROM service_logs WHERE server_id=? AND service_date=? AND voided_at IS NULL AND source<>'admin'"
  ).get(server.id, localDate(at)).n;
  if (today >= MAX_PER_DAY) fail(409, "Daily limit reached. Please see the coordinator.");
  return db.prepare(
    `INSERT INTO service_logs (server_id, punched_at, service_date, hours, note, source, request_id)
     VALUES (?,?,?,1.0,?,?,?)`
  ).run(server.id, iso, localDate(at), "Kiosk punch", source, requestId).lastInsertRowid;
});

const requestIdOk = (id) => typeof id === "string" && /^[a-f0-9-]{32,36}$/.test(id);

app.post("/api/punch", requireKiosk, (req, res) => {
  const { pin, request_id, queued_at } = req.body || {};
  if (!requestIdOk(request_id)) fail(400, "Missing request id.");
  pinLimit.check(req.ip);
  const offline = queued_at !== undefined;
  // Log rejected offline punches so the coordinator can follow up.
  const reject = (status, msg) => {
    if (offline && status !== 429) audit("offline_rejected", null, { queued_at: String(queued_at).slice(0, 30), reason: msg });
    fail(status, msg);
  };
  let at = new Date();
  if (offline) {
    at = new Date(queued_at);
    const age = Date.now() - at;
    if (!(age > -5 * 60e3 && age < 48 * 3600e3)) reject(400, "Saved punch is too old or the device clock is wrong.");
  }
  const server = typeof pin === "string" && /^\d{4}$/.test(pin) &&
    db.prepare("SELECT * FROM servers WHERE pin=? AND active=1").get(pin);
  if (!server) { pinLimit.miss(req.ip); reject(404, "PIN not recognized."); }

  let logId;
  try {
    logId = punch.immediate(server, at, offline ? "offline" : "kiosk", request_id);
  } catch (e) {
    if (e instanceof HttpError) reject(e.status, e.message);
    throw e;
  }
  const totalHours = totalFor(server.id);
  res.json({ logId, server: { first_name: server.first_name }, addedHours: 1, totalHours, tier: getTierForHours(totalHours) });
});

// "Not me?" - only the device holding the random request id can undo, for 3 minutes.
app.post("/api/punch/undo", requireKiosk, (req, res) => {
  const id = req.body?.request_id;
  if (!requestIdOk(id)) fail(400, "Missing request id.");
  const row = db.prepare("SELECT id, punched_at FROM service_logs WHERE request_id=? AND voided_at IS NULL").get(id);
  if (!row || Date.now() - new Date(row.punched_at) > 3 * 60e3) fail(409, "Too late to undo. See the coordinator.");
  db.prepare("UPDATE service_logs SET voided_at=? WHERE id=?").run(new Date().toISOString(), row.id);
  audit("kiosk_undo", row.id);
  res.json({ ok: true });
});

// ---------- Public board (opt-in only, no ids, phones or years) ----------
function daysUntil(md, today) {
  const [y, m, d] = today.split("-").map(Number);
  const [bm, bd] = md.split("-").map(Number);
  const on = (year) => {
    const last = new Date(Date.UTC(year, bm, 0)).getUTCDate(); // 02-29 -> 02-28
    return Date.UTC(year, bm - 1, Math.min(bd, last));
  };
  const now = Date.UTC(y, m - 1, d);
  return ((on(y) >= now ? on(y) : on(y + 1)) - now) / 864e5;
}

app.get("/api/board", (req, res) => {
  const rows = db.prepare(
    `SELECT s.first_name, s.last_name, s.birthday, COALESCE(SUM(l.hours),0) AS hours
     FROM servers s LEFT JOIN service_logs l ON l.server_id=s.id AND l.voided_at IS NULL
     WHERE s.active=1 AND s.public_ok=1
     GROUP BY s.id ORDER BY hours DESC, s.first_name COLLATE NOCASE`
  ).all();
  const base = (f, l, n = 1) => `${f} ${[...l].slice(0, n).join("")}.`;
  const count = {};
  for (const r of rows) count[base(r.first_name, r.last_name)] = (count[base(r.first_name, r.last_name)] || 0) + 1;
  const label = (r) => base(r.first_name, r.last_name, count[base(r.first_name, r.last_name)] > 1 ? 2 : 1);

  let rank = 0;
  const leaderboard = rows.map((r, i) => {
    if (i === 0 || r.hours !== rows[i - 1].hours) rank = i + 1; // ties share a rank
    return { rank, name: label(r), hours: r.hours, tier: getTierForHours(r.hours) };
  });

  const parents = db.prepare(
    `SELECT DISTINCT p.id, p.name, p.birthday FROM parents p JOIN servers s ON s.parent_id=p.id
     WHERE s.active=1 AND p.show_birthday=1 AND p.birthday IS NOT NULL`
  ).all();
  const shortName = (n) => {
    if (n.endsWith(" Family")) return n;
    const [first, ...rest] = n.split(/\s+/);
    return rest.length ? `${first} ${[...rest.at(-1)][0]}.` : first;
  };
  const today = localDate(new Date());
  const birthdays = [
    ...rows.filter((r) => r.birthday).map((r) => ({ label: `${label(r)} (Server)`, mmdd: r.birthday })),
    ...parents.map((p) => ({ label: `${shortName(p.name)} (Parent)`, mmdd: p.birthday }))
  ].map((b) => ({ ...b, days: daysUntil(b.mmdd, today) }))
    .filter((b) => b.days <= 60).sort((a, b) => a.days - b.days);
  res.json({ leaderboard, birthdays });
});

// ---------- Admin API ----------
const admin = express.Router();
app.use("/api/admin", requireAdmin, admin);

const findServer = (id) => db.prepare("SELECT * FROM servers WHERE id=?").get(Number(id)) || fail(404, "Server not found.");
const findLog = (id) => db.prepare("SELECT * FROM service_logs WHERE id=?").get(Number(id)) || fail(404, "Entry not found.");

admin.get("/overview", (req, res) => {
  const sid = Number(req.query.server_id) || null;
  const servers = db.prepare(
    `SELECT s.*, p.name AS parent_name, p.phone AS parent_phone, p.birthday AS parent_birthday,
       p.show_birthday AS parent_show, COALESCE(SUM(l.hours),0) AS total_hours
     FROM servers s LEFT JOIN parents p ON p.id=s.parent_id
     LEFT JOIN service_logs l ON l.server_id=s.id AND l.voided_at IS NULL
     GROUP BY s.id ORDER BY s.active DESC, s.first_name COLLATE NOCASE`
  ).all();
  // short_gap flags punches under 2 hours apart for a human to check.
  const logs = db.prepare(
    `SELECT l.id, l.server_id, l.punched_at, l.hours, l.note, l.source, l.voided_at,
       s.first_name, s.last_name,
       EXISTS(SELECT 1 FROM service_logs o WHERE o.server_id=l.server_id AND o.id<>l.id AND o.voided_at IS NULL
         AND l.source<>'admin' AND o.source<>'admin' AND abs(julianday(o.punched_at)-julianday(l.punched_at)) < 2.0/24) AS short_gap
     FROM service_logs l JOIN servers s ON s.id=l.server_id
     WHERE (@sid IS NULL OR l.server_id=@sid)
     ORDER BY l.punched_at DESC LIMIT 200`
  ).all({ sid }).map((l) => ({ ...l, local_time: timeFmt.format(new Date(l.punched_at)) }));
  const rejected = db.prepare(
    "SELECT at, detail FROM audit_log WHERE action='offline_rejected' ORDER BY id DESC LIMIT 10"
  ).all().map((r) => ({ when: timeFmt.format(new Date(r.at)), detail: r.detail }));
  res.json({ servers, logs, rejected });
});

const saveServer = db.transaction((id, body) => {
  const old = id ? findServer(id) : null;
  const first = text(body.first_name, "First name");
  const last = text(body.last_name, "Last name");
  let pin = old?.pin;
  if (!old) {
    pin = text(body.pin, "PIN", 4, false) || newPin();
    if (!/^\d{4}$/.test(pin) || weakPin(pin)) fail(400, "Choose 4 digits that are not a simple pattern.");
    if (db.prepare("SELECT 1 FROM servers WHERE pin=?").get(pin)) fail(409, "PIN already in use.");
  }
  let parentId = null;
  const tel = phone(body.parent_phone);
  if (tel) {
    const name = text(body.parent_name, "Parent name", 80, false);
    const bday = mmdd(body.parent_birthday);
    const show = body.parent_show ? 1 : 0;
    const p = db.prepare("SELECT * FROM parents WHERE phone=?").get(tel);
    if (p) {
      parentId = p.id;
      // Editing replaces parent fields. Adding a sibling only fills in what was typed.
      db.prepare("UPDATE parents SET name=?, birthday=?, show_birthday=? WHERE id=?").run(
        name || p.name, old ? bday : bday || p.birthday, old ? show : show || p.show_birthday, p.id);
    } else {
      parentId = db.prepare("INSERT INTO parents (name, phone, birthday, show_birthday) VALUES (?,?,?,?)")
        .run(name || `${last} Family`, tel, bday, show).lastInsertRowid;
    }
  }
  const values = [first, last, mmdd(body.server_birthday), parentId, body.public_ok ? 1 : 0];
  if (old) {
    db.prepare("UPDATE servers SET first_name=?, last_name=?, birthday=?, parent_id=?, public_ok=? WHERE id=?").run(...values, old.id);
    db.prepare("DELETE FROM parents WHERE id NOT IN (SELECT parent_id FROM servers WHERE parent_id IS NOT NULL)").run();
    audit("server_edit", old.id);
    return { id: old.id };
  }
  const newId = db.prepare("INSERT INTO servers (first_name,last_name,birthday,parent_id,public_ok,pin) VALUES (?,?,?,?,?,?)")
    .run(...values, pin).lastInsertRowid;
  audit("server_add", newId);
  return { id: newId, pin };
});

admin.post("/servers", (req, res) => res.json(saveServer.immediate(null, req.body || {})));
admin.put("/servers/:id", (req, res) => res.json(saveServer.immediate(req.params.id, req.body || {})));
admin.post("/servers/:id/reset-pin", (req, res) => {
  const s = findServer(req.params.id);
  const pin = newPin();
  db.prepare("UPDATE servers SET pin=? WHERE id=?").run(pin, s.id);
  audit("pin_reset", s.id);
  res.json({ pin });
});
admin.post("/servers/:id/active", (req, res) => {
  const s = findServer(req.params.id);
  const active = req.body?.active ? 1 : 0;
  db.prepare("UPDATE servers SET active=? WHERE id=?").run(active, s.id);
  audit(active ? "server_reactivate" : "server_deactivate", s.id);
  res.json({ ok: true });
});
// Permanent erase for a family's deletion request. Backups age out in 14 days.
admin.delete("/servers/:id", (req, res) => {
  const s = findServer(req.params.id);
  if (req.body?.confirm !== s.first_name) fail(400, "Type the first name exactly to confirm.");
  db.transaction(() => {
    db.prepare("DELETE FROM servers WHERE id=?").run(s.id);
    db.prepare("DELETE FROM parents WHERE id NOT IN (SELECT parent_id FROM servers WHERE parent_id IS NOT NULL)").run();
    audit("server_erase", s.id);
  })();
  res.json({ ok: true });
});

// Manual entry: forgot to punch, kiosk down, Holy Week, etc.
admin.post("/logs", (req, res) => {
  const b = req.body || {};
  const s = findServer(b.server_id);
  const date = text(b.service_date, "Date", 10);
  const at = new Date(`${date}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(at) || at.toISOString().slice(0, 10) !== date) fail(400, "Invalid date.");
  if (date > localDate(new Date())) fail(400, "Date is in the future.");
  // Noon UTC is a stable placeholder timestamp; service_date is what gets reported.
  const id = db.prepare(
    "INSERT INTO service_logs (server_id,punched_at,service_date,hours,note,source) VALUES (?,?,?,?,?,'admin')"
  ).run(s.id, at.toISOString(), date, hoursValue(b.hours), text(b.note, "Note", 200, false)).lastInsertRowid;
  audit("log_add", id);
  res.json({ id });
});
admin.patch("/logs/:id", (req, res) => {
  const l = findLog(req.params.id);
  const b = req.body || {};
  const hours = b.hours === undefined ? l.hours : hoursValue(b.hours);
  const note = b.note === undefined ? l.note : text(b.note, "Note", 200, false);
  db.prepare("UPDATE service_logs SET hours=?, note=? WHERE id=?").run(hours, note, l.id);
  audit("log_edit", l.id, { from: l.hours, to: hours });
  res.json({ ok: true });
});
admin.post("/logs/:id/void", (req, res) => {
  const l = findLog(req.params.id);
  const voided = req.body?.voided ? new Date().toISOString() : null;
  db.prepare("UPDATE service_logs SET voided_at=? WHERE id=?").run(voided, l.id);
  audit(voided ? "log_void" : "log_restore", l.id);
  res.json({ ok: true });
});

// Neutralise spreadsheet formulas, then quote.
const cell = (v) => {
  let s = String(v ?? "");
  if (typeof v !== "number" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
};
admin.get("/export.csv", (req, res) => {
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : null);
  const rows = db.prepare(
    `SELECT l.id, l.service_date, l.punched_at, l.source, s.first_name, s.last_name, l.hours, l.note
     FROM service_logs l JOIN servers s ON s.id=l.server_id
     WHERE l.voided_at IS NULL AND (@sid IS NULL OR s.id=@sid)
       AND (@from IS NULL OR l.service_date>=@from) AND (@to IS NULL OR l.service_date<=@to)
     ORDER BY s.last_name, s.first_name, l.punched_at`
  ).all({ sid: Number(req.query.server_id) || null, from: day(req.query.from), to: day(req.query.to) });
  const head = ["id", "service_date", "recorded_local", "source", "first_name", "last_name", "hours", "note"];
  const lines = rows.map((r) => [r.id, r.service_date,
    r.source === "admin" ? "" : timeFmt.format(new Date(r.punched_at)),
    r.source, r.first_name, r.last_name, r.hours, r.note].map(cell).join(","));
  res.attachment("monaguillo-hours.csv").type("text/csv; charset=utf-8");
  res.send("\uFEFF" + [head.join(","), ...lines].join("\r\n")); // BOM keeps accents in Excel
});
admin.get("/backup", async (req, res) => res.download(await backupNow()));

app.get("/healthz", (req, res) => {
  db.prepare("SELECT 1").get();
  res.send("ok");
});

// ---------- Pages (all dynamic text uses textContent, never innerHTML) ----------
function loadSprite(name) {
  const raw = fs.readFileSync(path.join(__dirname, "public", "sprites", `${name}.svg`), "utf8").trim();
  return raw.replace(/\bid="(halo-glow|body|arms|head)"/g, `id="${name}-$1"`);
}
const monaSvg = loadSprite("mona");
const guilloSvg = loadSprite("guillo");

const mascots = `<div class="mascots" aria-label="Mona and Guillo altar server sprites">
  <div class="sprite" data-sprite="mona" data-state="idle">${monaSvg}<span>Mona</span></div>
  <div class="sprite" data-sprite="guillo" data-state="idle">${guilloSvg}<span>Guillo</span></div>
</div>`;

const css = `*{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;padding:20px}
.wrap{max-width:1050px;margin:0 auto}.card{background:#1e293b;border:1px solid #334155;border-radius:14px;padding:16px;margin-bottom:16px;overflow-x:auto}
a{color:#fbbf24}.mascots{display:flex;gap:14px;flex-wrap:wrap;margin:10px 0}.sprite{display:flex;flex-direction:column;align-items:center;gap:4px;background:#111827;border:1px solid #374151;border-radius:16px;padding:8px 14px 6px;font-size:12px;font-weight:600;color:#e2e8f0;transition:border-color .25s ease,box-shadow .25s ease}
.sprite svg{width:56px;height:56px;display:block;overflow:visible}
.sprite[data-state="celebrate"]{border-color:#eab308;box-shadow:0 0 18px rgba(234,179,8,.35)}
.sprite[data-state="cooldown"]{border-color:#f87171;box-shadow:0 0 14px rgba(248,113,113,.22)}
.sprite svg .head{transform-box:fill-box;transform-origin:50% 80%}
.sprite svg .arms{transform-box:fill-box;transform-origin:50% 20%}
.sprite svg .body{transform-box:fill-box;transform-origin:50% 100%}
.sprite svg .halo-glow{transform-box:fill-box;transform-origin:50% 50%}
.sprite svg .arm-left{transform-box:fill-box;transform-origin:75% 25%}
.sprite svg .arm-right{transform-box:fill-box;transform-origin:25% 25%}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px;border-bottom:1px solid #334155}
input,select,button{font:inherit;padding:9px 12px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#f8fafc;margin:3px}
button{background:#eab308;color:#0f172a;font-weight:700;border:0;cursor:pointer;touch-action:manipulation}.badge{padding:3px 9px;border-radius:999px;color:#0f172a;font-weight:700;font-size:12px}
[hidden]{display:none!important}`;

// Shared Anime.js mascot animation helpers (respects prefers-reduced-motion).
const mascotAnim = `const A=window.anime;
const prefersReduced=()=>!!(window.matchMedia&&window.matchMedia("(prefers-reduced-motion: reduce)").matches);
let spriteAnims=[],spriteState="";
function stopSprites(){
  spriteAnims.forEach(a=>{try{a.pause();}catch{}});
  spriteAnims=[];
  const parts=document.querySelectorAll(".sprite svg,.sprite svg .head,.sprite svg .arms,.sprite svg .arm-left,.sprite svg .arm-right,.sprite svg .body,.sprite svg .halo-glow");
  if(A){A.remove(parts);A.set(parts,{translateX:0,translateY:0,rotate:0,scale:1,scaleX:1,scaleY:1});}
}
function playSprites(state){
  if(state==="idle"&&spriteState==="idle")return;
  spriteState=state;
  document.querySelectorAll(".sprite").forEach(e=>e.dataset.state=state);
  stopSprites();
  if(!A||prefersReduced())return;
  const svgs=document.querySelectorAll(".sprite svg");
  const heads=document.querySelectorAll(".sprite svg .head");
  const halos=document.querySelectorAll(".sprite svg .halo-glow");
  const armL=document.querySelectorAll(".sprite svg .arm-left");
  const armR=document.querySelectorAll(".sprite svg .arm-right");
  if(state==="idle"){
    A.set(halos,{opacity:0.28});
    svgs.forEach((el,i)=>spriteAnims.push(A.animate(el,{translateY:[0,-3.5],duration:2100,delay:i*450,alternate:true,loop:true,ease:"inOutSine"})));
    heads.forEach((el,i)=>spriteAnims.push(A.animate(el,{rotate:[-1.8,1.8],duration:2800,delay:i*500,alternate:true,loop:true,ease:"inOutSine"})));
    spriteAnims.push(A.animate(halos,{opacity:[0.2,0.38],scale:[0.97,1.04],duration:2400,alternate:true,loop:true,ease:"inOutSine"}));
  }else if(state==="celebrate"){
    svgs.forEach((el,i)=>spriteAnims.push(A.animate(el,{translateY:[0,-16,0,-9,0],scaleY:[1,1.07,0.94,1.04,1],scaleX:[1,0.95,1.06,0.97,1],duration:820,delay:i*110,ease:"outQuad",loop:2})));
    spriteAnims.push(A.animate(armL,{rotate:[0,-22,0],duration:380,alternate:true,loop:5,ease:"inOutSine"}));
    spriteAnims.push(A.animate(armR,{rotate:[0,22,0],duration:380,alternate:true,loop:5,ease:"inOutSine"}));
    spriteAnims.push(A.animate(halos,{opacity:[0.4,1,0.5],scale:[0.92,1.2,1],duration:650,alternate:true,loop:true,ease:"inOutSine"}));
  }else if(state==="shake"||state==="cooldown"){
    A.set(halos,{opacity:0.15});
    heads.forEach((el,i)=>spriteAnims.push(A.animate(el,{translateX:[0,-6,6,-4,4,-2,0],rotate:[0,-5,5,-3,3,0],duration:560,delay:i*60,ease:"inOutSine"})));
  }
}`;

// Tiny DOM helper shared by the pages.
const helper = `const $=(id)=>document.getElementById(id);
function h(tag,props,...kids){const e=Object.assign(document.createElement(tag),props||{});e.append(...kids);return e;}
async function api(url,method="GET",body){
  const r=await fetch(url,{method,headers:body?{"Content-Type":"application/json"}:{},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(8000)});
  const data=await r.json().catch(()=>({}));
  if(!r.ok) throw Object.assign(new Error(data.error||"Server error."),{status:r.status});
  return data;
}`;

const page = (res, title, body, script, extraCss = "", useAnime = false) => res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>${title}</title><style>${css}${extraCss}</style></head>
<body>${body}${useAnime ? `<script src="/vendor/anime.js" nonce="${res.locals.nonce}"></script>` : ""}<script nonce="${res.locals.nonce}">${helper}${useAnime ? mascotAnim : ""}${script}</script></body></html>`);

app.get("/", (req, res) => page(res, "Monaguillo Board", `
<div class="wrap"><h1>Monaguillo Board</h1>${mascots}<p id="msg" role="status"></p>
<div class="card"><h2>Leaderboard &amp; Tiers</h2><table><thead><tr><th>#</th><th>Server</th><th>Tier</th><th>Hours</th></tr></thead><tbody id="board"></tbody></table></div>
<div class="card"><h2>Birthdays (next 60 days)</h2><ul id="bdays"></ul></div><a href="/admin">Admin</a></div>`, `
let lastBoardSig="",lastBdaySig="";
playSprites("idle");
function staggerIn(nodes){
  if(!A||prefersReduced()||!nodes.length)return;
  A.set(nodes,{opacity:0,translateY:14});
  A.animate(nodes,{opacity:[0,1],translateY:[14,0],duration:460,delay:A.stagger(55),ease:"outCubic"});
}
async function load(){
  try{
    const d=await api("/api/board");
    const boardSig=JSON.stringify(d.leaderboard);
    const bdaySig=JSON.stringify(d.birthdays);
    if(boardSig!==lastBoardSig){
      const rows=d.leaderboard.map(r=>{
        const b=h("span",{className:"badge",textContent:r.tier.name}); b.style.background=r.tier.color;
        return h("tr",null,h("td",{textContent:r.rank}),h("td",{textContent:r.name}),h("td",null,b),h("td",{textContent:r.hours+"h"}));
      });
      $("board").replaceChildren(...rows);
      staggerIn(rows);
      lastBoardSig=boardSig;
    }
    if(bdaySig!==lastBdaySig){
      const items=d.birthdays.map(b=>h("li",{textContent:b.mmdd+" - "+b.label+(b.days===0?" (today!)":"")}));
      $("bdays").replaceChildren(...items);
      staggerIn(items);
      lastBdaySig=bdaySig;
    }
    $("msg").textContent="";
  }catch(e){$("msg").textContent="Can't refresh right now. Retrying...";}
}
load(); setInterval(load,60000);`, "", true));

const kioskCss = `body{min-height:100dvh;display:flex;justify-content:center;align-items:center;user-select:none;-webkit-user-select:none}
.kiosk{width:100%;max-width:440px;text-align:center}.mascots{justify-content:center}.sprite svg{width:84px;height:84px}
#display{display:flex;justify-content:center;gap:14px;font-size:38px;border:2px solid #334155;border-radius:16px;padding:12px;margin:12px 0;min-height:70px;align-items:center}
.pin-dot{display:inline-flex;align-items:center;justify-content:center;width:30px;height:36px;color:#475569}
.pin-dot.filled{color:#fbbf24}
#pad{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}#pad button{font-size:28px;padding:18px 0;margin:0;background:#1e293b;color:#f8fafc;border:1px solid #334155}
#pad button:disabled{opacity:.4}#status{min-height:64px;font-size:18px;font-weight:600;padding:12px}.success{color:#bbf7d0}.error{color:#fecaca}`;

app.get("/kiosk", (req, res) => page(res, "Monaguillo Kiosk", `
<div class="kiosk">${mascots}
<div id="pair" hidden><h2>Pair this device</h2><input type="password" id="key" placeholder="Kiosk key"><button id="pairBtn">Pair</button></div>
<div id="main"><h2>Punch PIN (+1 hr)</h2><div id="display" aria-live="polite" aria-label="0 of 4 digits entered"><span class="pin-dot">-</span><span class="pin-dot">-</span><span class="pin-dot">-</span><span class="pin-dot">-</span></div><div id="pad"></div></div>
<div id="status" role="status"></div><button id="undo" hidden>Not me? Undo</button><p id="pending"></p></div>`, `
const QUEUE="monaguillo.queue";
let pin="",busy=false,statusTimer,idleTimer,lastId=null,memory=[];
const newId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join("");
function readQueue(){try{return JSON.parse(localStorage.getItem(QUEUE))||memory;}catch{return memory;}}
function writeQueue(q){memory=q;try{localStorage.setItem(QUEUE,JSON.stringify(q));}catch{}
  $("pending").textContent=q.length?q.length+" punch(es) waiting for Wi-Fi":"";}
function render(popIdx){
  const dots=$("display").children;
  $("display").setAttribute("aria-label",pin.length+" of 4 digits entered");
  for(let i=0;i<4;i++){
    const filled=i<pin.length;
    dots[i].textContent=filled?"\\u25CF":"-";
    dots[i].classList.toggle("filled",filled);
  }
  if(popIdx!==undefined&&dots[popIdx]&&A&&!prefersReduced()){
    A.remove(dots[popIdx]);
    A.animate(dots[popIdx],{scale:[0.72,1.25,1],duration:220,ease:"outBack(2)"});
  }
}
function pose(s){playSprites(s);}
function clearStatus(){clearTimeout(statusTimer);$("status").textContent="";$("status").className="";$("undo").hidden=true;pose("idle");}
// The status timer never touches the PIN, so it cannot erase the next server's typing.
function show(msg,cls,state,undoable){clearStatus();$("status").textContent=msg;$("status").className=cls;pose(state);
  $("undo").hidden=!undoable;statusTimer=setTimeout(clearStatus,undoable?8000:5000);}
function needPair(){$("pair").hidden=false;$("main").hidden=true;}
function press(d,btnEl){
  if(busy)return;
  if(btnEl&&A&&!prefersReduced()){A.remove(btnEl);A.animate(btnEl,{scale:[1,0.9,1],duration:170,ease:"outBack(1.8)"});}
  clearStatus();
  let popIdx;
  if(d==="CLR")pin="";else if(d==="GO")return submit();else if(pin.length<4){popIdx=pin.length;pin+=d;}
  render(popIdx);clearTimeout(idleTimer);idleTimer=setTimeout(()=>{pin="";render();},10000);
}
async function submit(){
  if(pin.length!==4)return show("Enter 4 digits.","error","shake");
  const item={pin,request_id:newId()},at=new Date().toISOString();
  busy=true;pin="";render();document.querySelectorAll("#pad button").forEach(b=>b.disabled=true);
  try{
    const d=await api("/api/punch","POST",item);
    lastId=item.request_id;
    show("Welcome, "+d.server.first_name+"! +1.0 hr ("+d.totalHours+"h, "+d.tier.name+")","success","celebrate",true);
  }catch(e){
    if(e.status===401){needPair();show("Pair this device first.","error","shake");}
    else if(!e.status||e.status>=500){writeQueue([...readQueue(),{...item,queued_at:at}]);
      show("No connection. Saved; it will be checked and sent later.","error","idle");}
    else show(e.message,"error",e.status===409?"cooldown":"shake");
  }finally{busy=false;document.querySelectorAll("#pad button").forEach(b=>b.disabled=false);}
}
let flushing=false;
async function flush(){
  if(flushing)return;flushing=true;
  for(const item of readQueue()){
    try{await api("/api/punch","POST",item);}
    catch(e){if(![400,404,409].includes(e.status)){if(e.status===401)needPair();break;}}
    writeQueue(readQueue().filter(x=>x.request_id!==item.request_id));
  }
  flushing=false;
}
for(const d of ["1","2","3","4","5","6","7","8","9","CLR","0","GO"]){const b=h("button",{textContent:d});b.onclick=()=>press(d,b);$("pad").append(b);}
$("undo").onclick=async()=>{try{await api("/api/punch/undo","POST",{request_id:lastId});show("Undone.","success","idle");}
  catch(e){show(e.message,"error","shake");}};
$("pairBtn").onclick=async()=>{try{await api("/api/kiosk/pair","POST",{key:$("key").value});$("key").value="";
  $("pair").hidden=true;$("main").hidden=false;show("Paired.","success","idle");flush();}catch(e){show(e.message,"error","shake");}};
writeQueue(readQueue());render();playSprites("idle");flush();api("/api/kiosk/status").catch(e=>{if(e.status===401)needPair();});setInterval(flush,20000);addEventListener("online",flush);`, kioskCss, true));

app.get("/admin", (req, res) => page(res, "Monaguillo Admin", `
<div class="wrap"><h1>Monaguillo Admin</h1><p><a href="/">Public board</a></p>
<div class="card" id="login"><input type="password" id="pass" placeholder="Admin password"><button id="loginBtn">Sign in</button></div>
<div id="app" hidden>
<div class="card"><h3 id="formTitle">Add server</h3>
<input id="first_name" placeholder="First name"><input id="last_name" placeholder="Last name"><input id="pin" placeholder="PIN (blank = auto)" maxlength="4" inputmode="numeric">
<input id="server_birthday" placeholder="Server B-day MM-DD"><input id="parent_name" placeholder="Parent name"><input id="parent_phone" placeholder="Parent phone" type="tel"><input id="parent_birthday" placeholder="Parent B-day MM-DD"><br>
<label><input type="checkbox" id="public_ok"> Consent on file: show server on public board</label><br>
<label><input type="checkbox" id="parent_show"> Parent consents to birthday listing</label><br>
<button id="save">Save</button><button id="cancel">Clear</button></div>
<div class="card"><h3>Roster</h3><table><thead><tr><th>Server</th><th>PIN</th><th>Parent</th><th>Hours</th><th>Actions</th></tr></thead><tbody id="servers"></tbody></table></div>
<div class="card"><h3>Service log</h3><select id="filter"></select><input type="date" id="from" aria-label="From"><input type="date" id="to" aria-label="To"><button id="csv">Export CSV</button><button id="backup">Download backup</button><br>
<input type="date" id="mdate" aria-label="Entry date"><input type="number" id="mhours" step="0.25" value="1" aria-label="Hours"><input id="mnote" placeholder="Note"><button id="addLog">Add entry for selected server</button>
<table><thead><tr><th>When</th><th>Server</th><th>Hours</th><th>Note</th><th>Actions</th></tr></thead><tbody id="logs"></tbody></table></div>
<div class="card"><h3>Rejected offline punches</h3><ul id="rejected"></ul></div>
<button id="logout">Sign out</button></div></div>`, `
const FIELDS=["first_name","last_name","pin","server_birthday","parent_name","parent_phone","parent_birthday"];
let editing=null;
const btn=(label,fn)=>{const b=h("button",{textContent:label});b.onclick=()=>run(fn);return b;};
async function run(fn){try{await fn();}catch(e){alert(e.message);if(e.status===401){$("app").hidden=true;$("login").hidden=false;}}}
function reset(){editing=null;FIELDS.forEach(f=>$(f).value="");$("public_ok").checked=$("parent_show").checked=false;$("pin").disabled=false;$("formTitle").textContent="Add server";}
function edit(s){editing=s.id;$("first_name").value=s.first_name;$("last_name").value=s.last_name;$("pin").value="";$("pin").disabled=true;
  $("server_birthday").value=s.birthday||"";$("parent_name").value=s.parent_name||"";$("parent_phone").value=s.parent_phone||"";$("parent_birthday").value=s.parent_birthday||"";
  $("public_ok").checked=!!s.public_ok;$("parent_show").checked=!!s.parent_show;$("formTitle").textContent="Edit "+s.first_name;scrollTo(0,0);}
async function refresh(){
  const sid=$("filter").value;
  const d=await api("/api/admin/overview"+(sid?"?server_id="+sid:""));
  $("login").hidden=true;$("app").hidden=false;
  $("filter").replaceChildren(h("option",{value:"",textContent:"All servers"}),...d.servers.map(s=>h("option",{value:s.id,textContent:s.first_name+" "+s.last_name})));
  $("filter").value=sid;
  $("servers").replaceChildren(...d.servers.map(s=>h("tr",null,
    h("td",{textContent:s.first_name+" "+s.last_name+(s.active?"":" (inactive)")}),h("td",{textContent:s.pin}),
    h("td",{textContent:(s.parent_name||"-")+" "+(s.parent_phone||"")}),h("td",{textContent:s.total_hours}),
    h("td",null,btn("Edit",async()=>edit(s)),
      btn("New PIN",async()=>{if(!confirm("Replace this PIN?"))return;const r=await api("/api/admin/servers/"+s.id+"/reset-pin","POST",{});alert("New PIN: "+r.pin);await refresh();}),
      btn(s.active?"Deactivate":"Reactivate",async()=>{await api("/api/admin/servers/"+s.id+"/active","POST",{active:!s.active});await refresh();}),
      btn("Erase",async()=>{const c=prompt("Permanently erase all data. Type "+s.first_name);if(c===null)return;await api("/api/admin/servers/"+s.id,"DELETE",{confirm:c});$("filter").value="";await refresh();})))));
  $("logs").replaceChildren(...d.logs.map(l=>{
    const hours=h("input",{type:"number",step:"0.25",value:l.hours}),note=h("input",{value:l.note});
    const tr=h("tr",null,h("td",{textContent:(l.source==="admin"?l.punched_at.slice(0,10):l.local_time)+" ("+l.source+")"+(l.short_gap&&!l.voided_at?" - CHECK: under 2h apart":"")+(l.voided_at?" - VOID":"")}),
      h("td",{textContent:l.first_name+" "+l.last_name}),h("td",null,hours),h("td",null,note),
      h("td",null,btn("Save",async()=>{await api("/api/admin/logs/"+l.id,"PATCH",{hours:hours.value,note:note.value});await refresh();}),
        btn(l.voided_at?"Restore":"Void",async()=>{await api("/api/admin/logs/"+l.id+"/void","POST",{voided:!l.voided_at});await refresh();})));
    return tr;}));
  $("rejected").replaceChildren(...d.rejected.map(r=>h("li",{textContent:r.when+" "+r.detail})));
}
$("loginBtn").onclick=()=>run(async()=>{await api("/api/admin/login","POST",{password:$("pass").value});$("pass").value="";await refresh();});
$("save").onclick=()=>run(async()=>{const body={public_ok:$("public_ok").checked,parent_show:$("parent_show").checked};FIELDS.forEach(f=>body[f]=$(f).value);
  const r=await api("/api/admin/servers"+(editing?"/"+editing:""),editing?"PUT":"POST",body);if(r.pin)alert("PIN: "+r.pin);reset();await refresh();});
$("cancel").onclick=reset;
$("filter").onchange=()=>run(refresh);
$("addLog").onclick=()=>run(async()=>{if(!$("filter").value)throw new Error("Select a server first.");
  await api("/api/admin/logs","POST",{server_id:$("filter").value,service_date:$("mdate").value,hours:$("mhours").value,note:$("mnote").value});$("mnote").value="";await refresh();});
$("csv").onclick=()=>{location.href="/api/admin/export.csv?"+new URLSearchParams({server_id:$("filter").value,from:$("from").value,to:$("to").value});};
$("backup").onclick=()=>{location.href="/api/admin/backup";};
$("logout").onclick=()=>run(async()=>{await api("/api/admin/logout","POST",{});location.reload();});
refresh().catch(()=>{});`));

// ---------- Errors: JSON only, no stack traces ----------
app.use((req, res) => res.status(404).json({ error: "Not found." }));
app.use((err, req, res, next) => {
  const status = err.status || (String(err.code).startsWith("SQLITE_CONSTRAINT") ? 409 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Server error." : err.message });
});

if (require.main === module) {
  const http = app.listen(PORT, (err) => {
    if (err) throw err;
    console.log(`Monaguillo listening on port ${PORT} (${TZ})`);
  });
  const backup = () => backupNow().catch((e) => console.error("Backup failed", e));
  backup();
  setInterval(backup, 24 * 3600e3).unref();
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      http.close(() => { db.close(); process.exit(0); });
      http.closeIdleConnections();
    });
  }
}
module.exports = { app, daysUntil };
