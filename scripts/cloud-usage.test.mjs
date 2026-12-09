import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { makeUsageServer } from "./cloud-usage-server.mjs";
import { openUsageStore } from "./cloud-usage-store.mjs";

const desktop = "a6174f66-be1c-4cde-84dd-c0619236deee";
const laptop = "ce4840a3-a268-45eb-9d8a-6180879dd754";
const thread = "96af87ec-042c-41f0-b2b9-3b6021059c4a";
const anotherThread = "5ca223e4-afc4-453f-9631-dafce2384d95";
const apiKey = "fixture-only-00000000000000000001";

test("two clients share one capture per turn and retain the originating device", async () => {
  const { server, store } = makeUsageServer({ apiKey, databasePath: ":memory:" });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    const request = (path, body) => fetch(origin + path, body
      ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
    assert.equal((await fetch(origin + "/v1/tasks")).status, 401);
    const register = (task, deviceId, deviceName) => request("/v1/tasks", { task, deviceId, deviceName });
    assert.equal((await register(`https://example.net/c/${thread}`, desktop, "PC A")).status, 400);
    assert.equal((await register(`https://chatgpt.com/c/${thread}`, desktop, "PC A")).status, 200);
    assert.equal((await register(thread, desktop, "PC A")).status, 200);
    assert.equal((await register(thread, laptop, "PC B")).status, 409);
    assert.equal((await register(anotherThread, laptop, "PC B")).status, 200);
    const claim = (turnId) => request("/v2/claim", { threadId: thread, turnId, startedAt: 100 });
    const claims = await Promise.all([claim("turn-a"), claim("turn-a")].map(async (r) => (await r).json()));
    assert.equal(claims.filter(({ claimId }) => claimId).length, 1);
    const claimId = claims.find((result) => result.claimId).claimId;
    const snapshot = { claimId, tokens: { totalTokens: 21 }, finished: true, complete: true };
    assert.equal((await request("/v2/snapshot", snapshot)).status, 200);
    assert.equal((await request("/v2/snapshot", snapshot)).status, 200);
    const report = await (await request("/v1/tasks")).json();
    assert.equal(report.collector, "local");
    assert.deepEqual(Object.fromEntries(report.tasks.map((row) => [row.deviceName, row.tokens?.totalTokens])), {
      "PC A": 21, "PC B": undefined,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  }
});

test("opens the deployed database and preserves usage through lost and later captures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cloud-usage-"));
  const file = join(dir, "usage.sqlite");
  try {
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE cloud_tasks (
        thread_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, device_name TEXT NOT NULL,
        registered_at TEXT NOT NULL, updated_at TEXT, tokens TEXT, handled_turn TEXT,
        partial INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `);
    legacy.prepare(`INSERT INTO cloud_tasks (thread_id, device_id, device_name, registered_at, tokens, handled_turn)
      VALUES (?, ?, 'PC A', '2026-12-01', '{"totalTokens":10}', 'old-turn')`).run(thread, desktop);
    legacy.close();
    const store = openUsageStore(file);
    try {
      const claim = (turnId, startedAt) => store.claim({ threadId: thread, turnId, startedAt });
      const upload = (claimId, totalTokens, finished = true) => store.upload({
        claimId, tokens: { totalTokens }, finished, complete: finished,
      });
      assert.equal(store.list()[0].tokens.totalTokens, 10);
      assert.equal(claim("old-turn", 1), null);
      const lost = claim("turn-a", 2);
      assert.ok(upload(lost, 20, false));
      assert.equal(store.list()[0].partial, true);
      assert.equal(claim("turn-a", 2), null);
      const later = claim("turn-b", 3);
      assert.ok(upload(later, 30));
      assert.ok(upload(lost, 1_000));
      assert.equal(claim("stale-turn", 2), null);
      const restarted = claim("turn-c", 4);
      assert.ok(upload(restarted, 5));
      const [row] = store.list();
      assert.equal(row.tokens.totalTokens, 30);
      assert.equal(row.deviceId, desktop);
      assert.equal(row.partial, true);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
