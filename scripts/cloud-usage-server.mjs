import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { createCollector } from "./cloud-usage-collector.mjs";
import { openUsageStore } from "./cloud-usage-store.mjs";

const hash = (value) => createHash("sha256").update(value).digest();

export function makeUsageServer({ apiKey, databasePath, authFile, connect }) {
  if (typeof apiKey !== "string" || apiKey.trim().length < 32) {
    throw new Error("Set CLOUD_USAGE_API_KEY to a random secret of at least 32 characters.");
  }
  const secret = hash(`Bearer ${apiKey}`);
  const store = openUsageStore(databasePath);
  const collector = createCollector(store, { authFile, connect });
  const server = createServer(async (request, response) => {
    function send(status, body) {
      response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(JSON.stringify(body));
    }

    if (!timingSafeEqual(secret, hash(request.headers.authorization ?? ""))) {
      send(401, { error: "cloud_auth" });
      return;
    }
    if (request.url !== "/v1/tasks") {
      send(404, { error: "not_found" });
      return;
    }
    if (request.method === "GET") {
      send(200, { collector: collector.status(), tasks: store.list() });
      return;
    }
    if (request.method !== "POST") {
      send(405, { error: "method_not_allowed" });
      return;
    }
    let body;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 4096) break;
        chunks.push(chunk);
      }
      if (size > 4096) {
        request.resume();
        send(413, { error: "invalid_task" });
        return;
      }
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      send(400, { error: "invalid_task" });
      return;
    }
    if (!body || typeof body !== "object") {
      send(400, { error: "invalid_task" });
      return;
    }
    try {
      const error = store.register(body);
      if (error) {
        send(error === "task_conflict" ? 409 : 400, { error });
        return;
      }
      send(200, { collector: collector.status(), tasks: store.list() });
      void collector.poll();
    } catch {
      send(500, { error: "cloud_request" });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.on("close", () => collector.stop());
  return { server, store, collector };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const capture = process.env.CLOUD_USAGE_LIVE_CAPTURE === "1";
  if (capture && !process.env.CLOUD_USAGE_CODEX_AUTH_FILE) {
    throw new Error("Set CLOUD_USAGE_CODEX_AUTH_FILE to the server's Codex login file.");
  }
  const { server } = makeUsageServer({
    apiKey: process.env.CLOUD_USAGE_API_KEY,
    databasePath: process.env.CLOUD_USAGE_DB || "cloud-usage.sqlite",
    authFile: capture ? process.env.CLOUD_USAGE_CODEX_AUTH_FILE : undefined,
  });
  server.listen(Number(process.env.PORT || 8918), "127.0.0.1", () => {
    console.log(`Cloud usage server listening on 127.0.0.1:${server.address().port}`);
  });
}
