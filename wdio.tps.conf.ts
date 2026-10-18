import { config as baseConfig } from "./wdio.conf";

export const config: WebdriverIO.Config = {
  ...baseConfig,
  specs: ["./e2e/tps-and-dates.spec.ts"],
  mochaOpts: { ...baseConfig.mochaOpts, timeout: 300_000 },
};
