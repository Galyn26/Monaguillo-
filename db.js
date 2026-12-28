const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const isProd = process.env.NODE_ENV === "production";
if (isProd && !process.env.DATA_DIR) {
  throw new Error("DATA_DIR must point at a persistent volume in production.");
}
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const BACKUP_DIR = path.join(DATA_DIR, "backups");
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, "monaguillo.db"));
db.pragma("journal_mode = WAL");
db.pragma("synchronous = FULL"); // survive a breaker flip
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

const version = db.pragma("user_version", { simple: true });
const hasTables = db
  .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='servers'")
  .get();
if (version === 0 && hasTables) {
  throw new Error("Found a v1 database. Move it aside; v2 has a new schema.");
}

db.transaction(() => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS parents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,          -- digits only
      birthday TEXT,                       -- MM-DD
      show_birthday INTEGER NOT NULL DEFAULT 0 CHECK (show_birthday IN (0,1))
    );

    CREATE TABLE IF NOT EXISTS servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      pin TEXT NOT NULL UNIQUE CHECK (pin GLOB '[0-9][0-9][0-9][0-9]'),
      birthday TEXT,                       -- MM-DD
      parent_id INTEGER REFERENCES parents(id) ON DELETE SET NULL,
      public_ok INTEGER NOT NULL DEFAULT 0 CHECK (public_ok IN (0,1)),
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
    );

    CREATE TABLE IF NOT EXISTS service_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      punched_at TEXT NOT NULL,            -- UTC ISO-8601
      service_date TEXT NOT NULL,          -- YYYY-MM-DD in parish time
      hours REAL NOT NULL DEFAULT 1.0 CHECK (hours > 0 AND hours <= 12),
      note TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL CHECK (source IN ('kiosk','offline','admin')),
      request_id TEXT UNIQUE,              -- makes retries safe
      voided_at TEXT                       -- soft delete
    );
    CREATE INDEX IF NOT EXISTS idx_logs_server_time
      ON service_logs(server_id, punched_at);

    CREATE TABLE IF NOT EXISTS tiers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      min_hours REAL NOT NULL UNIQUE,
      color TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      action TEXT NOT NULL,
      target_id INTEGER,
      detail TEXT NOT NULL DEFAULT ''      -- never PINs or phones
    );
  `);

  if (db.prepare("SELECT COUNT(*) AS n FROM tiers").get().n === 0) {
    const add = db.prepare("INSERT INTO tiers (name, min_hours, color) VALUES (?,?,?)");
    add.run("Acolyte", 0, "#94a3b8");
    add.run("Torchbearer", 10, "#38bdf8");
    add.run("Thurifer", 25, "#f59e0b");
    add.run("Master of Ceremonies", 50, "#eab308");
  }
  db.pragma("user_version = 2");
}).immediate();

const tierQuery = db.prepare("SELECT name, min_hours, color FROM tiers ORDER BY min_hours DESC");
function getTierForHours(hours) {
  const tiers = tierQuery.all();
  return tiers.find((t) => hours >= t.min_hours) || tiers[tiers.length - 1];
}

function audit(action, targetId, detail = {}) {
  db.prepare("INSERT INTO audit_log (at, action, target_id, detail) VALUES (?,?,?,?)")
    .run(new Date().toISOString(), action, targetId ?? null, JSON.stringify(detail));
}

// Online backup (safe with WAL; never just copy the .db file). Keeps 14 days.
async function backupNow() {
  const file = path.join(BACKUP_DIR, `monaguillo-${new Date().toISOString().slice(0, 10)}.db`);
  await db.backup(file);
  const old = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith(".db")).sort().slice(0, -14);
  for (const f of old) fs.unlinkSync(path.join(BACKUP_DIR, f));
  return file;
}

module.exports = { db, getTierForHours, audit, backupNow };
