import { $, browser, expect } from "@wdio/globals";

describe("Codex model pricing", () => {
  it("returns standard API rates from the native pricing catalog", async () => {
    const [entry, astra] = await browser.execute(async () => {
      const catalog = await (window as any).__TAURI_INTERNALS__.invoke("fetch_model_pricing_catalog");
      return ["gpt-6.1-sol", "gpt-6.3-astra"].map(name => catalog.models.find((model: any) => model.model === name));
    });

    expect(entry).toMatchObject({
      provider: "openai",
      pricingStatus: "priced",
      inputCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 10,
    });
    expect(entry.cachedInputCostPerMillionTokens).toBeCloseTo(0.1, 10);
    expect(astra).toMatchObject({ pricingStatus: "priced", inputCostPerMillionTokens: 8, outputCostPerMillionTokens: 40 });
    expect(astra.cachedInputCostPerMillionTokens).toBeCloseTo(0.4, 10);
  });

  it("shows direct model rates separately from regional alternatives", async () => {
    await $('[data-testid="models-nav-tab"]').waitForClickable({ timeout: 30_000 });
    await $('[data-testid="models-nav-tab"]').click();
    await $('[data-testid="models-catalog-tab"]').waitForClickable({ timeout: 60_000 });
    await $('[data-testid="models-catalog-tab"]').click();
    const search = $('[data-testid="pricing-search"]');
    await search.waitForDisplayed({ timeout: 15_000 });
    for (const [name, ...rates] of [
      ["gpt-6.1-sol", "$2.00", "$0.10", "$10.00"],
      ["gpt-6.3-astra", "$8.00", "$0.40", "$40.00"],
    ]) {
      await search.setValue(name);
      const row = $(`//tr[td[1]="${name}"]`);
      await row.waitForDisplayed();
      const text = await row.getText();
      for (const rate of rates) expect(text).toContain(rate);
    }
  }).timeout(180_000);
});
