const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const isProd = process.env.NODE_ENV === "production";
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
if (isProd && DATA_DIR !== "/data") {
  throw new Error("DATA_DIR must resolve to /data in production.");
}
const BACKUP_DIR = path.join(DATA_DIR, "backups");
fs.mkdirSync(BACKUP_DIR, { recursive: true });
if (isProd) {
  fs.accessSync(DATA_DIR, fs.constants.W_OK);
  const writeProbe = path.join(DATA_DIR, `.write-check-${process.pid}`);
  fs.writeFileSync(writeProbe, "");
  fs.unlinkSync(writeProbe);
}

const DB_FILE = path.join(DATA_DIR, "monaguillo.db");
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = FULL"); // survive a breaker flip
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

const ASSIGNED_MASSES = [
  "Saturday 5:00 PM (English)",
  "Sunday 7:30 AM (English)",
  "Sunday 9:00 AM (Spanish)",
  "Sunday 11:00 AM (English)",
  "Sunday 1:00 PM (Spanish)",
  "Sunday 6:00 PM (Spanish)",
  "Sunday 7:30 PM (Portuguese)"
];
const TIER_DEFINITIONS = [
  { name: "Acolyte", min_hours: 0, color: "#94a3b8" },
  { name: "Torchbearer", min_hours: 10, color: "#38bdf8" },
  { name: "Credence", min_hours: 22, color: "#2dd4bf" },
  { name: "Crucifer", min_hours: 35, color: "#34d399" },
  { name: "Thurifer & Boat-Bearer", min_hours: 50, color: "#f59e0b" },
  { name: "Mitre / Crosier", min_hours: 65, color: "#c084fc" },
  { name: "Master of Ceremonies", min_hours: 80, color: "#eab308" }
];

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
      is_mentor INTEGER NOT NULL DEFAULT 0 CHECK (is_mentor IN (0,1)),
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

  const columns = (table) => new Set(db.pragma(`table_info(${table})`).map((column) => column.name));
  const addColumn = (table, name, declaration) => {
    if (!columns(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
  };
  addColumn("servers", "birthday", "TEXT");
  addColumn("servers", "parent_id", "INTEGER REFERENCES parents(id) ON DELETE SET NULL");
  addColumn("servers", "public_ok", "INTEGER NOT NULL DEFAULT 0 CHECK (public_ok IN (0,1))");
  addColumn("servers", "is_mentor", "INTEGER NOT NULL DEFAULT 0 CHECK (is_mentor IN (0,1))");
  addColumn("servers", "active", "INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))");
  addColumn("servers", "is_adult", "INTEGER NOT NULL DEFAULT 0 CHECK (is_adult IN (0,1))");
  addColumn("servers", "assigned_mass", "TEXT NOT NULL DEFAULT ''");
  db.prepare(
    `UPDATE servers SET assigned_mass = CASE
       WHEN trim(COALESCE(assigned_mass, '')) IN (${ASSIGNED_MASSES.map(() => "?").join(",")})
       THEN trim(assigned_mass) ELSE '' END`
  ).run(...ASSIGNED_MASSES);
  addColumn("servers", "adult_phone", "TEXT");
  addColumn("servers", "adult_email", "TEXT");
  addColumn("servers", "adult_acknowledged", "INTEGER NOT NULL DEFAULT 0 CHECK (adult_acknowledged IN (0,1))");

  const serverColumns = columns("servers");
  if (serverColumns.has("parent_name") && serverColumns.has("parent_phone")) {
    db.exec(`
      INSERT OR IGNORE INTO parents (name, phone, birthday, show_birthday)
      SELECT COALESCE(NULLIF(parent_name, ''), 'Family'), parent_phone,
             ${serverColumns.has("parent_birthday") ? "parent_birthday" : "NULL"},
             ${serverColumns.has("parent_show") ? "COALESCE(parent_show, 0)" : "0"}
      FROM servers WHERE parent_phone IS NOT NULL AND trim(parent_phone) <> '';
      UPDATE servers SET parent_id = (
        SELECT id FROM parents WHERE parents.phone = servers.parent_phone
      ) WHERE parent_id IS NULL AND parent_phone IS NOT NULL;
    `);
  }

  const oldTiers = db.prepare("SELECT id, name FROM tiers").all();
  const oldTierIds = new Set();
  const staged = db.prepare("UPDATE tiers SET name=?, min_hours=? WHERE id=?");
  for (const tier of oldTiers) {
    staged.run(`__tier_migration_${tier.id}`, -1000000 - tier.id, tier.id);
  }
  const usedTierIds = new Set();
  const targetTierIds = new Set();
  const updateTier = db.prepare("UPDATE tiers SET name=?, min_hours=?, color=? WHERE id=?");
  const insertTier = db.prepare("INSERT INTO tiers (name, min_hours, color) VALUES (?,?,?)");
  for (const definition of TIER_DEFINITIONS) {
    const aliases = definition.name === "Thurifer & Boat-Bearer" ? ["Thurifer"] : [];
    const existing = oldTiers.find((tier) =>
      !usedTierIds.has(tier.id) && (tier.name === definition.name || aliases.includes(tier.name)));
    if (existing) {
      usedTierIds.add(existing.id);
      targetTierIds.add(existing.id);
      updateTier.run(definition.name, definition.min_hours, definition.color, existing.id);
    } else {
      targetTierIds.add(insertTier.run(definition.name, definition.min_hours, definition.color).lastInsertRowid);
    }
  }
  db.prepare(`DELETE FROM tiers WHERE id NOT IN (${[...targetTierIds].map(() => "?").join(",")})`)
    .run(...targetTierIds);
  // Server tiers are derived from service_logs, so no server or log rows need rewriting.
  if (db.pragma("user_version", { simple: true }) < 4) db.pragma("user_version = 4");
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
  const oldest = new Date(Date.now() - 13 * 86400e3).toISOString().slice(0, 10);
  const old = fs.readdirSync(BACKUP_DIR).filter((f) => {
    const match = /^monaguillo-(\d{4}-\d{2}-\d{2})\.db$/.exec(f);
    return match && match[1] < oldest;
  });
  for (const f of old) fs.unlinkSync(path.join(BACKUP_DIR, f));
  return file;
}

module.exports = { db, getTierForHours, audit, backupNow, DATA_DIR, DB_FILE, ASSIGNED_MASSES };
