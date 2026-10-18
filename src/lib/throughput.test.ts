import { describe, expect, it } from "vitest";
import { formatTps, throughputCoverage, tokensPerSecond } from "./throughput";

describe("throughput", () => {
  it("uses total tokens divided by total duration instead of averaging speeds", () => {
    expect(tokensPerSecond({ outputTokens: 100 + 900, elapsedMs: 1000 + 3000, samples: 2 })).toBe(250);
    expect(formatTps({ outputTokens: 1000, elapsedMs: 3000, samples: 1 })).toBe("333.33");
  });

  it("preserves missing timing and reports partial coverage", () => {
    expect(tokensPerSecond(undefined)).toBeNull();
    expect(formatTps({ outputTokens: 100, elapsedMs: 0, samples: 1 })).toBe("--");
    expect(throughputCoverage({ outputTokens: 100, elapsedMs: 1000, samples: 1 }, 400)).toBe(0.25);
  });
});
