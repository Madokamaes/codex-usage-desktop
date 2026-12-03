import { DatabaseSync } from "node:sqlite";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const tokenFields = [
  "inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens",
];

export function cloudThreadId(value) {
  if (typeof value !== "string") return null;
  const input = value.trim();
  if (uuid.test(input)) return input.toLowerCase();
  try {
    const url = new URL(input);
    const fromChat = /^\/(?:c|codex|remote)(?:\/|$)/.test(url.pathname);
    const id = url.searchParams.get("threadId") ?? url.pathname.split("/").filter(Boolean).at(-1);
    if (url.origin === "https://chatgpt.com" && !url.username && !url.password && fromChat && uuid.test(id)) {
      return id.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

export function openUsageStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS cloud_tasks (
      thread_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      device_name TEXT NOT NULL,
      registered_at TEXT NOT NULL,
      updated_at TEXT,
      tokens TEXT,
      handled_turn TEXT,
      partial INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cloud_account (id TEXT PRIMARY KEY) STRICT;
  `);
  const find = db.prepare("SELECT * FROM cloud_tasks WHERE thread_id = ?");
  const insert = db.prepare(`
    INSERT INTO cloud_tasks (thread_id, device_id, device_name, registered_at)
    VALUES (?, ?, ?, ?) ON CONFLICT (thread_id) DO NOTHING
  `);
  const tasks = db.prepare("SELECT * FROM cloud_tasks ORDER BY registered_at DESC, thread_id");
  const hasTasks = db.prepare("SELECT 1 FROM cloud_tasks LIMIT 1");
  const observe = db.prepare("UPDATE cloud_tasks SET tokens = ?, updated_at = ? WHERE thread_id = ?");
  const markPartial = db.prepare("UPDATE cloud_tasks SET partial = 1 WHERE thread_id = ?");
  const finish = db.prepare("UPDATE cloud_tasks SET handled_turn = ? WHERE thread_id = ?");
  const account = db.prepare("SELECT id FROM cloud_account LIMIT 1");
  const bindAccount = db.prepare("INSERT INTO cloud_account (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM cloud_account)");

  return {
    close: () => db.close(),
    useAccount(id) {
      bindAccount.run(id);
      return account.get().id === id;
    },
    register({ task, deviceId, deviceName }) {
      const id = cloudThreadId(task);
      const name = typeof deviceName === "string" ? deviceName.trim() : "";
      if (!id || typeof deviceId !== "string" || !uuid.test(deviceId) || !name || name.length > 60) {
        return "invalid_task";
      }
      insert.run(id, deviceId.toLowerCase(), name, new Date().toISOString());
      return find.get(id).device_id === deviceId.toLowerCase() ? null : "task_conflict";
    },
    hasTasks: () => Boolean(hasTasks.get()),
    get: (id) => find.get(id),
    list: () => tasks.all().map((task) => ({
      threadId: task.thread_id,
      deviceId: task.device_id,
      deviceName: task.device_name,
      registeredAt: task.registered_at,
      updatedAt: task.updated_at,
      tokens: task.tokens ? JSON.parse(task.tokens) : null,
      partial: Boolean(task.partial),
    })),
    record(id, snapshot) {
      if (!snapshot || !Number.isSafeInteger(snapshot.totalTokens) || snapshot.totalTokens < 0) return;
      const row = find.get(id);
      if (!row) return;
      const previous = row.tokens && JSON.parse(row.tokens);
      const tokens = Object.fromEntries(tokenFields.map((key) => [
        key, Number.isSafeInteger(snapshot[key]) && snapshot[key] >= 0 ? snapshot[key] : null,
      ]));
      // Cloud reports a running total. Keep the observed lower bound if its counter resets.
      if (previous && tokens.totalTokens < previous.totalTokens) {
        markPartial.run(id);
        return;
      }
      for (const key of tokenFields) {
        if (tokens[key] === null && previous?.totalTokens === tokens.totalTokens) {
          tokens[key] = previous[key];
        }
      }
      const encoded = JSON.stringify(tokens);
      if (encoded !== row.tokens) observe.run(encoded, new Date().toISOString(), id);
    },
    markPartial: (id) => markPartial.run(id),
    finish: (id, turnId) => finish.run(turnId, id),
  };
}
