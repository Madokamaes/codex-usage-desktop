import { $, browser, expect } from "@wdio/globals";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

describe("Cloud Token dashboard", () => {
  it("registers a Cloud task through Tauri and displays separate device totals", async () => {
    const task = "96af87ec-042c-41f0-b2b9-3b6021059c4a";
    const secret = "cloud-e2e-fixture-test-token-00001";
    let registration: { task: string; deviceId: string; deviceName: string } | undefined;
    const server = createServer(async (request, response) => {
      if (request.url !== "/v1/tasks" || request.headers.authorization !== `Bearer ${secret}`) {
        response.writeHead(401).end();
        return;
      }
      if (request.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        registration = JSON.parse(Buffer.concat(chunks).toString());
      }
      const tasks = [
        {
          threadId: "5ca223e4-afc4-453f-9631-dafce2384d95",
          deviceId: "ce4840a3-a268-45eb-9d8a-6180879dd754",
          deviceName: "Other PC",
          tokens: { totalTokens: 71, inputTokens: 50, cachedInputTokens: 13, outputTokens: 21 },
          partial: false,
        },
      ];
      if (registration) {
        tasks.push({
          threadId: task,
          deviceId: registration.deviceId,
          deviceName: registration.deviceName,
          tokens: { totalTokens: 37, inputTokens: 30, cachedInputTokens: 10, outputTokens: 7 },
          partial: false,
        });
      }
      response.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ collector: "local", tasks }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      await browser.switchToWindow(await browser.getWindowHandle());
      await expect($("#root")).toBeDisplayed();
      await browser.execute(() => {
        localStorage.removeItem("cloud_usage_server");
        sessionStorage.removeItem("cloud_usage_server_key");
      });
      await $('[data-testid="cloud-nav-tab"]').click();
      await $('input[name="cloud-server"]').setValue(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await $('input[name="cloud-key"]').setValue(secret);
      await $('form:has(input[name="cloud-server"]) button[type="submit"]').click();
      await $('input[name="cloud-device"]').waitForDisplayed({ timeout: 12_000 });
      await expect($('[data-testid="cloud-capture-toggle"]')).toBeDisplayed();
      await $('input[name="cloud-device"]').setValue("Current PC");
      await $('input[name="cloud-task"]').setValue(task);
      await $('form:has(input[name="cloud-task"]) button[type="submit"]').click();
      await expect($("table")).toHaveText(expect.stringContaining("Current PC"));
      await expect($("table")).toHaveText(expect.stringContaining("Other PC"));
      await expect($("table")).toHaveText(expect.stringContaining("37"));
      expect(registration?.task).toBe(task);
      expect(registration?.deviceName).toBe("Current PC");
      expect(registration?.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});
