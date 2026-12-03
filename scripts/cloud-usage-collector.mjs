import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import WebSocket from "ws";

const endpoint = "wss://codex-cloud-backend.chatgpt.com/";
const maxRecentAge = 5 * 60;
const maxConnections = 4;

export async function dialCloud(login) {
  const socket = new WebSocket(endpoint, [
    "codex-app-server", "codex-client.codex-usage-desktop", `openai-bearer.${login.token}`,
  ], {
    handshakeTimeout: 10_000,
    maxPayload: 2 * 1024 * 1024,
    followRedirects: false,
    origin: "https://chatgpt.com",
    headers: {
      "ChatGPT-Account-Id": login.accountId,
      "X-OpenAI-Product-Sku": "codex",
      "X-OpenAI-Allow-Environmentless-Fallback": "true",
      originator: "codex-usage-desktop",
    },
  });
  const pending = new Map();
  const subscribers = new Set();
  let nextId = 1;
  const stop = () => socket.terminate();
  socket.on("error", stop);
  socket.on("close", () => {
    for (const reply of pending.values()) reply.reject(new Error("cloud_disconnected"));
    for (const listener of subscribers) listener(null);
  });
  socket.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      stop();
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      stop();
      return;
    }
    if (message.method === "account/chatgptAuthTokens/refresh" && message.id !== undefined) {
      stop();
      return;
    }
    const reply = pending.get(message.id);
    if (reply && !message.method) {
      if (message.error) {
        reply.reject(Object.assign(new Error("cloud_rpc_error"), {
          goalsDisabled: message.error.code === -32600 && message.error.message === "goals feature is disabled",
        }));
      } else {
        reply.resolve(message.result);
      }
    } else if (message.id === undefined) {
      for (const listener of subscribers) listener(message);
    }
  });
  const connection = {
    close: stop,
    subscribe(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    call(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("cloud_timeout")), 8_000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }), (error) => {
          if (error) reject(new Error("cloud_send_failed"));
        });
      }).finally(() => {
        clearTimeout(pending.get(id)?.timer);
        pending.delete(id);
      });
    },
  };
  try {
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("close", () => reject(new Error("cloud_connect_failed")));
    });
    await connection.call("initialize", {
      clientInfo: { name: "codex-usage-desktop", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }));
    return connection;
  } catch {
    stop();
    throw new Error("cloud_unavailable");
  }
}

