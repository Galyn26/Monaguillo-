const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { db, getTierForHours, audit, backupNow, DB_FILE, ASSIGNED_MASSES } = require("./db");

// ---------- Configuration (fail fast, no default secrets) ----------
const { KIOSK_KEY = "", ADMIN_PASS = "" } = process.env;
if (KIOSK_KEY.length < 16 || ADMIN_PASS.length < 12) {
  throw new Error("Set KIOSK_KEY (16+ chars) and ADMIN_PASS (12+ chars).");
}
const PORT = process.env.PORT || 3000;
const TZ = process.env.PARISH_TZ || "America/New_York";
const zoneNameFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "short" });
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
const timeFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", timeZoneName: "short"
});
const parishTimeLabel = (date = new Date()) =>
  `${TZ} (${zoneNameFmt.formatToParts(date).find((part) => part.type === "timeZoneName").value})`;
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
app.get("/api/kiosk/status", requireKiosk, (req, res) => res.json({ ok: true, timezone: TZ }));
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
  const mentorTier = server.is_mentor
    ? db.prepare("SELECT name, min_hours, color FROM tiers WHERE name=?").get("Master of Ceremonies")
    : null;
  res.json({
    logId, server: { first_name: server.first_name, assigned_mass: server.assigned_mass },
    addedHours: 1, totalHours, tier: mentorTier || getTierForHours(totalHours)
  });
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
    `SELECT s.first_name, s.last_name, s.birthday, s.assigned_mass, s.is_mentor, s.is_adult,
       COALESCE(SUM(l.hours),0) AS hours
     FROM servers s LEFT JOIN service_logs l ON l.server_id=s.id AND l.voided_at IS NULL
     WHERE s.active=1 AND s.public_ok=1
     GROUP BY s.id ORDER BY hours DESC, s.first_name COLLATE NOCASE`
  ).all();
  const base = (f, l, n = 1) => `${f} ${[...l].slice(0, n).join("")}.`;
  const counts = new Map();
  for (const r of rows) {
    const key = base(r.first_name, r.last_name);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const label = (r) => {
    const key = base(r.first_name, r.last_name);
    return base(r.first_name, r.last_name, counts.get(key) > 1 ? 2 : 1);
  };

  const rankRows = (servers) => {
    let rank = 0;
    return servers.map((r, i) => {
      if (i === 0 || r.hours !== servers[i - 1].hours) rank = i + 1;
      return { rank, name: label(r), hours: r.hours, tier: getTierForHours(r.hours) };
    });
  };
  const leaderboard = rankRows(rows.filter((r) => !r.is_mentor));
  const mentorLeaderboard = rankRows(rows.filter((r) => r.is_mentor));
  const massBoard = ASSIGNED_MASSES.map((mass) => ({
    mass,
    servers: rows.filter((r) => r.assigned_mass === mass)
      .sort((a, b) => a.first_name.localeCompare(b.first_name) || a.last_name.localeCompare(b.last_name))
      .map((r) => ({
        name: label(r),
        is_mentor: Boolean(r.is_mentor),
        is_adult: Boolean(r.is_adult)
      }))
  }));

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
  res.json({ leaderboard, mentor_leaderboard: mentorLeaderboard, mass_board: massBoard, birthdays });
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
  ).all().map(({ affiliation, ...server }) => server);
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
  res.json({ servers, logs, rejected, timezone: TZ, timezone_label: parishTimeLabel() });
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
  const isAdult = body.is_adult === true || body.is_adult === 1 || body.is_adult === "true";
  const isMentor = body.is_mentor === undefined
    ? Boolean(old?.is_mentor)
    : body.is_mentor === true || body.is_mentor === 1 || body.is_mentor === "true";
  const assignedMass = text(body.assigned_mass, "Assigned Mass", 80, false);
  if (assignedMass && !ASSIGNED_MASSES.includes(assignedMass)) {
    fail(400, "Choose an assigned Mass from the parish schedule.");
  }
  let parentId = old?.parent_id ?? null;
  let adultPhone = old?.adult_phone ?? null;
  let adultEmail = old?.adult_email ?? null;
  let adultAcknowledged = old?.adult_acknowledged ?? 0;
  if (isAdult) {
    adultPhone = phone(body.adult_phone);
    adultEmail = text(body.adult_email, "Adult email", 254, false).toLowerCase() || null;
    if (adultEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adultEmail)) fail(400, "Enter a valid adult email.");
    if (!adultPhone && !adultEmail) fail(400, "Adult phone or email is required.");
    if (body.adult_acknowledged !== true) fail(400, "Adult volunteer acknowledgment is required.");
    adultAcknowledged = 1;
  } else {
    const tel = phone(body.parent_phone);
    const name = text(body.parent_name, "Guardian name", 80, false);
    if (!tel || !name) fail(400, "Guardian name and phone are required for servers under 18.");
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
        .run(name, tel, bday, show).lastInsertRowid;
    }
  }
  const values = [
    first, last, mmdd(body.server_birthday), parentId, body.public_ok ? 1 : 0,
    isMentor ? 1 : 0, isAdult ? 1 : 0, assignedMass, adultPhone, adultEmail, adultAcknowledged
  ];
  if (old) {
    db.prepare(`UPDATE servers SET first_name=?, last_name=?, birthday=?, parent_id=?, public_ok=?,
      is_mentor=?, is_adult=?, assigned_mass=?, adult_phone=?, adult_email=?, adult_acknowledged=? WHERE id=?`)
      .run(...values, old.id);
    audit("server_edit", old.id);
    return { id: old.id };
  }
  const newId = db.prepare(`INSERT INTO servers
    (first_name,last_name,birthday,parent_id,public_ok,is_mentor,is_adult,assigned_mass,adult_phone,adult_email,adult_acknowledged,pin)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(...values, pin).lastInsertRowid;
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
admin.delete("/logs/:id", (req, res) => {
  const l = findLog(req.params.id);
  db.transaction(() => {
    audit("log_delete", l.id, { server_id: l.server_id, service_date: l.service_date, hours: l.hours });
    db.prepare("DELETE FROM service_logs WHERE id=?").run(l.id);
  })();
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
  const head = ["id", "service_date", `recorded_at (${TZ})`, "source", "first_name", "last_name", "hours", "note"];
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

const emblemSvg = `<svg class="emblem" viewBox="0 0 36 42" width="32" height="38" aria-hidden="true">
  <path d="M4 39 V19 Q4 5 18 2 Q32 5 32 19 V39 Z" fill="none" stroke="currentColor" stroke-width="1.6"/>
  <path d="M8 36 V20 Q8 9.5 18 7 Q28 9.5 28 20 V36" fill="none" stroke="currentColor" stroke-width="0.9" opacity="0.55"/>
  <path d="M18 13 v16 M12.5 18.5 h11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
  <circle cx="18" cy="18.5" r="1.4" fill="#f3d999"/>
</svg>`;

const stageArchSvg = `<svg class="stage-arch" viewBox="0 0 420 210" preserveAspectRatio="none" aria-hidden="true">
  <path d="M14 206 V108 Q14 28 210 6 Q406 28 406 108 V206" fill="none" stroke="currentColor" stroke-width="1.3" opacity="0.34"/>
  <path d="M26 206 V112 Q26 42 210 20 Q394 42 394 112 V206" fill="none" stroke="currentColor" stroke-width="0.8" opacity="0.22" stroke-dasharray="3 5"/>
  <path d="M210 6 l3.5 7 -3.5 7 -3.5 -7 z" fill="currentColor" opacity="0.45"/>
</svg>`;

const candleMarkup = (side) => `<div class="candle candle-${side}" aria-hidden="true">
  <div class="candle-flame">
    <svg viewBox="0 0 24 38" width="22" height="34">
      <circle cx="12" cy="22" r="11" fill="#f5b84b" opacity="0.22"/>
      <path d="M12 3 C18 13 20 22 12 31 C4 22 6 13 12 3 Z" fill="#f5be58"/>
      <path d="M12 11 C15.2 17 16 22 12 28 C8 22 8.8 17 12 11 Z" fill="#fff4cf"/>
    </svg>
  </div>
  <div class="candle-wick"></div>
  <div class="candle-wax"></div>
  <div class="candle-cup"></div>
  <div class="candle-stem"></div>
  <div class="candle-base"></div>
</div>`;

const header = (active, compact = false) => `<header class="sacristy-header${compact ? " compact" : ""}">
  <a class="brand" href="/">
    ${emblemSvg}
    <span class="brand-text">
      <span class="brand-title">Monaguillo</span>
      <span class="brand-sub">Sacristy Hub</span>
    </span>
  </a>
  <nav class="sacristy-nav" aria-label="Primary navigation">
    <a href="/"${active === "board" ? ' aria-current="page"' : ""}>Board</a>
    <a href="/kiosk"${active === "kiosk" ? ' aria-current="page"' : ""}>Kiosk</a>
    <a href="/admin"${active === "admin" ? ' aria-current="page"' : ""}>Admin</a>
  </nav>
</header>`;

const mascots = `<div class="sacristy-stage" data-state="idle" aria-label="Mona and Guillo altar server portrait stage">
  ${stageArchSvg}
  ${candleMarkup("left")}
  <div class="mascots">
    <div class="sprite" data-sprite="mona" data-state="idle">
      <div class="sprite-niche">${monaSvg}</div>
      <span class="sprite-plate">Mona</span>
    </div>
    <div class="sprite" data-sprite="guillo" data-state="idle">
      <div class="sprite-niche">${guilloSvg}</div>
      <span class="sprite-plate">Guillo</span>
    </div>
  </div>
  ${candleMarkup("right")}
</div>`;

const css = `:root{
  --bg:#14100d;
  --bg-deep:#0d0a08;
  --surface:rgba(33,26,21,.92);
  --surface-strong:rgba(24,19,15,.96);
  --surface-inset:rgba(12,9,7,.72);
  --brass:#d4af63;
  --brass-bright:#f3d999;
  --brass-dim:#9f7a38;
  --brass-line:rgba(212,175,99,.28);
  --brass-line-soft:rgba(212,175,99,.15);
  --ivory:#f5ede0;
  --parchment:#d6c7ad;
  --muted:#9f8f76;
  --burgundy:#7a2936;
  --burgundy-bright:#b4495a;
  --burgundy-soft:#f3c4cb;
  --sage:#2d4f3d;
  --sage-soft:#cdebd6;
  --serif:"Palatino Linotype","Book Antiqua",Palatino,"Iowan Old Style","URW Palladio L",Georgia,serif;
  --sans:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;
}
*{box-sizing:border-box}
html{background:var(--bg-deep)}
body{
  margin:0;min-height:100dvh;color:var(--ivory);font-family:var(--sans);font-size:15px;line-height:1.48;
  background:
    radial-gradient(64% 48% at 50% -6%,rgba(212,163,76,.19),rgba(212,163,76,.04) 48%,transparent 76%),
    radial-gradient(45% 42% at 12% 28%,rgba(148,79,40,.11),transparent 72%),
    radial-gradient(45% 42% at 88% 30%,rgba(122,41,54,.12),transparent 72%),
    radial-gradient(85% 65% at 50% 108%,rgba(10,7,6,.95),transparent 65%),
    radial-gradient(rgba(243,217,153,.04) 1px,transparent 1px),
    linear-gradient(180deg,#1a1410 0%,var(--bg) 52%,var(--bg-deep) 100%);
  background-size:100% 100%,100% 100%,100% 100%,100% 100%,22px 22px,100% 100%;
  padding:18px 20px 36px;
}
a{color:var(--brass-bright);text-decoration:none}
a:hover{text-decoration:underline;text-underline-offset:3px}
h1,h2,h3,legend{font-family:var(--serif);font-weight:600;letter-spacing:.015em;color:var(--ivory);margin:0}
h1{font-size:clamp(1.65rem,3vw,2.2rem);line-height:1.15}
h2{font-size:1.3rem;margin-bottom:12px}
h3{font-size:1.16rem;margin-bottom:12px}
.wrap{max-width:1060px;margin:0 auto}

/* Header */
.sacristy-header{
  display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;
  padding:10px 4px 16px;margin:0 auto 20px;max-width:1060px;
  border-bottom:1px solid var(--brass-line);position:relative;
}
.sacristy-header::after{
  content:"";position:absolute;left:50%;bottom:-4px;width:7px;height:7px;transform:translateX(-50%) rotate(45deg);
  background:var(--bg);border:1px solid var(--brass);
}
.sacristy-header.compact{padding:6px 4px 12px;margin-bottom:14px}
.brand{display:inline-flex;align-items:center;gap:11px;color:var(--ivory);text-decoration:none}
.brand:hover{text-decoration:none}
.emblem{color:var(--brass);flex-shrink:0;filter:drop-shadow(0 0 10px rgba(212,175,99,.25))}
.brand-text{display:flex;flex-direction:column;line-height:1.08}
.brand-title{font-family:var(--serif);font-size:1.35rem;font-weight:600;letter-spacing:.03em;color:var(--ivory)}
.brand-sub{font-size:.66rem;text-transform:uppercase;letter-spacing:.22em;color:var(--brass);margin-top:2px}
.sacristy-nav{display:inline-flex;align-items:center;gap:6px}
.sacristy-nav a{
  font-size:.78rem;text-transform:uppercase;letter-spacing:.14em;color:var(--parchment);
  padding:6px 12px;border-radius:999px;border:1px solid transparent;transition:all .2s ease;
}
.sacristy-nav a:hover{color:var(--brass-bright);border-color:var(--brass-line-soft);background:rgba(212,175,99,.07);text-decoration:none}
.sacristy-nav a[aria-current="page"]{
  color:var(--brass-bright);border-color:var(--brass-line);
  background:linear-gradient(180deg,rgba(212,175,99,.16),rgba(212,175,99,.06));
}

/* Surfaces & Editorial Dividers */
.card{
  background:linear-gradient(180deg,rgba(38,30,24,.9),rgba(22,17,14,.95));
  border:1px solid var(--brass-line);border-radius:14px;padding:20px 22px;margin-bottom:18px;overflow-x:auto;
  box-shadow:0 16px 34px rgba(0,0,0,.38),inset 0 1px 0 rgba(245,233,200,.08);
  position:relative;
}
.card-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px;padding-bottom:10px;border-bottom:1px solid var(--brass-line-soft)}
.card-head h2,.card-head h3{margin:0}
.kicker{font-size:.7rem;text-transform:uppercase;letter-spacing:.18em;color:var(--brass);font-weight:600}
.muted{color:var(--muted);font-size:.86rem}
.rule{display:flex;align-items:center;justify-content:center;gap:10px;margin:10px auto 18px;max-width:260px;color:var(--brass)}
.rule::before,.rule::after{content:"";height:1px;flex:1;background:linear-gradient(90deg,transparent,var(--brass-line),transparent)}
.hero-intro{text-align:center;margin:2px auto 16px;max-width:620px}
.hero-intro p{margin:6px 0 0;color:var(--parchment);font-size:.94rem}

/* Arched Lectern Portrait Stage */
.sacristy-stage{
  position:relative;display:flex;align-items:flex-end;justify-content:center;gap:14px;
  max-width:520px;margin:0 auto 20px;padding:24px 20px 18px;
  border-radius:180px 180px 18px 18px / 96px 96px 18px 18px;
  background:
    radial-gradient(65% 58% at 50% 42%,rgba(232,188,92,.14),rgba(130,78,34,.05) 58%,transparent 80%),
    linear-gradient(180deg,rgba(42,33,25,.92) 0%,rgba(23,18,14,.97) 100%);
  border:1px solid rgba(212,175,99,.34);
  box-shadow:0 18px 42px rgba(0,0,0,.46),inset 0 1px 0 rgba(245,233,200,.12),inset 0 -18px 28px rgba(0,0,0,.35);
  transition:border-color .35s ease,box-shadow .35s ease;
}
.sacristy-stage[data-state="celebrate"]{
  border-color:rgba(243,217,153,.78);
  box-shadow:0 18px 48px rgba(0,0,0,.46),0 0 38px rgba(212,175,99,.28),inset 0 0 32px rgba(243,217,153,.11);
}
.sacristy-stage[data-state="cooldown"],.sacristy-stage[data-state="shake"]{
  border-color:rgba(180,73,90,.55);
  box-shadow:0 18px 42px rgba(0,0,0,.48),0 0 26px rgba(122,41,54,.28),inset 0 0 24px rgba(122,41,54,.16);
}
.stage-arch{position:absolute;inset:0;width:100%;height:100%;color:var(--brass);pointer-events:none}
.mascots{position:relative;z-index:2;display:flex;gap:14px;align-items:flex-end;justify-content:center}
.sprite{
  display:flex;flex-direction:column;align-items:center;
  transition:border-color .3s ease,box-shadow .3s ease,transform .3s ease;
}
.sprite-niche{
  position:relative;padding:10px 8px 0;
  border-radius:78px 78px 8px 8px;
  background:
    radial-gradient(75% 65% at 50% 42%,rgba(243,217,153,.12),transparent 72%),
    linear-gradient(180deg,rgba(19,14,11,.85),rgba(28,22,17,.94));
  border:1px solid var(--brass-line);
  box-shadow:inset 0 4px 12px rgba(0,0,0,.45),0 6px 14px rgba(0,0,0,.35);
  overflow:visible;
}
.sprite[data-state="celebrate"] .sprite-niche{
  border-color:var(--brass-bright);
  box-shadow:0 0 24px rgba(212,175,99,.38),inset 0 0 18px rgba(243,217,153,.16);
}
.sprite[data-state="cooldown"] .sprite-niche,.sprite[data-state="shake"] .sprite-niche{
  border-color:rgba(180,73,90,.62);
  box-shadow:0 0 18px rgba(122,41,54,.3),inset 0 4px 12px rgba(0,0,0,.5);
}
.sprite svg{width:106px;height:122px;display:block;overflow:visible}
.sprite-plate{
  margin-top:-1px;min-width:96px;text-align:center;padding:3px 12px;
  font-family:var(--serif);font-size:.8rem;letter-spacing:.08em;color:var(--brass-bright);
  background:linear-gradient(180deg,#2d2219,#1a1410);
  border:1px solid var(--brass-line);border-radius:4px;
  box-shadow:0 3px 8px rgba(0,0,0,.38);
}
.sprite svg .head{transform-box:fill-box;transform-origin:50% 80%}
.sprite svg .arms{transform-box:fill-box;transform-origin:50% 20%}
.sprite svg .body{transform-box:fill-box;transform-origin:50% 100%}
.sprite svg .halo-glow{transform-box:fill-box;transform-origin:50% 50%}
.sprite svg .arm-left{transform-box:fill-box;transform-origin:75% 25%}
.sprite svg .arm-right{transform-box:fill-box;transform-origin:25% 25%}

/* Flanking Brass Candles */
.candle{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;padding-bottom:6px;flex-shrink:0}
.candle-flame{transform-origin:50% 85%;margin-bottom:-7px;filter:drop-shadow(0 0 8px rgba(245,190,88,.65))}
.candle-flame svg{display:block;width:22px;height:34px}
.candle-wick{width:1.6px;height:5px;background:#241c17;border-radius:1px}
.candle-wax{
  width:11px;height:44px;border-radius:2px 2px 1px 1px;
  background:linear-gradient(90deg,#d8ccb5 0%,#fbf5e7 46%,#cbbba0 100%);
  box-shadow:inset 0 2px 4px rgba(180,120,40,.18);
}
.candle-cup{
  width:20px;height:5px;border-radius:0 0 5px 5px;
  background:linear-gradient(90deg,#7c5b24,#e3be72 50%,#7c5b24);
  border-top:1px solid rgba(255,244,207,.5);
}
.candle-stem{width:5px;height:18px;background:linear-gradient(90deg,#6e4e1c,#d9b465 52%,#6e4e1c)}
.candle-base{width:24px;height:6px;border-radius:50% 50% 3px 3px;background:linear-gradient(90deg,#6e4e1c,#e3be72 50%,#6e4e1c);box-shadow:0 3px 6px rgba(0,0,0,.5)}

/* Tables & Tabular Numerals */
table{width:100%;border-collapse:collapse;font-size:.92rem;font-variant-numeric:tabular-nums}
th{
  text-align:left;padding:9px 10px;border-bottom:1px solid var(--brass-line);
  font-size:.69rem;text-transform:uppercase;letter-spacing:.15em;color:var(--brass);font-weight:600;
}
td{text-align:left;padding:10px;border-bottom:1px solid rgba(212,175,99,.11);color:var(--ivory);vertical-align:middle}
tbody tr:last-child td{border-bottom:0}
tbody tr:hover td{background:rgba(212,175,99,.045)}
.num{font-variant-numeric:tabular-nums}
.rank-cell{font-family:var(--serif);font-size:1.08rem;color:var(--brass-bright);width:48px}
.hours-cell{font-family:var(--serif);font-weight:600;color:var(--ivory);white-space:nowrap}

/* Badges & Notes */
.badge{
  display:inline-block;padding:3px 10px;border-radius:999px;color:#140f0b;
  font-weight:700;font-size:.68rem;letter-spacing:.03em;white-space:nowrap;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.35);
}
.adult-badge{margin-left:7px;background:#e3be72}
.timezone-badge{display:inline-block;padding:5px 10px;border:1px solid var(--brass-line-soft);border-radius:999px;margin:0 0 10px}
.empty-note{
  text-align:center;padding:24px 16px;color:var(--parchment);font-family:var(--serif);font-style:italic;
  background:rgba(16,12,9,.45);border:1px dashed var(--brass-line);border-radius:10px;
}
.bday-list{list-style:none;padding:0;margin:0}
.bday-list li{
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  padding:10px 4px;border-bottom:1px solid rgba(212,175,99,.12);color:var(--ivory);font-variant-numeric:tabular-nums;
}
.bday-list li:last-child{border-bottom:0}
.bday-list li.empty-item{display:block;border-bottom:0;padding:0}
.status-line{text-align:center;min-height:22px;color:var(--burgundy-soft);font-size:.88rem;margin:0 0 10px}

/* Board two-column layout */
.board-grid{display:grid;grid-template-columns:1.55fr 1fr;gap:18px;align-items:start}
.mass-board{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:9px}
.mass-group{min-width:0;padding:10px;border:1px solid var(--brass-line-soft);border-radius:9px;background:rgba(16,12,9,.32)}
.mass-group h3{margin:0 0 7px;color:var(--brass-bright);font-size:.76rem;line-height:1.35}
.mass-server-list{list-style:none;padding:0;margin:0}
.mass-server-list li{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:5px 0;border-top:1px solid rgba(212,175,99,.1)}
.mass-name{font-size:.8rem;white-space:nowrap}
.mass-tags{display:flex;gap:4px;flex-shrink:0}
.mass-tag{font-size:.54rem;padding:2px 6px;letter-spacing:0}
.mentor-tag{background:#c084fc}.adult-tag{background:#e3be72}
.mass-empty{margin:0;color:var(--muted);font-size:.74rem;font-style:italic}
@media(max-width:780px){.board-grid{grid-template-columns:1fr}.candle{display:none}.sacristy-stage{padding:18px 14px 14px}.sprite svg{width:92px;height:106px}}

/* Forms & Buttons */
input,select,button{
  font:inherit;font-size:.92rem;padding:9px 12px;border-radius:8px;
  border:1px solid var(--brass-line);background:var(--surface-inset);color:var(--ivory);margin:0;
  transition:border-color .18s ease,box-shadow .18s ease,background .18s ease;
}
input::placeholder{color:var(--muted)}
input:focus,select:focus,button:focus-visible{outline:none;border-color:var(--brass-bright);box-shadow:0 0 0 2px rgba(212,175,99,.22)}
input:disabled{opacity:.48;cursor:not-allowed}
button{
  background:linear-gradient(180deg,#e0be72,#b78b3b);color:#17110c;font-weight:700;
  border:1px solid rgba(243,217,153,.5);cursor:pointer;touch-action:manipulation;
  box-shadow:0 3px 10px rgba(0,0,0,.32),inset 0 1px 0 rgba(255,248,220,.45);
}
button:hover:not(:disabled){background:linear-gradient(180deg,#edd08a,#c79947)}
button.btn-ghost{
  background:rgba(36,28,22,.82);color:var(--parchment);border:1px solid var(--brass-line);box-shadow:none;font-weight:600;
}
button.btn-ghost:hover:not(:disabled){border-color:var(--brass-bright);color:var(--ivory);background:rgba(52,40,31,.9)}
button.btn-danger{
  background:linear-gradient(180deg,rgba(122,41,54,.85),rgba(84,27,36,.95));
  color:var(--burgundy-soft);border:1px solid rgba(180,73,90,.55);box-shadow:none;font-weight:600;
}
button.btn-danger:hover:not(:disabled){background:linear-gradient(180deg,rgba(148,51,67,.92),rgba(104,33,44,.98));color:#fff}
button.btn-sm{padding:6px 10px;font-size:.8rem}
.actions{display:flex;gap:6px;flex-wrap:wrap}

/* Admin Layout */
.login-card{max-width:420px;margin:34px auto;text-align:center;padding:28px 26px}
.login-card p{color:var(--parchment);margin:6px 0 18px;font-size:.9rem}
.login-row{display:flex;gap:8px;justify-content:center;flex-wrap:wrap}
.login-row input{flex:1;min-width:190px}
.form-sections{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin-bottom:14px}
@media(max-width:860px){.form-sections{grid-template-columns:1fr}}
fieldset.form-group{
  margin:0;padding:14px 14px 12px;border:1px solid var(--brass-line-soft);border-radius:10px;
  background:rgba(16,12,9,.46);display:flex;flex-direction:column;gap:10px;min-width:0;
}
fieldset.form-group legend{
  padding:0 7px;font-size:.76rem;text-transform:uppercase;letter-spacing:.16em;color:var(--brass);font-family:var(--sans);font-weight:700;
}
.field{display:flex;flex-direction:column;gap:4px}
.field label{font-size:.75rem;color:var(--parchment);letter-spacing:.03em}
.consent-list{display:flex;flex-direction:column;gap:8px;margin-top:4px;padding-top:8px;border-top:1px solid var(--brass-line-soft)}
label.check{display:flex;align-items:flex-start;gap:8px;font-size:.83rem;color:var(--parchment);cursor:pointer;line-height:1.35}
label.check input{margin-top:2px;accent-color:var(--brass);padding:0}
.form-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px}
.toolbar.manual{padding:10px 12px;border-radius:10px;background:rgba(16,12,9,.42);border:1px solid var(--brass-line-soft);margin-bottom:14px}
.toolbar input[type="date"]{min-width:138px}
.toolbar input[type="number"]{width:92px}
.toolbar input#mnote{flex:1;min-width:150px}
.log-table input{width:100%;padding:6px 8px;font-size:.85rem}
.log-table input[type="number"]{width:76px}
.pin-pill{font-family:var(--serif);font-variant-numeric:tabular-nums;letter-spacing:.12em;color:var(--brass-bright);background:rgba(212,175,99,.1);padding:2px 8px;border-radius:6px;border:1px solid var(--brass-line-soft)}
.admin-footer{display:flex;justify-content:flex-end;margin-top:6px}
.rejected-list{list-style:none;padding:0;margin:0}
.rejected-list li{padding:8px 4px;border-bottom:1px solid rgba(212,175,99,.12);font-size:.86rem;color:var(--parchment);font-variant-numeric:tabular-nums}
.rejected-list li:last-child{border-bottom:0}
.rejected-list li.empty-item{border-bottom:0;padding:0}
[hidden]{display:none!important}`;

// Shared Anime.js mascot animation helpers (respects prefers-reduced-motion).
const mascotAnim = `const A=window.anime;
const prefersReduced=()=>!!(window.matchMedia&&window.matchMedia("(prefers-reduced-motion: reduce)").matches);
let spriteAnims=[],spriteState="";
function stopSprites(){
  spriteAnims.forEach(a=>{try{a.pause();}catch{}});
  spriteAnims=[];
  const parts=document.querySelectorAll(".sprite svg,.sprite svg .head,.sprite svg .arms,.sprite svg .arm-left,.sprite svg .arm-right,.sprite svg .body,.sprite svg .halo-glow,.candle-flame");
  if(A){A.remove(parts);A.set(parts,{translateX:0,translateY:0,rotate:0,scale:1,scaleX:1,scaleY:1});}
}
function playSprites(state){
  if(state==="idle"&&spriteState==="idle")return;
  spriteState=state;
  document.querySelectorAll(".sprite,.sacristy-stage").forEach(e=>e.dataset.state=state);
  stopSprites();
  if(!A||prefersReduced())return;
  const svgs=document.querySelectorAll(".sprite svg");
  const heads=document.querySelectorAll(".sprite svg .head");
  const halos=document.querySelectorAll(".sprite svg .halo-glow");
  const armL=document.querySelectorAll(".sprite svg .arm-left");
  const armR=document.querySelectorAll(".sprite svg .arm-right");
  const flames=document.querySelectorAll(".candle-flame");
  if(state==="idle"){
    A.set(halos,{opacity:0.3});
    svgs.forEach((el,i)=>spriteAnims.push(A.animate(el,{translateY:[0,-3.5],duration:2200,delay:i*480,alternate:true,loop:true,ease:"inOutSine"})));
    heads.forEach((el,i)=>spriteAnims.push(A.animate(el,{rotate:[-1.8,1.8],duration:2900,delay:i*520,alternate:true,loop:true,ease:"inOutSine"})));
    spriteAnims.push(A.animate(halos,{opacity:[0.22,0.4],scale:[0.97,1.04],duration:2500,alternate:true,loop:true,ease:"inOutSine"}));
    flames.forEach((el,i)=>spriteAnims.push(A.animate(el,{scaleY:[0.95,1.12,0.98,1.06],rotate:[-2.5,2.2,-1.6,1.8],opacity:[0.84,1,0.88,0.96],duration:1900+i*240,loop:true,ease:"inOutSine"})));
  }else if(state==="celebrate"){
    svgs.forEach((el,i)=>spriteAnims.push(A.animate(el,{translateY:[0,-16,0,-9,0],scaleY:[1,1.06,0.95,1.04,1],scaleX:[1,0.96,1.05,0.97,1],duration:820,delay:i*110,ease:"outQuad",loop:2})));
    spriteAnims.push(A.animate(armL,{rotate:[0,-22,0],duration:380,alternate:true,loop:5,ease:"inOutSine"}));
    spriteAnims.push(A.animate(armR,{rotate:[0,22,0],duration:380,alternate:true,loop:5,ease:"inOutSine"}));
    spriteAnims.push(A.animate(halos,{opacity:[0.42,1,0.55],scale:[0.94,1.18,1],duration:640,alternate:true,loop:true,ease:"inOutSine"}));
    flames.forEach((el,i)=>spriteAnims.push(A.animate(el,{scaleY:[1,1.36,1.12],scaleX:[1,1.16,1.02],opacity:[0.9,1,0.94],duration:520,delay:i*70,alternate:true,loop:true,ease:"inOutSine"})));
  }else if(state==="shake"||state==="cooldown"){
    A.set(halos,{opacity:0.16});
    heads.forEach((el,i)=>spriteAnims.push(A.animate(el,{translateX:[0,-6,6,-4,4,-2,0],rotate:[0,-5,5,-3,3,0],duration:560,delay:i*60,ease:"inOutSine"})));
    flames.forEach((el)=>spriteAnims.push(A.animate(el,{scaleY:[1,0.74,0.88],opacity:[0.85,0.48,0.68],duration:620,ease:"inOutSine"})));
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

app.get("/", (req, res) => page(res, "Monaguillo Board", `${header("board")}
<div class="wrap">
  <div class="hero-intro">
    <h1>Altar Server Ledger</h1>
    <p>Service hours, liturgical ranks, and upcoming celebrations across the parish.</p>
  </div>
  <div class="rule" aria-hidden="true">&#10022;</div>
  ${mascots}
  <p id="msg" class="status-line" role="status"></p>
  <div class="board-grid">
    <section class="card">
      <div class="card-head"><h2>Leaderboard &amp; Tiers</h2><span class="kicker">Consented Roster</span></div>
      <table>
        <thead><tr><th>#</th><th>Server</th><th>Tier</th><th>Hours</th></tr></thead>
        <tbody id="board"></tbody>
      </table>
    </section>
    <section class="card">
      <div class="card-head"><h2>Upcoming Birthdays</h2><span class="kicker">Next 60 Days</span></div>
      <ul id="bdays" class="bday-list"></ul>
    </section>
  </div>
  <div class="board-grid">
    <section class="card">
      <div class="card-head"><h2>Mentor Leaderboard</h2><span class="kicker">Veteran Servers</span></div>
      <table>
        <thead><tr><th>#</th><th>Mentor</th><th>Tier</th><th>Hours</th></tr></thead>
        <tbody id="mentorBoard"></tbody>
      </table>
    </section>
    <section class="card">
      <div class="card-head"><h2>Assigned Mass Board</h2><span class="kicker">Parish Schedule</span></div>
      <div id="massBoard" class="mass-board"></div>
    </section>
  </div>
</div>`, `
let lastBoardSig="",lastMentorSig="",lastMassSig="",lastBdaySig="";
playSprites("idle");
function staggerIn(nodes){
  if(!A||prefersReduced()||!nodes.length)return;
  A.set(nodes,{opacity:0,translateY:14});
  A.animate(nodes,{opacity:[0,1],translateY:[14,0],duration:460,delay:A.stagger(55),ease:"outCubic"});
}
function renderRanking(target,rows,emptyText){
  const nodes=rows.length?rows.map(r=>{
    const badge=h("span",{className:"badge",textContent:r.tier.name});badge.style.background=r.tier.color;
    return h("tr",null,h("td",{className:"rank-cell",textContent:r.rank}),
      h("td",{textContent:r.name}),h("td",null,badge),
      h("td",{className:"hours-cell",textContent:r.hours+"h"}));
  }):[h("tr",null,h("td",{colSpan:4},h("div",{className:"empty-note",textContent:emptyText})))];
  $(target).replaceChildren(...nodes);staggerIn(nodes);
}
function renderMassBoard(groups){
  const cards=groups.map(group=>{
    const servers=group.servers.length?h("ul",{className:"mass-server-list"},
      ...group.servers.map(server=>h("li",null,
        h("span",{className:"mass-name",textContent:server.name}),
        h("span",{className:"mass-tags"},
          ...(server.is_mentor?[h("span",{className:"badge mass-tag mentor-tag",textContent:"Mentor"})]:[]),
          ...(server.is_adult?[h("span",{className:"badge mass-tag adult-tag",textContent:"18+"})]:[]))))):
      h("p",{className:"mass-empty",textContent:"No servers assigned"});
    return h("section",{className:"mass-group"},h("h3",{textContent:group.mass}),servers);
  });
  $("massBoard").replaceChildren(...cards);staggerIn(cards);
}
async function load(){
  try{
    const d=await api("/api/board");
    const boardSig=JSON.stringify(d.leaderboard);
    const mentorSig=JSON.stringify(d.mentor_leaderboard);
    const massSig=JSON.stringify(d.mass_board);
    const bdaySig=JSON.stringify(d.birthdays);
    if(boardSig!==lastBoardSig){
      renderRanking("board",d.leaderboard,"No altar servers have opted in to the public board yet. The ledger awaits its first consented entry.");
      lastBoardSig=boardSig;
    }
    if(mentorSig!==lastMentorSig){
      renderRanking("mentorBoard",d.mentor_leaderboard,"No mentors have opted in to the public board yet.");
      lastMentorSig=mentorSig;
    }
    if(massSig!==lastMassSig){renderMassBoard(d.mass_board);lastMassSig=massSig;}
    if(bdaySig!==lastBdaySig){
      if(!d.birthdays.length){
        const emptyItem=h("li",{className:"empty-item"},h("div",{className:"empty-note",textContent:"No upcoming birthdays recorded in the next 60 days."}));
        $("bdays").replaceChildren(emptyItem);
        staggerIn([emptyItem]);
      }else{
        const items=d.birthdays.map(b=>h("li",null,
          h("span",{textContent:b.label+(b.days===0?" (today!)":"")}),
          h("span",{className:"kicker",textContent:b.mmdd})));
        $("bdays").replaceChildren(...items);
        staggerIn(items);
      }
      lastBdaySig=bdaySig;
    }
    $("msg").textContent="";
  }catch(e){$("msg").textContent="Can't refresh right now. Retrying...";}
}
load(); setInterval(load,60000);`, "", true));

const kioskCss = `body{display:flex;flex-direction:column;justify-content:flex-start;user-select:none;-webkit-user-select:none;padding:12px 16px 24px}
.sacristy-header.compact{width:100%;max-width:520px}
.kiosk{width:100%;max-width:440px;margin:0 auto;text-align:center}
.kiosk .sacristy-stage{max-width:420px;padding:20px 14px 14px;margin-bottom:14px}
.kiosk .sprite svg{width:96px;height:110px}
.kiosk .candle-wax{height:36px}
.kiosk-panel{
  background:linear-gradient(180deg,rgba(36,28,22,.92),rgba(20,16,13,.96));
  border:1px solid var(--brass-line);border-radius:16px;padding:18px 18px 16px;
  box-shadow:0 18px 38px rgba(0,0,0,.46),inset 0 1px 0 rgba(245,233,200,.08);
}
.kiosk-panel h2{font-size:1.22rem;margin:0 0 2px}
.kiosk-sub{font-size:.72rem;text-transform:uppercase;letter-spacing:.18em;color:var(--brass);margin:0 0 12px}
#display{
  display:flex;justify-content:center;gap:14px;font-size:32px;min-height:66px;align-items:center;
  background:var(--surface-inset);border:1px solid var(--brass-line);border-radius:12px;padding:10px 14px;margin:0 0 14px;
  box-shadow:inset 0 3px 10px rgba(0,0,0,.62),inset 0 -1px 0 rgba(243,217,153,.08);
  font-variant-numeric:tabular-nums;
}
.pin-dot{display:inline-flex;align-items:center;justify-content:center;width:30px;height:36px;color:rgba(159,143,118,.48)}
.pin-dot.filled{color:var(--brass-bright);text-shadow:0 0 12px rgba(243,217,153,.55)}
#pad{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
#pad button{
  font-family:var(--serif);font-size:1.65rem;font-weight:600;padding:16px 0;margin:0;border-radius:11px;
  font-variant-numeric:tabular-nums;color:var(--ivory);
  background:linear-gradient(180deg,#2b221b 0%,#1a1410 100%);
  border:1px solid rgba(212,175,99,.24);
  box-shadow:inset 0 2px 5px rgba(0,0,0,.46),inset 0 -1px 0 rgba(245,233,200,.08),0 2px 5px rgba(0,0,0,.35);
}
#pad button:hover:not(:disabled){border-color:rgba(243,217,153,.52);background:linear-gradient(180deg,#352a21 0%,#211a14 100%)}
#pad button.key-clr{
  font-family:var(--sans);font-size:.95rem;letter-spacing:.14em;color:var(--burgundy-soft);
  background:linear-gradient(180deg,rgba(104,35,47,.72),rgba(60,21,28,.9));border-color:rgba(180,73,90,.42);
}
#pad button.key-go{
  font-family:var(--sans);font-size:1rem;letter-spacing:.16em;color:#18120c;font-weight:800;
  background:linear-gradient(180deg,#ecd088,#ba8e3d);border-color:rgba(255,244,207,.65);
  box-shadow:0 4px 14px rgba(212,175,99,.28),inset 0 1px 0 rgba(255,250,232,.55);
}
#pad button:disabled{opacity:.42}
#pair input{width:100%;margin-bottom:10px;text-align:center}
#pair button{width:100%}
#status{min-height:56px;font-family:var(--serif);font-size:1.12rem;font-weight:600;padding:12px 10px 6px}
.success{color:var(--sage-soft)}.error{color:var(--burgundy-soft)}
#pending{margin:6px 0 0;font-size:.82rem;color:var(--brass)}
.kiosk-footer{margin-top:10px;padding-top:10px;border-top:1px solid var(--brass-line-soft);display:flex;justify-content:center}
.sound-toggle{font-size:.76rem;letter-spacing:.08em;padding:5px 12px;border-radius:999px}
.sound-toggle[aria-pressed="false"]{color:var(--muted);border-color:var(--brass-line-soft)}
@media(max-width:460px){.kiosk .candle{display:none}.kiosk .sprite svg{width:84px;height:96px}}`;

app.get("/kiosk", (req, res) => page(res, "Monaguillo Kiosk", `${header("kiosk", true)}
<div class="kiosk">${mascots}
  <div class="kiosk-panel">
    <div id="pair" hidden><h2>Pair This Device</h2><p class="kiosk-sub">Sacristy Key Required</p><input type="password" id="key" placeholder="Kiosk key"><button id="pairBtn">Pair Kiosk</button></div>
    <div id="main"><h2>Enter Server PIN</h2><p class="kiosk-sub">Logs +1.0 Service Hour</p><p class="kicker timezone-badge">Parish time: ${parishTimeLabel()}</p><div id="display" aria-live="polite" aria-label="0 of 4 digits entered"><span class="pin-dot">-</span><span class="pin-dot">-</span><span class="pin-dot">-</span><span class="pin-dot">-</span></div><div id="pad"></div></div>
    <div id="status" role="status"></div>
    <button id="undo" class="btn-ghost" hidden>Not me? Undo</button>
    <p id="pending"></p>
    <div class="kiosk-footer"><button type="button" id="soundBtn" class="btn-ghost btn-sm sound-toggle" aria-pressed="false">Sound: Off</button></div>
  </div>
</div>`, `
const QUEUE="monaguillo.queue",SOUND_KEY="monaguillo.soundMuted";
let pin="",busy=false,statusTimer,idleTimer,lastId=null,memory=[];
let audioCtx=null,noiseBuf=null,soundMuted=true,audioUnlocked=false;
function readSoundMuted(){
  try{
    const v=localStorage.getItem(SOUND_KEY);
    if(v==="true")return true;
    if(v==="false")return false;
  }catch{}
  return prefersReduced();
}
function syncSoundBtn(){
  const b=$("soundBtn");if(!b)return;
  b.textContent=soundMuted?"Sound: Off":"Sound: On";
  b.setAttribute("aria-pressed",String(!soundMuted));
}
function unlockAudio(){
  audioUnlocked=true;
  if(soundMuted)return;
  try{
    const AC=window.AudioContext||window.webkitAudioContext;
    if(!AC)return;
    if(!audioCtx)audioCtx=new AC();
    if(audioCtx.state==="suspended"){const p=audioCtx.resume();if(p&&p.catch)p.catch(()=>{});}
  }catch{}
}
function getNoiseBuf(ctx){
  if(noiseBuf)return noiseBuf;
  const len=Math.floor(ctx.sampleRate*0.08);
  const buf=ctx.createBuffer(1,len,ctx.sampleRate);
  const ch=buf.getChannelData(0);
  for(let i=0;i<len;i++)ch[i]=Math.random()*2-1;
  noiseBuf=buf;return buf;
}
function tone(ctx,type,f0,f1,t,dur,peak,atk,cutoff){
  const o=ctx.createOscillator(),g=ctx.createGain();
  o.type=type;o.frequency.setValueAtTime(f0,t);
  if(f1!==f0)o.frequency.exponentialRampToValueAtTime(f1,t+dur);
  g.gain.setValueAtTime(0.0001,t);
  g.gain.linearRampToValueAtTime(peak,t+atk);
  g.gain.exponentialRampToValueAtTime(0.0001,t+dur);
  if(cutoff){
    const fl=ctx.createBiquadFilter();fl.type="lowpass";fl.frequency.setValueAtTime(cutoff,t);
    o.connect(fl);fl.connect(g);
  }else{o.connect(g);}
  g.connect(ctx.destination);
  o.start(t);o.stop(t+dur+0.02);
}
function playSound(kind){
  if(soundMuted||!audioUnlocked||!audioCtx)return;
  try{
    if(audioCtx.state==="suspended"){const p=audioCtx.resume();if(p&&p.catch)p.catch(()=>{});}
    const ctx=audioCtx,t=ctx.currentTime+0.002;
    if(kind==="tap"){
      const src=ctx.createBufferSource(),bp=ctx.createBiquadFilter(),ng=ctx.createGain();
      src.buffer=getNoiseBuf(ctx);bp.type="bandpass";bp.frequency.setValueAtTime(620,t);bp.Q.setValueAtTime(2.8,t);
      ng.gain.setValueAtTime(0.0001,t);ng.gain.linearRampToValueAtTime(0.045,t+0.002);ng.gain.exponentialRampToValueAtTime(0.0001,t+0.032);
      src.connect(bp);bp.connect(ng);ng.connect(ctx.destination);src.start(t);src.stop(t+0.045);
      tone(ctx,"triangle",195,140,t,0.038,0.032,0.002,520);
    }else if(kind==="celebrate"){
      tone(ctx,"sine",659.25,659.25,t,0.85,0.085,0.008);
      tone(ctx,"sine",987.77,987.77,t,0.48,0.022,0.008);
      tone(ctx,"sine",1318.5,1318.5,t,0.62,0.032,0.008);
      tone(ctx,"sine",1975.5,1975.5,t,0.26,0.009,0.006);
    }else if(kind==="cooldown"){
      tone(ctx,"triangle",210,175,t,0.075,0.06,0.004,480);
      tone(ctx,"triangle",185,150,t+0.11,0.085,0.05,0.004,420);
    }else if(kind==="error"){
      tone(ctx,"sine",135,68,t,0.15,0.095,0.006,280);
    }else if(kind==="undo"){
      tone(ctx,"triangle",440,260,t,0.09,0.05,0.032,700);
      tone(ctx,"triangle",240,170,t+0.08,0.045,0.025,0.004,500);
    }
  }catch{}
}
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
function showPunch(d){
  clearStatus();
  const badge=h("span",{className:"badge tier-badge",textContent:d.tier.name});
  badge.style.background=d.tier.color;
  $("status").append(document.createTextNode("Welcome, "+d.server.first_name+"! +1.0 hr ("+d.totalHours+"h, "),badge,
    document.createTextNode(")"+(d.server.assigned_mass?" · Assigned Mass: "+d.server.assigned_mass:"")));
  $("status").className="success";pose("celebrate");$("undo").hidden=false;statusTimer=setTimeout(clearStatus,8000);
}
function needPair(){$("pair").hidden=false;$("main").hidden=true;}
function press(d,btnEl){
  if(busy)return;
  unlockAudio();
  if(d!=="GO")playSound("tap");
  if(btnEl&&A&&!prefersReduced()){A.remove(btnEl);A.animate(btnEl,{scale:[1,0.9,1],duration:170,ease:"outBack(1.8)"});}
  clearStatus();
  let popIdx;
  if(d==="CLR")pin="";else if(d==="GO")return submit();else if(pin.length<4){popIdx=pin.length;pin+=d;}
  render(popIdx);clearTimeout(idleTimer);idleTimer=setTimeout(()=>{pin="";render();},10000);
}
async function submit(){
  if(pin.length!==4){playSound("error");return show("Enter 4 digits.","error","shake");}
  const item={pin,request_id:newId()},at=new Date().toISOString();
  busy=true;pin="";render();document.querySelectorAll("#pad button").forEach(b=>b.disabled=true);
  try{
    const d=await api("/api/punch","POST",item);
    lastId=item.request_id;
    playSound("celebrate");
    showPunch(d);
  }catch(e){
    if(e.status===401){playSound("error");needPair();show("Pair this device first.","error","shake");}
    else if(!e.status||e.status>=500){playSound("error");writeQueue([...readQueue(),{...item,queued_at:at}]);
      show("No connection. Saved; it will be checked and sent later.","error","idle");}
    else{playSound(e.status===409?"cooldown":"error");show(e.message,"error",e.status===409?"cooldown":"shake");}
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
for(const d of ["1","2","3","4","5","6","7","8","9","CLR","0","GO"]){const cls=d==="GO"?"key-go":d==="CLR"?"key-clr":"";const b=h("button",{textContent:d,className:cls});b.onclick=()=>press(d,b);$("pad").append(b);}
$("soundBtn").onclick=()=>{soundMuted=!soundMuted;try{localStorage.setItem(SOUND_KEY,String(soundMuted));}catch{}syncSoundBtn();if(!soundMuted){unlockAudio();playSound("tap");}};
$("undo").onclick=async()=>{unlockAudio();try{await api("/api/punch/undo","POST",{request_id:lastId});playSound("undo");show("Undone.","success","idle");}
  catch(e){playSound("error");show(e.message,"error","shake");}};
$("pairBtn").onclick=async()=>{unlockAudio();try{await api("/api/kiosk/pair","POST",{key:$("key").value});$("key").value="";
  $("pair").hidden=true;$("main").hidden=false;playSound("tap");show("Paired.","success","idle");flush();}catch(e){playSound("error");show(e.message,"error","shake");}};
soundMuted=readSoundMuted();syncSoundBtn();
writeQueue(readQueue());render();playSprites("idle");flush();api("/api/kiosk/status").catch(e=>{if(e.status===401)needPair();});setInterval(flush,20000);addEventListener("online",flush);`, kioskCss, true));

app.get("/admin", (req, res) => page(res, "Monaguillo Admin", `${header("admin")}
<div class="wrap">
  <div class="card login-card" id="login">
    <h2>Coordinator Desk</h2>
    <p>Sign in to manage altar servers, consent records, service hours, and backups.</p>
    <div class="login-row">
      <input type="password" id="pass" placeholder="Admin password" aria-label="Admin password">
      <button id="loginBtn">Sign in</button>
    </div>
  </div>
  <div id="app" hidden>
    <section class="card">
      <div class="card-head"><h3 id="formTitle">Add server</h3><span class="kicker">Server Record</span></div>
      <div class="form-sections">
        <fieldset class="form-group">
          <legend>Server</legend>
          <div class="field"><label for="first_name">First name</label><input id="first_name" placeholder="First name"></div>
          <div class="field"><label for="last_name">Last name</label><input id="last_name" placeholder="Last name"></div>
          <div class="field"><label for="server_birthday">Birthday (MM-DD)</label><input id="server_birthday" placeholder="Server B-day MM-DD"></div>
          <div class="field"><label for="age_group">Registration path</label><select id="age_group"><option value="minor">Under 18</option><option value="adult">18 and older</option></select></div>
        </fieldset>
        <fieldset class="form-group">
          <legend>Mentor &amp; Mass</legend>
          <label class="check"><input type="checkbox" id="is_mentor"><span>Mentor / Off Leaderboard (veteran Master of Ceremonies)</span></label>
          <div class="field"><label for="assigned_mass">Assigned Mass</label><select id="assigned_mass">
            <option value="">Unassigned</option>
            ${ASSIGNED_MASSES.map((mass) => `<option value="${mass}">${mass}</option>`).join("")}
          </select></div>
          <div class="consent-list">
            <label class="check"><input type="checkbox" id="public_ok"><span>Consent on file: show server on public board</span></label>
          </div>
        </fieldset>
        <fieldset class="form-group" id="guardianFields">
          <legend>Guardian contact (under 18)</legend>
          <div class="field"><label for="parent_name">Guardian name</label><input id="parent_name" placeholder="Parent or guardian name"></div>
          <div class="field"><label for="parent_phone">Guardian phone</label><input id="parent_phone" placeholder="Guardian phone" type="tel"></div>
          <div class="field"><label for="parent_birthday">Guardian birthday (MM-DD)</label><input id="parent_birthday" placeholder="Guardian birthday MM-DD"></div>
          <label class="check"><input type="checkbox" id="parent_show"><span>Guardian consents to birthday listing</span></label>
        </fieldset>
        <fieldset class="form-group" id="adultFields" hidden>
          <legend>Adult contact &amp; acknowledgment (18+)</legend>
          <div class="field"><label for="adult_phone">Adult phone</label><input id="adult_phone" placeholder="Adult phone" type="tel"></div>
          <div class="field"><label for="adult_email">Adult email</label><input id="adult_email" placeholder="Adult email" type="email"></div>
          <label class="check"><input type="checkbox" id="adult_acknowledged"><span>I acknowledge adult volunteer / Safe Environment requirements</span></label>
        </fieldset>
        <fieldset class="form-group">
          <legend>PIN</legend>
          <div class="field"><label for="pin">Kiosk PIN (4 digits)</label><input id="pin" placeholder="PIN (blank = auto)" maxlength="4" inputmode="numeric"></div>
          <p class="muted" style="margin:2px 0 0">Leave blank to auto-generate a unique PIN. Simple patterns (e.g., 1111, 1234) are refused. Use "New PIN" in the roster to reset an existing server.</p>
        </fieldset>
      </div>
      <div class="form-actions">
        <button id="save">Save</button>
        <button id="cancel" class="btn-ghost">Clear</button>
      </div>
    </section>

    <section class="card">
      <div class="card-head"><h3>Roster</h3><span class="kicker">Servers &amp; PINs</span></div>
      <div class="toolbar">
        <select id="massFilter" aria-label="Filter by assigned Mass">
          <option value="">All assigned Masses</option><option value="__empty__">Unassigned</option>
          ${ASSIGNED_MASSES.map((mass) => `<option value="${mass}">${mass}</option>`).join("")}
        </select>
      </div>
      <table>
        <thead><tr><th>Server</th><th>PIN</th><th>Mentor / Off Leaderboard</th><th>Assigned Mass</th><th>Hours</th><th>Actions</th></tr></thead>
        <tbody id="servers"></tbody>
      </table>
    </section>

    <section class="card">
      <div class="card-head"><h3>Service log</h3><span class="kicker">Ledger &amp; Exports</span></div>
      <p class="kicker timezone-badge" id="adminTimezone">Parish time: ${parishTimeLabel()}</p>
      <div class="toolbar">
        <select id="filter" aria-label="Filter by server"></select>
        <input type="date" id="from" aria-label="From">
        <input type="date" id="to" aria-label="To">
        <button id="csv" class="btn-ghost">Export CSV</button>
        <button id="backup" class="btn-ghost">Download backup</button>
      </div>
      <div class="toolbar manual">
        <input type="date" id="mdate" aria-label="Entry date">
        <input type="number" id="mhours" step="0.25" value="1" aria-label="Hours">
        <input id="mnote" placeholder="Note">
        <button id="addLog">Add entry for selected server</button>
      </div>
      <table class="log-table">
        <thead><tr><th>When (Parish Time)</th><th>Server</th><th>Hours</th><th>Note</th><th>Actions</th></tr></thead>
        <tbody id="logs"></tbody>
      </table>
    </section>

    <section class="card">
      <div class="card-head"><h3>Rejected offline punches</h3><span class="kicker">Review Queue</span></div>
      <ul id="rejected" class="rejected-list"></ul>
    </section>

    <div class="admin-footer">
      <button id="logout" class="btn-ghost">Sign out</button>
    </div>
  </div>
</div>`, `
const FIELDS=["first_name","last_name","pin","server_birthday","assigned_mass",
  "parent_name","parent_phone","parent_birthday","adult_phone","adult_email"];
let editing=null;
const btn=(label,fn,cls="")=>{const b=h("button",{textContent:label,className:cls?("btn-sm "+cls):"btn-sm"});b.onclick=()=>run(fn);return b;};
async function run(fn){try{await fn();}catch(e){alert(e.message);if(e.status===401){$("app").hidden=true;$("login").hidden=false;}}}
function updateAgeFields(){$("guardianFields").hidden=$("age_group").value==="adult";$("adultFields").hidden=$("age_group").value!=="adult";}
function reset(){editing=null;FIELDS.forEach(f=>$(f).value="");$("age_group").value="minor";updateAgeFields();
  $("is_mentor").checked=false;
  $("public_ok").checked=$("parent_show").checked=$("adult_acknowledged").checked=false;$("pin").disabled=false;$("formTitle").textContent="Add server";}
function edit(s){editing=s.id;$("first_name").value=s.first_name;$("last_name").value=s.last_name;$("pin").value="";$("pin").disabled=true;
  $("server_birthday").value=s.birthday||"";$("parent_name").value=s.parent_name||"";$("parent_phone").value=s.parent_phone||"";$("parent_birthday").value=s.parent_birthday||"";
  $("assigned_mass").value=s.assigned_mass||"";$("is_mentor").checked=!!s.is_mentor;
  $("adult_phone").value=s.adult_phone||"";$("adult_email").value=s.adult_email||"";
  $("age_group").value=s.is_adult?"adult":"minor";updateAgeFields();
  $("public_ok").checked=!!s.public_ok;$("parent_show").checked=!!s.parent_show;
  $("adult_acknowledged").checked=!!s.adult_acknowledged;$("formTitle").textContent="Edit "+s.first_name;scrollTo(0,0);}
async function refresh(){
  const sid=$("filter").value;
  const d=await api("/api/admin/overview"+(sid?"?server_id="+sid:""));
  $("login").hidden=true;$("app").hidden=false;
  $("adminTimezone").textContent="Parish time: "+d.timezone_label;
  $("filter").replaceChildren(h("option",{value:"",textContent:"All servers"}),...d.servers.map(s=>h("option",{value:s.id,textContent:s.first_name+" "+s.last_name})));
  $("filter").value=sid;
  const massFilter=$("massFilter").value;
  if(!d.servers.length){
    $("servers").replaceChildren(h("tr",null,h("td",{colSpan:6},h("div",{className:"empty-note",textContent:"No altar servers on the roster yet. Add your first server above."}))));
  }else{
    const visible=d.servers.filter(s=>
      (!massFilter||(massFilter==="__empty__"?!s.assigned_mass:s.assigned_mass===massFilter)));
    if(!visible.length){
      $("servers").replaceChildren(h("tr",null,h("td",{colSpan:6},h("div",{className:"empty-note",textContent:"No servers match these roster filters."}))));
    }else{
        const rows=visible.map(s=>
          h("tr",null,
          h("td",null,...[h("span",{textContent:s.first_name+" "+s.last_name+(s.active?"":" (inactive)")}),
            ...(s.is_adult?[h("span",{className:"badge adult-badge",textContent:"18+ Adult"})]:[])]),
          h("td",null,h("span",{className:"pin-pill",textContent:s.pin})),
            h("td",{textContent:s.is_mentor?"Mentor":"-"}),
          h("td",{textContent:s.assigned_mass||"-"}),
          h("td",{className:"hours-cell",textContent:s.total_hours}),
          h("td",null,h("div",{className:"actions"},
        btn("Edit",async()=>edit(s),"btn-ghost"),
        btn("New PIN",async()=>{if(!confirm("Replace this PIN?"))return;const r=await api("/api/admin/servers/"+s.id+"/reset-pin","POST",{});alert("New PIN: "+r.pin);await refresh();},"btn-ghost"),
        btn(s.active?"Deactivate":"Reactivate",async()=>{await api("/api/admin/servers/"+s.id+"/active","POST",{active:!s.active});await refresh();},"btn-ghost"),
        btn("Erase",async()=>{const c=prompt("Permanently erase all data. Type "+s.first_name);if(c===null)return;await api("/api/admin/servers/"+s.id,"DELETE",{confirm:c});$("filter").value="";await refresh();},"btn-danger")))));
      $("servers").replaceChildren(...rows);
    }
  }
  if(!d.logs.length){
    $("logs").replaceChildren(h("tr",null,h("td",{colSpan:5},h("div",{className:"empty-note",textContent:"No service log entries recorded for this selection."}))));
  }else{
    $("logs").replaceChildren(...d.logs.map(l=>{
      const hours=h("input",{type:"number",step:"0.25",value:l.hours}),note=h("input",{value:l.note});
      return h("tr",null,
        h("td",{textContent:(l.source==="admin"?l.punched_at.slice(0,10):l.local_time)+" ("+l.source+")"+(l.short_gap&&!l.voided_at?" - CHECK: under 2h apart":"")+(l.voided_at?" - VOID":"")}),
        h("td",{textContent:l.first_name+" "+l.last_name}),
        h("td",null,hours),
        h("td",null,note),
        h("td",null,h("div",{className:"actions"},
          btn("Save",async()=>{await api("/api/admin/logs/"+l.id,"PATCH",{hours:hours.value,note:note.value});await refresh();}),
          btn(l.voided_at?"Restore":"Void",async()=>{await api("/api/admin/logs/"+l.id+"/void","POST",{voided:!l.voided_at});await refresh();},l.voided_at?"btn-ghost":"btn-danger"),
          btn("Delete",async()=>{if(!confirm("Permanently delete this service log entry? This cannot be undone."))return;await api("/api/admin/logs/"+l.id,"DELETE",{});await refresh();},"btn-danger"))));
    }));
  }
  if(!d.rejected.length){
    $("rejected").replaceChildren(h("li",{className:"empty-item"},h("div",{className:"empty-note",textContent:"No rejected offline punches awaiting review."})));
  }else{
    $("rejected").replaceChildren(...d.rejected.map(r=>h("li",{textContent:r.when+" "+r.detail})));
  }
}
$("loginBtn").onclick=()=>run(async()=>{await api("/api/admin/login","POST",{password:$("pass").value});$("pass").value="";await refresh();});
$("age_group").onchange=updateAgeFields;
$("save").onclick=()=>run(async()=>{const body={public_ok:$("public_ok").checked,is_mentor:$("is_mentor").checked,parent_show:$("parent_show").checked,
  is_adult:$("age_group").value==="adult",adult_acknowledged:$("adult_acknowledged").checked};FIELDS.forEach(f=>body[f]=$(f).value);
  const r=await api("/api/admin/servers"+(editing?"/"+editing:""),editing?"PUT":"POST",body);if(r.pin)alert("PIN: "+r.pin);reset();await refresh();});
$("cancel").onclick=reset;
$("filter").onchange=()=>run(refresh);
$("massFilter").onchange=()=>run(refresh);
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
  console.log(`SQLite database: ${DB_FILE}`);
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
