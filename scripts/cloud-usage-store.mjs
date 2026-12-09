import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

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
    CREATE TABLE IF NOT EXISTS cloud_captures (
      thread_id TEXT NOT NULL REFERENCES cloud_tasks(thread_id),
      turn_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      claim_id TEXT NOT NULL UNIQUE,
      finished INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, turn_id)
    ) STRICT;
  `);
  const find = db.prepare("SELECT * FROM cloud_tasks WHERE thread_id = ?");
  const insert = db.prepare(`
    INSERT INTO cloud_tasks (thread_id, device_id, device_name, registered_at)
    VALUES (?, ?, ?, ?) ON CONFLICT (thread_id) DO NOTHING
  `);
  const tasks = db.prepare(`
    SELECT cloud_tasks.*, EXISTS (
      SELECT 1 FROM cloud_captures WHERE thread_id = cloud_tasks.thread_id AND finished = 0
    ) AS pending_capture
    FROM cloud_tasks ORDER BY registered_at DESC, thread_id
  `);
  const observe = db.prepare("UPDATE cloud_tasks SET tokens = ?, updated_at = ? WHERE thread_id = ?");
  const markPartial = db.prepare("UPDATE cloud_tasks SET partial = 1 WHERE thread_id = ?");
  const latest = db.prepare("SELECT * FROM cloud_captures WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1");
  const capture = db.prepare("SELECT * FROM cloud_captures WHERE claim_id = ?");
  const closeCapture = db.prepare("UPDATE cloud_captures SET finished = 1 WHERE claim_id = ?");
  const insertCapture = db.prepare(`
    INSERT INTO cloud_captures (thread_id, turn_id, started_at, claim_id)
    VALUES (?, ?, ?, ?) ON CONFLICT (thread_id, turn_id) DO NOTHING
  `);
  const trackTurn = db.prepare("UPDATE cloud_tasks SET handled_turn = ? WHERE thread_id = ?");

  function transaction(action) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function record(id, snapshot) {
    const row = find.get(id);
    const previous = row.tokens && JSON.parse(row.tokens);
    const tokens = Object.fromEntries(tokenFields.map((key) => [key, snapshot[key] ?? null]));
    // A falling counter leaves the earlier lower bound available.
    if (previous && tokens.totalTokens < previous.totalTokens) {
      markPartial.run(id);
      return;
    }
    for (const key of tokenFields) {
      if (tokens[key] === null && previous?.totalTokens === tokens.totalTokens) tokens[key] = previous[key];
    }
    const encoded = JSON.stringify(tokens);
    if (encoded !== row.tokens) observe.run(encoded, new Date().toISOString(), id);
  }

  return {
    close: () => db.close(),
    register({ task, deviceId, deviceName }) {
      const id = cloudThreadId(task);
      const name = typeof deviceName === "string" ? deviceName.trim() : "";
      if (!id || typeof deviceId !== "string" || !uuid.test(deviceId) || !name || name.length > 60) {
        return "invalid_task";
      }
      insert.run(id, deviceId.toLowerCase(), name, new Date().toISOString());
      return find.get(id).device_id === deviceId.toLowerCase() ? null : "task_conflict";
    },
    list: () => tasks.all().map((task) => ({
      threadId: task.thread_id,
      deviceId: task.device_id,
      deviceName: task.device_name,
      registeredAt: task.registered_at,
      updatedAt: task.updated_at,
      handledTurn: task.handled_turn,
      tokens: task.tokens ? JSON.parse(task.tokens) : null,
      partial: Boolean(task.partial || task.pending_capture),
    })),
    claim({ threadId, turnId, startedAt }) {
      if (!uuid.test(threadId) || typeof turnId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(turnId)
          || !Number.isSafeInteger(startedAt) || startedAt <= 0) return null;
      return transaction(() => {
        const task = find.get(threadId);
        const previous = latest.get(threadId);
        if (!task || task.handled_turn === turnId || previous?.started_at > startedAt) return null;
        const id = randomUUID();
        if (!insertCapture.run(threadId, turnId, startedAt, id).changes) return null;
        trackTurn.run(turnId, threadId);
        if (previous && !previous.finished) {
          markPartial.run(threadId);
          closeCapture.run(previous.claim_id);
        }
        return id;
      });
    },
    upload({ claimId, tokens, finished, complete }) {
      const validCount = (value) => Number.isSafeInteger(value) && value >= 0;
      if (!uuid.test(claimId) || typeof finished !== "boolean" || typeof complete !== "boolean"
          || (tokens !== null && (!validCount(tokens?.totalTokens)
            || Object.keys(tokens).some((key) => !tokenFields.includes(key) || (tokens[key] !== null && !validCount(tokens[key])))))
          || (complete && (!finished || tokens === null))) return false;
      return transaction(() => {
        const row = capture.get(claimId);
        if (!row) return false;
        if (row.finished) return true;
        if (tokens) record(row.thread_id, tokens);
        if (finished) {
          if (!complete) markPartial.run(row.thread_id);
          closeCapture.run(claimId);
        }
        return true;
      });
    },
  };
}
