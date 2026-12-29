const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mona-"));
process.env.KIOSK_KEY = "test-kiosk-key-123456";
process.env.ADMIN_PASS = "test-admin-pass";
const { app, daysUntil } = require("../server");

test("birthdays roll over the year and handle 02-29", () => {
  assert.equal(daysUntil("01-02", "2026-12-27"), 6);
  assert.equal(daysUntil("12-27", "2026-12-27"), 0);
  assert.equal(daysUntil("02-29", "2027-02-28"), 0);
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

  const kid = { first_name: "=Mateo", last_name: "Ruiz", pin: "4821", parent_phone: "(305) 555-0100" };
  const added = await call("/api/admin/servers", "POST", kid);
  assert.equal(added.status, 200);
  assert.equal((await call("/api/admin/servers", "POST", kid)).status, 409);
  assert.equal((await call("/api/admin/servers", "POST", { ...kid, pin: "1111" })).status, 400);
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
  assert.deepEqual(await call(`/api/admin/logs/${log.data.id}`, "DELETE", {}), { status: 200, data: { ok: true } });
  const afterDelete = await call("/api/admin/overview");
  assert.ok(!afterDelete.data.logs.some((entry) => entry.id === log.data.id));
  assert.equal(afterDelete.data.servers.find((server) => server.id === sid).total_hours, 0);

  const first = { pin: "4821", request_id: id("a") };
  assert.equal((await call("/api/punch", "POST", first)).status, 200);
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

  assert.equal((await call(`/api/admin/servers/${sid}`, "PUT", { ...kid, public_ok: true })).status, 200);
  assert.equal((await call("/api/board")).data.leaderboard[0].name, "=Mateo R.");
  const reset = await call(`/api/admin/servers/${sid}/reset-pin`, "POST", {});
  assert.match(reset.data.pin, /^\d{4}$/);
  await call(`/api/admin/servers/${sid}/active`, "POST", { active: false });
  assert.equal((await call("/api/punch", "POST", { pin: reset.data.pin, request_id: id("d") })).status, 404);
  assert.equal((await call(`/api/admin/servers/${sid}`, "DELETE", { confirm: "=Mateo" })).status, 200);

  for (const page of ["/", "/kiosk", "/admin", "/healthz"]) assert.equal((await call(page)).status, 200);
  for (let i = 0; i < 10; i++) await call("/api/punch", "POST", { pin: "0000", request_id: id("e") });
  assert.equal((await call("/api/punch", "POST", { pin: "0000", request_id: id("f") })).status, 429);
});
