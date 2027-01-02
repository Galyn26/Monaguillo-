const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { execFileSync } = require("child_process");
const Database = require("better-sqlite3");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mona-"));
process.env.KIOSK_KEY = "test-kiosk-key-123456";
process.env.ADMIN_PASS = "test-admin-pass";
process.env.PARISH_TZ = "America/New_York";
const { app, daysUntil } = require("../server");
const { db, ASSIGNED_MASSES } = require("../db");

test("birthdays roll over the year and handle 02-29", () => {
  assert.equal(daysUntil("01-02", "2026-12-27"), 6);
  assert.equal(daysUntil("12-27", "2026-12-27"), 0);
  assert.equal(daysUntil("02-29", "2027-02-28"), 0);
});

test("legacy guardian columns migrate into parents without losing server data", () => {
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "mona-legacy-"));
  const legacyDb = new Database(path.join(legacyDir, "monaguillo.db"));
  legacyDb.exec(`
    CREATE TABLE servers (
      id INTEGER PRIMARY KEY, first_name TEXT NOT NULL, last_name TEXT NOT NULL,
      pin TEXT NOT NULL UNIQUE, affiliation TEXT, assigned_mass TEXT NOT NULL DEFAULT '',
      parent_name TEXT, parent_phone TEXT, parent_birthday TEXT
    );
    CREATE TABLE service_logs (
      id INTEGER PRIMARY KEY, server_id INTEGER NOT NULL, punched_at TEXT NOT NULL,
      service_date TEXT NOT NULL, hours REAL NOT NULL, note TEXT NOT NULL,
      source TEXT NOT NULL, request_id TEXT, voided_at TEXT
    );
    INSERT INTO servers (first_name, last_name, pin, affiliation, assigned_mass, parent_name, parent_phone, parent_birthday)
    VALUES ('Sam', 'Legacy', '4821', 'Legacy group', 'Sunday 10:30 AM', 'Jordan Legacy', '5551234567', '04-12');
    INSERT INTO service_logs (server_id, punched_at, service_date, hours, note, source)
    VALUES (1, '2026-01-01T12:00:00.000Z', '2026-01-01', 1, 'Legacy punch', 'kiosk');
  `);
  legacyDb.close();
  const migrated = execFileSync(process.execPath, ["-e",
    "const {db}=require('./db');" +
    "const s=db.prepare('SELECT first_name,pin,parent_id,affiliation,assigned_mass,is_mentor FROM servers').get();" +
    "s.service_logs=db.prepare('SELECT COUNT(*) AS n FROM service_logs').get().n;" +
    "const p=db.prepare('SELECT name,phone,birthday FROM parents WHERE id=?').get(s.parent_id);" +
    "console.log(JSON.stringify({server:s,parent:p}));"
  ], {
    cwd: path.resolve(__dirname, ".."),
    env: { ...process.env, DATA_DIR: legacyDir },
    encoding: "utf8"
  });
  assert.deepEqual(ASSIGNED_MASSES, [
    "Saturday 5:00 PM (English)",
    "Sunday 7:30 AM (English)",
    "Sunday 9:00 AM (Spanish)",
    "Sunday 11:00 AM (English)",
    "Sunday 1:00 PM (Spanish)",
    "Sunday 6:00 PM (Spanish)",
    "Sunday 7:30 PM (Portuguese)"
  ]);
  assert.deepEqual(JSON.parse(migrated.trim()), {
    server: {
      first_name: "Sam", pin: "4821", parent_id: 1, affiliation: "Legacy group",
      assigned_mass: "", is_mentor: 0, service_logs: 1
    },
    parent: { name: "Jordan Legacy", phone: "5551234567", birthday: "04-12" }
  });
});

