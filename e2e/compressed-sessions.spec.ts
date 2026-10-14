import { $, browser, expect } from "@wdio/globals";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";

// Run with CODEX_HOME=CODEX_COMPRESSED_SESSION_FIXTURE, an isolated target folder.
const fixtureHome = join(process.cwd(), "src-tauri", "target", "compressed-session-fixture");
const suite = process.platform === "win32" && fixtureHome === process.env.CODEX_COMPRESSED_SESSION_FIXTURE
  && fixtureHome === process.env.CODEX_HOME ? describe : describe.skip;

suite("Compressed session recovery", () => {
  const accountId = "compressed-session-test";
  const plainPath = join(fixtureHome, "sessions", "rollout-2026-09-30T09-00-00-01977e3d-d9f6-72b7-93cf-f3f2f83c382c.jsonl");
  const raw = [
    { timestamp: "2026-09-30T01:00:00Z", type: "session_meta", payload: { id: "01977e3d-d9f6-72b7-93cf-f3f2f83c382c", cwd: "D:/archive-fixture" } },
    { timestamp: "2026-09-30T01:00:00Z", type: "turn_context", payload: { model: "gpt-6.1-sol", cwd: "D:/archive-fixture" } },
    { timestamp: "2026-09-30T01:00:01Z", type: "event_msg", payload: { type: "user_message", message: "Recover compressed history" } },
    { timestamp: "2026-09-30T01:01:00Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300, total_tokens: 1300 } } } },
  ].map((entry) => JSON.stringify(entry)).join("\n");
  const invoke = (command: string, args: Record<string, unknown> = {}) => browser.execute(
    async (name, parameters) => (window as any).__TAURI_INTERNALS__.invoke(name, parameters), command, args,
  );

  before(async () => {
    await $('[data-testid="account-filter"]').waitForDisplayed({ timeout: 60_000 });
    mkdirSync(join(fixtureHome, "sessions"), { recursive: true });
    writeFileSync(plainPath, raw);
    writeFileSync(join(fixtureHome, "sessions", "unknown.jsonl"), raw.replaceAll("1000", "400").replaceAll("1300", "700"));
    rmSync(`${plainPath}.zst`, { force: true });
    await invoke("scan_usage");
    const db = new DatabaseSync(join(process.env.APPDATA!, "com.ccusage.codex.desktop.e2e", "codex-usage-desktop.db"));
    db.exec("PRAGMA busy_timeout=10000");
    db.prepare("INSERT OR REPLACE INTO usage_accounts VALUES (?, ?, ?)").run(accountId, "Archived account", "2026-09-30");
    db.prepare("UPDATE session_account_assignments SET account_id = ?, account_label = ? WHERE path = ?").run(accountId, "Archived account", plainPath);
    db.close();
  });

  it("keeps account-filtered history and session details after compression", async () => {
    const args = { range: "custom:2026-09-30_2026-09-30", accountId };
    expect((await invoke("fetch_overview", args)).totals.totalTokens).toBe(1300);
    writeFileSync(`${plainPath}.zst`, zstdCompressSync(Buffer.from(raw)));
    rmSync(plainPath);
    await invoke("scan_usage");
    const overview = await invoke("fetch_overview", args);
    expect(overview.totals.totalTokens).toBe(1300);
    expect(overview.totals.costUSD).toBeGreaterThan(0);
    const sessions = await invoke("fetch_session_details", { accountId });
    expect(sessions).toHaveLength(1);
    expect(sessions[0].path).toBe(plainPath);
    const detail = await invoke("fetch_session_detail", { path: plainPath });
    expect(detail.rawJsonl).toBe(raw);
    expect(detail.summary.totalTokens).toBe(1300);

    await browser.refresh();
    const filter = $('[data-testid="account-filter"]');
    await filter.waitForDisplayed({ timeout: 60_000 });
    await browser.waitUntil(async () => (await filter.getHTML()).includes(accountId), { timeout: 60_000 });
    await filter.waitForEnabled({ timeout: 90_000 });
    // The embedded WebView driver does not fire change when clicking a select option.
    await browser.execute((id) => {
      const select = document.querySelector<HTMLSelectElement>('[data-testid="account-filter"]')!;
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, accountId);
    await browser.waitUntil(async () => await browser.execute(() =>
      document.querySelector<HTMLSelectElement>('[data-testid="account-filter"]')?.value) === accountId,
    { timeout: 10_000 });
    await $("button=按月").click();
    const month = $('[data-monthly-row="2026-09"]');
    await month.waitForDisplayed({ timeout: 30_000 });
    expect(await month.getText()).toContain("1,300");
    await browser.saveScreenshot("./src-tauri/target/compressed-history.png");
  }).timeout(180_000);

  it("counts coexisting copies once and reuses the compressed cache", async () => {
    const cached = await invoke("scan_usage");
    expect(cached.metrics.filesParsed).toBe(0);
    expect(cached.metrics.filesReused).toBe(2);
    writeFileSync(plainPath, raw);
    const scan = await invoke("scan_usage");
    expect(scan.metrics.filesScanned).toBe(2);
    expect((await invoke("fetch_overview", { range: "custom:2026-09-30_2026-09-30", accountId })).totals.totalTokens).toBe(1300);
  });
});
