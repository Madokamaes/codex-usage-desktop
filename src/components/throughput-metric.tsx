import { useTranslation } from "react-i18next";
import type { ThroughputStats } from "@/lib/api";
import { formatTps, throughputCoverage } from "@/lib/throughput";
import { formatPercent } from "@/lib/formatters";

export function ThroughputMetric({ stats, outputTokens }: { stats?: ThroughputStats; outputTokens: number }) {
  const { t } = useTranslation();
  return <div data-metric="tps" className="space-y-1 tabular-nums" title={t("throughput.explanation")}>
    <div className="font-semibold text-cyan-700 dark:text-cyan-300">{formatTps(stats)} <span className="text-[10px] font-normal text-muted-foreground">tokens/s</span></div>
    <div className="text-[10px] leading-relaxed text-muted-foreground">{stats?.samples
      ? t("throughput.coverage", { count: stats.samples, coverage: formatPercent(throughputCoverage(stats, outputTokens)) })
      : t("throughput.no_data")}</div>
  </div>;
}