test("end to end", async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = {};
  async function call(url, method = "GET", body) {
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(body && { "Content-Type": "application/json" }),
        cookie: Object.entries(jar).map((c) => c.join("=")).join("; ")
      },
      body: body && JSON.stringify(body)
    });
    for (const c of res.headers.getSetCookie()) {
      const [k, v] = c.split(";")[0].split("=");
      jar[k] = v;
    }
    const type = res.headers.get("content-type") || "";
    return { status: res.status, data: type.includes("json") ? await res.json() : await res.text() };
  }
  const id = (c) => c.repeat(32);

  assert.equal((await call("/api/admin/overview")).status, 401);
  assert.equal((await call("/api/admin/logs/1", "DELETE", {})).status, 401);
  assert.equal((await call("/api/punch", "POST", { pin: "4821", request_id: id("a") })).status, 401);
  assert.equal((await call("/api/admin/login", "POST", { password: "test-admin-pass" })).status, 200);
  assert.equal((await call("/api/kiosk/pair", "POST", { key: "test-kiosk-key-123456" })).status, 200);

  const kid = {
    first_name: "=Mateo", last_name: "Ruiz", pin: "4821", parent_name: "Lucia Ruiz",
    parent_phone: "(305) 555-0100", assigned_mass: "Saturday 5:00 PM (English)", is_mentor: true
  };
  const added = await call("/api/admin/servers", "POST", kid);
  assert.equal(added.status, 200);
  assert.equal((await call("/api/admin/servers", "POST", {
    ...kid, pin: "5393", assigned_mass: "Sunday 10:30 AM"
  })).status, 400);
  assert.equal((await call("/api/admin/servers", "POST", kid)).status, 409);
  assert.equal((await call("/api/admin/servers", "POST", { ...kid, pin: "1111" })).status, 400);
  assert.equal((await call("/api/admin/servers", "POST", {
    first_name: "No", last_name: "Guardian", pin: "6393"
  })).status, 400);
  assert.equal((await call("/api/admin/servers", "POST", {
    first_name: "No", last_name: "Acknowledgment", pin: "6393", is_adult: true,
    adult_phone: "2025550198"
  })).status, 400);
  assert.equal((await call("/api/admin/servers", "POST", {
    first_name: "No", last_name: "Contact", pin: "6393", is_adult: true,
    adult_acknowledged: true
  })).status, 400);
  const adult = await call("/api/admin/servers", "POST", {
    first_name: "Alex", last_name: "Torres", pin: "6392", is_adult: true,
    adult_phone: "2025550198", adult_email: "alex@example.com",
    adult_acknowledged: true, assigned_mass: "Sunday 9:00 AM (Spanish)"
  });
  assert.equal(adult.status, 200);
  assert.equal((await call("/api/board")).data.leaderboard.length, 0); // no consent yet

  const sid = added.data.id;
  const log = await call("/api/admin/logs", "POST", {
    server_id: sid,
    service_date: new Date(Date.now() - 24 * 60 * 60e3).toISOString().slice(0, 10),
    hours: 3.5,
    note: "Delete test"
  });
  assert.equal(log.status, 200);
  const withLog = await call("/api/admin/overview");
  assert.ok(withLog.data.logs.some((entry) => entry.id === log.data.id));
  assert.equal(withLog.data.servers.find((server) => server.id === sid).total_hours, 3.5);
  const youthRecord = withLog.data.servers.find((server) => server.id === sid);
  assert.equal(youthRecord.is_mentor, 1);
  assert.equal(youthRecord.assigned_mass, "Saturday 5:00 PM (English)");
  assert.equal(Object.hasOwn(youthRecord, "affiliation"), false);
  assert.equal(youthRecord.is_adult, 0);
  assert.match(withLog.data.logs.find((entry) => entry.id === log.data.id).local_time, /\b(?:EST|EDT)\b/);
  assert.equal(withLog.data.timezone, "America/New_York");
  assert.match(withLog.data.timezone_label, /America\/New_York \(E[SD]T\)/);

  const restartResult = execFileSync(process.execPath, ["-e",
    "require('./server');const {db}=require('./db');" +
    `console.log(JSON.stringify({server:!!db.prepare('SELECT 1 FROM servers WHERE id=${sid}').get(),` +
    `log:!!db.prepare('SELECT 1 FROM service_logs WHERE id=${log.data.id}').get()}));`
  ], { cwd: path.resolve(__dirname, ".."), env: process.env, encoding: "utf8" });
  assert.deepEqual(JSON.parse(restartResult.trim()), { server: true, log: true });

  assert.deepEqual(await call(`/api/admin/logs/${log.data.id}`, "DELETE", {}), { status: 200, data: { ok: true } });
  const afterDelete = await call("/api/admin/overview");
  assert.ok(!afterDelete.data.logs.some((entry) => entry.id === log.data.id));
  assert.equal(afterDelete.data.servers.find((server) => server.id === sid).total_hours, 0);

  const first = { pin: "4821", request_id: id("a") };
  const firstPunch = await call("/api/punch", "POST", first);
  assert.equal(firstPunch.status, 200);
  assert.equal(firstPunch.data.server.assigned_mass, "Saturday 5:00 PM (English)");
  assert.equal(firstPunch.data.tier.name, "Master of Ceremonies");
  assert.equal((await call("/api/punch", "POST", first)).data.totalHours, 1); // retry is safe
  assert.equal((await call("/api/punch", "POST", { pin: "4821", request_id: id("b") })).status, 409);
  const early = new Date(Date.now() - 90 * 60e3).toISOString();
  const offline = await call("/api/punch", "POST", { pin: "4821", request_id: id("c"), queued_at: early });
  assert.equal(offline.data.totalHours, 2);
  assert.equal((await call("/api/punch/undo", "POST", { request_id: id("a") })).status, 200);
  assert.equal((await call("/api/punch", "POST", first)).status, 409); // undone stays undone

  const csv = (await call("/api/admin/export.csv")).data;
  assert.ok(csv.includes(`"'=Mateo"`));
  assert.ok(!csv.includes("3055550100"));
  assert.ok(csv.includes("recorded_at (America/New_York)"));
  assert.match(csv, /\b(?:EST|EDT)\b/);

  assert.equal((await call(`/api/admin/servers/${sid}`, "PUT", {
    ...kid, assigned_mass: "Sunday 11:00 AM (English)", public_ok: true
  })).status, 200);
  const editedRoster = await call("/api/admin/overview");
  const editedYouth = editedRoster.data.servers.find((server) => server.id === sid);
  assert.equal(editedYouth.is_mentor, 1);
  assert.equal(editedYouth.assigned_mass, "Sunday 11:00 AM (English)");
  assert.equal((await call("/api/board")).data.leaderboard.length, 0);
  const adultRoster = editedRoster.data.servers.find((server) => server.id === adult.data.id);
  assert.equal(adultRoster.is_adult, 1);
  assert.equal(adultRoster.adult_acknowledged, 1);
  assert.equal((await call(`/api/admin/servers/${sid}`, "PUT", {
    ...kid, assigned_mass: "Sunday 11:00 AM (English)", is_mentor: false, public_ok: true
  })).status, 200);
  assert.equal((await call("/api/board")).data.leaderboard[0].name, "=Mateo R.");
  const reset = await call(`/api/admin/servers/${sid}/reset-pin`, "POST", {});
  assert.match(reset.data.pin, /^\d{4}$/);
  await call(`/api/admin/servers/${sid}/active`, "POST", { active: false });
  assert.equal((await call("/api/punch", "POST", { pin: reset.data.pin, request_id: id("d") })).status, 404);
  assert.equal((await call(`/api/admin/servers/${sid}`, "DELETE", { confirm: "=Mateo" })).status, 200);
  assert.ok(db.prepare("SELECT 1 FROM parents WHERE phone=?").get("3055550100"));

  for (const page of ["/", "/kiosk", "/admin", "/healthz"]) assert.equal((await call(page)).status, 200);
  assert.match((await call("/kiosk")).data, /Parish time: America\/New_York/);
  const adminPage = (await call("/admin")).data;
  assert.doesNotMatch(adminPage, /affiliation/i);
  assert.match(adminPage, /Mentor \/ Off Leaderboard/);
  assert.match(adminPage, /Assigned Mass/);
  for (const mass of ASSIGNED_MASSES) {
    assert.ok(adminPage.includes(`<option value="${mass}">${mass}</option>`));
  }
  assert.match(adminPage, /massFilter/);
  assert.match(adminPage, /18\+ Adult/);
  const adminScript = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(adminPage)?.[1];
  assert.ok(adminScript);
  assert.doesNotThrow(() => new vm.Script(adminScript));
  for (let i = 0; i < 10; i++) await call("/api/punch", "POST", { pin: "0000", request_id: id("e") });
  assert.equal((await call("/api/punch", "POST", { pin: "0000", request_id: id("f") })).status, 429);
});
