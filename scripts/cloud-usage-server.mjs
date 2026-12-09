import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { openUsageStore } from "./cloud-usage-store.mjs";

const hash = (value) => createHash("sha256").update(value).digest();

export function makeUsageServer({ apiKey, databasePath }) {
  if (typeof apiKey !== "string" || apiKey.trim().length < 32) {
    throw new Error("Set CLOUD_USAGE_API_KEY to a random secret of at least 32 characters.");
  }
  const secret = hash(`Bearer ${apiKey}`);
  const store = openUsageStore(databasePath);
  const routes = new Set(["/v1/tasks", "/v2/claim", "/v2/snapshot"]);
  const report = () => ({ collector: "local", tasks: store.list() });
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
    if (!routes.has(request.url)) {
      send(404, { error: "not_found" });
      return;
    }
    if (request.method === "GET" && request.url === "/v1/tasks") {
      send(200, report());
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
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      send(400, { error: "invalid_task" });
      return;
    }
    try {
      if (request.url === "/v2/claim") {
        send(200, { claimId: store.claim(body) });
        return;
      }
      if (request.url === "/v2/snapshot") {
        const saved = store.upload(body);
        send(saved ? 200 : 400, { saved });
        return;
      }
      const error = store.register(body);
      if (error) {
        send(error === "task_conflict" ? 409 : 400, { error });
        return;
      }
      send(200, report());
    } catch {
      send(500, { error: "cloud_request" });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return { server, store };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server } = makeUsageServer({
    apiKey: process.env.CLOUD_USAGE_API_KEY,
    databasePath: process.env.CLOUD_USAGE_DB || "cloud-usage.sqlite",
  });
  server.listen(Number(process.env.PORT || 8918), "127.0.0.1", () => {
    console.log(`Cloud usage server listening on 127.0.0.1:${server.address().port}`);
  });
}
