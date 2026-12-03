import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCollector } from "./cloud-usage-collector.mjs";
import { makeUsageServer } from "./cloud-usage-server.mjs";
import { openUsageStore } from "./cloud-usage-store.mjs";

const desktop = "a6174f66-be1c-4cde-84dd-c0619236deee";
const laptop = "ce4840a3-a268-45eb-9d8a-6180879dd754";
const thread = "96af87ec-042c-41f0-b2b9-3b6021059c4a";
const anotherThread = "5ca223e4-afc4-453f-9631-dafce2384d95";
const apiKey = "fixture-only-00000000000000000001";

test("registers one owner per Cloud thread, with separate device reports and durable counts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cloud-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const databasePath = join(dir, "usage.sqlite");
  const { server, store } = makeUsageServer({ apiKey, databasePath });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  try {
    const url = `http://127.0.0.1:${server.address().port}/v1/tasks`;
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    assert.equal((await fetch(url)).status, 401);
    async function register(task, deviceId, deviceName) {
      return fetch(url, { method: "POST", headers, body: JSON.stringify({ task, deviceId, deviceName }) });
    }
    assert.equal((await register(`https://example.net/c/${thread}`, desktop, "PC A")).status, 400);
    assert.equal((await register(`https://chatgpt.com/c/${thread}`, desktop, "PC A")).status, 200);
    assert.equal((await register(thread, desktop, "PC A")).status, 200);
    assert.equal((await register(thread, laptop, "PC B")).status, 409);
    assert.equal((await register(anotherThread, laptop, "PC B")).status, 200);
    store.record(thread, { totalTokens: 21, inputTokens: 16, outputTokens: 5, cachedInputTokens: 7 });
    const { tasks } = await (await fetch(url, { headers })).json();
    assert.deepEqual(Object.fromEntries(tasks.map((row) => [row.deviceName, row.tokens?.totalTokens])), {
      "PC A": 21, "PC B": undefined,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  }
  const reopened = openUsageStore(databasePath);
  try {
    assert.equal(reopened.get(thread).device_id, desktop);
    assert.equal(JSON.parse(reopened.get(thread).tokens).totalTokens, 21);
  } finally {
    reopened.close();
  }
});

test("checks queue and goal, records cumulative snapshots once and discovers later turns", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cloud-usage-"));
  const authFile = join(dir, "auth.json");
  await writeFile(authFile, JSON.stringify({ tokens: { access_token: "fixture", account_id: "account" } }));
  const store = openUsageStore(":memory:");
  store.register({ task: thread, deviceId: desktop, deviceName: "PC A" });
  const calls = [];
  let turn = "turn-a";
  let queue = [{ id: "queued" }];
  let goal = null;
  let total = 100;
  let completed = true;
  async function connect() {
    let listener;
    return {
      close() {},
      subscribe(callback) {
        listener = callback;
        return () => { listener = null; };
      },
      async call(method) {
        calls.push(method);
        switch (method) {
          case "thread/list":
            return { data: [
              { id: thread, originator: "codex_cloud", updatedAt: Date.now() / 1000 },
              { id: anotherThread, originator: "codex_cloud", updatedAt: Date.now() / 1000 },
            ] };
          case "thread/turns/list": return { data: [{ id: turn, status: "inProgress" }] };
          case "thread/goal/get": return { goal };
          case "thread/queue/list": return { data: queue, nextCursor: null };
          case "thread/resume":
            setImmediate(() => {
              const tokenEvent = (threadId, turnId, totalTokens) => ({
                method: "thread/tokenUsage/updated",
                params: { threadId, turnId, tokenUsage: { total: { totalTokens } } },
              });
              listener?.(tokenEvent(anotherThread, turn, 9_000));
              listener?.(tokenEvent(thread, "previous-turn", 8_000));
              listener?.(tokenEvent(thread, turn, total));
              listener?.(tokenEvent(thread, turn, total));
              if (completed) {
                listener?.({ method: "turn/completed", params: { threadId: thread, turn: { id: turn } } });
              } else {
                listener?.(null);
              }
            });
            return { resumeKind: "warm" };
          default: throw new Error(`Unexpected method ${method}`);
        }
      },
    };
  }
  const collector = createCollector(store, { authFile, connect });
  t.after(async () => {
    collector.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function tick() {
    await collector.poll();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }
  await tick();
  assert.equal(calls.includes("thread/resume"), false);
  queue = [];
  goal = { status: "active" };
  await tick();
  assert.equal(calls.includes("thread/resume"), false);
  goal = null;
  await tick();
  assert.equal(store.list()[0].tokens.totalTokens, 100);
  assert.equal(store.list()[0].partial, false);
  await tick();
  assert.equal(calls.filter((call) => call === "thread/resume").length, 1);
  turn = "turn-b";
  total = 140;
  completed = false;
  await tick();
  assert.equal(store.list()[0].tokens.totalTokens, 140);
  assert.equal(store.list()[0].partial, true);
  await tick();
  assert.equal(calls.filter((call) => call === "thread/resume").length, 2);
  turn = "turn-c";
  completed = true;
  total = 170;
  await tick();
  assert.equal(store.list()[0].tokens.totalTokens, 170);
  store.record(thread, { totalTokens: 5 });
  assert.equal(store.list()[0].tokens.totalTokens, 170);
});
