import { $, browser, expect } from "@wdio/globals";

describe("Dashboard recent update", () => {
  it("prominently shows the compressed-session fix, version, and update time", async () => {
    const dashboard = $("button=仪表盘");
    await dashboard.waitForClickable({ timeout: 30_000 });
    await dashboard.click();
    const notice = $('[data-testid="current-release-notice"]');
    await notice.waitForDisplayed({ timeout: 30_000 });
    const text = await notice.getText();
    expect(text).toContain("3.8.7");
    expect(text).toContain("旧会话压缩");
    expect(text).toContain("分账号统计");
    expect(text).toContain("2026-10-14");
    expect(text).toContain("UTC+8");
    expect(await notice.$("time").getAttribute("datetime")).toBeTruthy();
    await browser.saveScreenshot("./src-tauri/target/recent-update.png");
  });
});