export function createCollector(store, { authFile, connect = dialCloud }) {
  const active = new Map();
  let status = authFile ? "waiting" : "disabled";
  let nextPoll = 0;
  let checking = false;
  let stopped = false;

  async function watch(login, row) {
    const threadId = row.id;
    let cloud;
    let unsubscribe;
    let timeout;
    let resumed = false;
    let connected = false;
    try {
      cloud = await connect(login);
      active.set(threadId, cloud);
      if (stopped) return;
      const { data } = await cloud.call("thread/turns/list", { threadId, limit: 1, itemsView: "notLoaded" });
      const turn = data?.[0];
      if (turn?.status !== "inProgress" || !turn.id || turn.id === store.get(threadId)?.handled_turn) return;
      const goal = await cloud.call("thread/goal/get", { threadId }).catch((error) => {
        if (!error.goalsDisabled) throw error;
        return { goal: null };
      });
      if (goal?.goal !== null && goal?.goal?.status !== "complete") return;
      const queue = await cloud.call("thread/queue/list", { threadId, limit: 1 });
      if (!Array.isArray(queue?.data) || queue.data.length > 0 || queue.nextCursor) return;
      const check = await cloud.call("thread/turns/list", { threadId, limit: 1, itemsView: "notLoaded" });
      if (check.data?.[0]?.id !== turn.id || check.data[0].status !== "inProgress" ||
          Date.now() / 1000 - row.updatedAt > maxRecentAge || stopped) return;

      let sawFinal = false;
      let sawTokens = false;
      let latest;
      let resolve;
      const done = new Promise((finish) => { resolve = finish; });
      unsubscribe = cloud.subscribe((message) => {
        if (!message) return resolve();
        const params = message.params;
        if (params?.threadId !== threadId) return;
        if (message.method === "thread/tokenUsage/updated" && params.turnId === turn.id) {
          const snapshot = params.tokenUsage?.total;
          if (!Number.isSafeInteger(snapshot?.totalTokens) || snapshot.totalTokens < 0) return;
          sawTokens = true;
          if (connected) {
            try {
              store.record(threadId, snapshot);
            } catch {
              sawTokens = false;
              resolve();
            }
          } else if (!latest || snapshot.totalTokens >= latest.totalTokens) {
            latest = snapshot;
          }
        }
        if (message.method === "turn/completed" && params.turn?.id === turn.id) {
          sawFinal = true;
          resolve();
        }
      });
      // A dropped reply leaves the resume outcome unknown. Don't repeat it for this turn.
      store.finish(threadId, turn.id);
      resumed = true;
      const reply = await cloud.call("thread/resume", { threadId, excludeTurns: true });
      if (reply?.resumeKind !== "warm") {
        store.markPartial(threadId);
        return;
      }
      connected = true;
      if (latest) store.record(threadId, latest);
      timeout = setTimeout(resolve, 6 * 60 * 60 * 1000);
      await done;
      if (!sawFinal || !sawTokens) store.markPartial(threadId);
    } catch {
      if (resumed) store.markPartial(threadId);
    } finally {
      clearTimeout(timeout);
      unsubscribe?.();
      cloud?.close();
      active.delete(threadId);
    }
  }

  async function poll() {
    if (stopped || !authFile || checking || active.size >= maxConnections ||
        Date.now() < nextPoll || !store.hasTasks()) return;
    checking = true;
    let cloud;
    try {
      const auth = await readLogin(authFile);
      const accountHash = createHash("sha256").update(auth.account_id).digest("hex");
      if (!store.useAccount(accountHash)) throw new Error("cloud_account_changed");
      const login = { token: auth.access_token, accountId: auth.account_id };
      cloud = await connect(login);
      let cursor;
      for (let page = 0; !stopped && page < 3 && active.size < maxConnections; page++) {
        const result = await cloud.call("thread/list", {
          limit: 50, sortKey: "updated_at", sortDirection: "desc", cursor,
        });
        if (!Array.isArray(result?.data)) throw new Error("cloud_protocol_changed");
        for (const row of result.data) {
          if (active.size >= maxConnections) break;
          if (row.originator !== "codex_cloud" || row.status?.type === "idle" || !Number.isFinite(row.updatedAt) ||
              Date.now() / 1000 - row.updatedAt > maxRecentAge || active.has(row.id) ||
              !store.get(row.id)) continue;
          active.set(row.id, null);
          void watch(login, row);
        }
        cursor = result.nextCursor;
        if (!cursor || result.data.some((row) => Date.now() / 1000 - row.updatedAt > maxRecentAge)) break;
      }
      status = "ready";
    } catch (error) {
      status = ["cloud_login_required", "cloud_account_changed"].includes(error.message)
        ? error.message : "cloud_unavailable";
      nextPoll = Date.now() + 30_000;
    } finally {
      cloud?.close();
      checking = false;
    }
  }

  const timer = authFile ? setInterval(() => { void poll(); }, 8_000) : null;
  return {
    poll,
    status: () => status,
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const cloud of active.values()) cloud?.close();
    },
  };
}

async function readLogin(authFile) {
  try {
    const { tokens } = JSON.parse((await readFile(authFile, "utf8")).replace(/^\uFEFF/, ""));
    if (typeof tokens?.access_token === "string" && tokens.access_token &&
        typeof tokens.account_id === "string" && tokens.account_id) return tokens;
  } catch {
    // Report a login problem without logging file paths or credentials.
  }
  throw new Error("cloud_login_required");
}
