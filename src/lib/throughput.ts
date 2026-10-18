import type { ThroughputStats } from "@/lib/api";

export function tokensPerSecond(stats?: ThroughputStats | null): number | null {
  if (!stats || stats.samples <= 0 || stats.elapsedMs <= 0 || stats.outputTokens <= 0) return null;
  return stats.outputTokens * 1000 / stats.elapsedMs;
}

export function formatTps(stats?: ThroughputStats | null): string {
  const value = tokensPerSecond(stats);
  return value === null ? "--" : value.toFixed(2);
}

export function throughputCoverage(stats: ThroughputStats | null | undefined, outputTokens: number): number {
  return stats && outputTokens > 0 ? Math.min(stats.outputTokens / outputTokens, 1) : 0;
}
