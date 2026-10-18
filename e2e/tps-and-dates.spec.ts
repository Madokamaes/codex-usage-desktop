import { $, browser, expect } from "@wdio/globals";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

const fixtureHome = join(process.cwd(), "src-tauri", "target", "tps-session-fixture");
const suite = process.platform === "win32" && process.env.CODEX_TPS_FIXTURE === fixtureHome
  && process.env.CODEX_HOME === fixtureHome ? describe : describe.skip;

suite("Daily TPS and custom calendar dates", () => {
  const invoke = (command: string, args: Record<string, unknown> = {}) => browser.execute(
    async (name, parameters) => (window as any).__TAURI_INTERNALS__.invoke(name, parameters), command, args,
  );
  const entry = (timestamp: string, type: string, payload: unknown) => ({ timestamp, type, payload });
  const usage = (output: number) => ({ input_tokens: 1000, output_tokens: output, reasoning_output_tokens: 50, total_tokens: 1000 + output });

  before(async function () {
    this.timeout(300_000);
    console.log("TPS fixture: waiting for application bootstrap");
    await $('[data-testid="account-filter"]').waitForDisplayed({ timeout: 90_000 });
    mkdirSync(join(fixtureHome, "sessions"), { recursive: true });
    const raw = [
      entry("2026-09-30T01:00:00Z", "session_meta", { id: "tps-fixture", cwd: "D:/tps-fixture" }),
      entry("2026-09-30T01:00:00Z", "event_msg", { type: "task_started", turn_id: "first" }),
      entry("2026-09-30T01:00:00Z", "turn_context", { model: "gpt-6.1-sol", cwd: "D:/tps-fixture" }),
      entry("2026-09-30T01:00:01Z", "response_item", { type: "custom_tool_call", call_id: "tool", name: "test", input: "" }),
      entry("2026-09-30T01:00:01Z", "token_usage_record", { response_id: "one", usage: usage(100) }),
      entry("2026-09-30T01:01:00Z", "response_item", { type: "custom_tool_call_output", call_id: "tool", output: "done" }),
      entry("2026-09-30T01:01:00Z", "event_msg", { type: "token_count", info: { last_token_usage: usage(100) } }),
      entry("2026-09-30T01:01:03Z", "token_usage_record", { response_id: "two", usage: usage(600) }),
      entry("2026-09-30T01:01:03Z", "event_msg", { type: "token_count", info: { last_token_usage: usage(600) } }),
      entry("2026-09-30T01:01:03Z", "event_msg", { type: "task_complete", turn_id: "first" }),
      entry("2026-10-01T01:00:00Z", "event_msg", { type: "task_started", turn_id: "second" }),
      entry("2026-10-01T01:00:00Z", "turn_context", { model: "gpt-6-astra", cwd: "D:/tps-fixture" }),
      entry("2026-10-01T01:00:04Z", "token_usage_record", { response_id: "three", usage: usage(200) }),
      entry("2026-10-01T01:00:04Z", "event_msg", { type: "token_count", info: { last_token_usage: usage(200) } }),
      entry("2026-10-01T01:00:04Z", "event_msg", { type: "task_complete", turn_id: "second" }),
    ].map((value) => JSON.stringify(value)).join("\n");
    writeFileSync(join(fixtureHome, "sessions", "tps.jsonl.zst"), zstdCompressSync(Buffer.from(raw)));
    await invoke("scan_usage");
    console.log("TPS fixture: scanned; refreshing the WebView");
    await browser.execute(() => localStorage.setItem("language", "en"));
    await browser.refresh();
    await $('[data-testid="account-filter"]').waitForDisplayed({ timeout: 90_000 });
    await $('[data-testid="trend-view-tps"]').waitForDisplayed({ timeout: 90_000 });
    console.log("TPS fixture: ready");
  });

  it("aggregates response TPS without counting tools, idle time, or mirrored usage twice", async () => {
    console.log("TPS fixture: checking native overview and chart");
    const overview = await invoke("fetch_overview", { range: "custom:2026-09-30_2026-10-01" });
    expect(overview.totals.outputTokens).toBe(900);
    expect(overview.totals.throughput.samples).toBe(3);
    expect(overview.totals.throughput.elapsedMs).toBe(8000);
    expect(overview.totals.throughput.outputTokens).toBe(900);
    expect(overview.daily[0].throughput.elapsedMs).toBe(4000);
    expect(overview.daily[1].throughput.elapsedMs).toBe(4000);
    await $('[data-testid="trend-view-tps"]').click();
    await expect($('[data-testid="usage-trends-card"]')).toHaveAttribute("data-chart-view", "tps");
    await expect($('[data-metric-kind="throughput"]')).toHaveText(expect.stringContaining("112.50"));
    await browser.waitUntil(async () => browser.execute(() =>
      Array.from(document.querySelectorAll(".recharts-cartesian-axis-tick-value"))
        .some((tick) => Number(tick.textContent) > 0)), { timeout: 10_000, timeoutMsg: "TPS axis did not render numeric ticks" });
    await browser.saveScreenshot("./src-tauri/target/tps-trend.png");
  });

  it("keeps presets and applies independently selected calendar endpoints to daily TPS", async function () {
    this.timeout(300_000);
    console.log("TPS fixture: checking custom calendar endpoints");
    await $('[data-testid="daily-nav-tab"]').click();
    console.log("TPS calendar: daily page opened");
    // Exercise Radix's keyboard entry point in the embedded WebView driver.
    await browser.execute(() => {
      const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Select time range"]')!;
      trigger.focus();
    });
    await browser.keys("Enter");
    console.log("TPS calendar: presets opened");
    const presets = await browser.execute(() => ({
      expanded: document.querySelector('button[aria-label="Select time range"]')?.getAttribute("aria-expanded"),
      radioItems: document.querySelectorAll('[role="menuitemradio"]').length,
    }));
    expect(presets.expanded).toBe("true");
    expect(presets.radioItems).toBe(9);
    await $('[data-testid="custom-range-option"]').click();
    const dialog = $('[role="dialog"]');
    await dialog.waitForDisplayed();
    console.log("TPS calendar: dialog opened");
    await browser.execute(() => {
      for (const [boundary, value] of [["from", "2026-09-01"], ["to", "2026-10-15"]]) {
        const input = document.querySelector<HTMLInputElement>(`[data-testid="custom-date-${boundary}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    console.log("TPS calendar: input months selected");
    const calendarState = await browser.execute(() => ({
      start: new Date(2026, 8, 30).toLocaleDateString(),
      end: new Date(2026, 9, 1).toLocaleDateString(),
      pointerEvents: getComputedStyle(document.querySelector('[data-date-boundary="from"] button[data-day]')!).pointerEvents,
    }));
    console.log("TPS calendar: interactive days", calendarState);
    expect(calendarState.pointerEvents).toBe("auto");
    await $(`[data-date-boundary="from"] button[data-day="${calendarState.start}"]`).click();
    await $(`[data-date-boundary="to"] button[data-day="${calendarState.end}"]`).click();
    console.log("TPS calendar: endpoints selected");
    expect(await browser.execute(() => ["from", "to"].map((boundary) =>
      document.querySelector<HTMLInputElement>(`[data-testid="custom-date-${boundary}"]`)!.value)))
      .toEqual(["2026-09-30", "2026-10-01"]);
    await browser.saveScreenshot("./src-tauri/target/tps-custom-dates.png");
    // Applying removes the clicked button. Dispatch in the WebView so the
    // embedded driver does not retry a stale element after the range changes.
    await browser.execute(() => {
      const apply = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
        .find((button) => button.textContent?.trim() === "Apply Range")!;
      apply.click();
    });
    await browser.waitUntil(async () => browser.execute(() =>
      document.querySelector('button[aria-label="Select time range"]')?.textContent?.trim() === "2026-09-30 ~ 2026-10-01"
      && document.querySelectorAll("[data-daily-row]").length === 2), { timeout: 30_000 });
    const applied = await browser.execute(() => ({
      hasDialog: !!document.querySelector('[role="dialog"]'),
      firstTps: document.querySelector('[data-daily-row="2026-09-30"] [data-metric="tps"]')?.textContent,
      secondTps: document.querySelector('[data-daily-row="2026-10-01"] [data-metric="tps"]')?.textContent,
    }));
    expect(applied.hasDialog).toBe(false);
    expect(applied.firstTps).toContain("175.00");
    expect(applied.secondTps).toContain("50.00");
    await browser.saveScreenshot("./src-tauri/target/tps-daily.png");
  });
});
