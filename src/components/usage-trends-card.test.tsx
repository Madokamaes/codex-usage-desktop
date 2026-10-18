// @vitest-environment jsdom

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { UsageTrendsCard, UsageTrendTooltip } from "./usage-trends-card";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width: 800, height: 300 } } as ResizeObserverEntry],
          this as unknown as globalThis.ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    },
  );
});

describe("UsageTrendTooltip", () => {
  it("renders a numeric TPS scale after switching from token counts", async () => {
    const user = userEvent.setup();
    const { container } = render(<UsageTrendsCard daily={[
      { date: "2026-09-30", inputTokens: 1000, cachedInputTokens: 0, outputTokens: 700, totalTokens: 1700, costUSD: 0.01, throughput: { outputTokens: 700, elapsedMs: 4000, samples: 2 } },
      { date: "2026-10-01", inputTokens: 1000, cachedInputTokens: 0, outputTokens: 200, totalTokens: 1200, costUSD: 0.01, throughput: { outputTokens: 200, elapsedMs: 4000, samples: 1 } },
    ]} metrics={[]} cacheHitRate={0} />);
    await user.click(screen.getByRole("tab", { name: "Estimated TPS" }));
    await waitFor(() => expect(Array.from(container.querySelectorAll(".recharts-cartesian-axis-tick-value"))
      .some((tick) => Number(tick.textContent) > 0)).toBe(true));
  });
  it("switches to daily TPS and keeps missing timing separate from zero speed", async () => {
    const user = userEvent.setup();
    render(<UsageTrendsCard daily={[]} metrics={[]} cacheHitRate={0} />);
    await user.click(screen.getByRole("tab", { name: "Estimated TPS" }));
    expect(screen.getByRole("tab", { name: "Estimated TPS" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("No timing data")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Input" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Usage & cost" }));
    expect(screen.getByRole("button", { name: "Input" })).toBeInTheDocument();
  });
  it("uses an opaque surface so dashboard content does not show through", () => {
    const { container } = render(
      <UsageTrendTooltip
        active
        label="08-19"
        payload={[
          { dataKey: "inputTokens", value: 10 },
          { dataKey: "cachedInputTokens", value: 20 },
          { dataKey: "outputTokens", value: 30 },
          { dataKey: "costUSD", value: 0.25 },
        ]}
        t={(key: string) => key}
      />,
    );

    expect(container.firstElementChild).toHaveClass("bg-surface");
    expect(container.firstElementChild).not.toHaveClass("bg-surface/95", "backdrop-blur-md");
  });

  it("keeps the chart tooltip above the summary metrics", () => {
    const { container } = render(<UsageTrendsCard daily={[]} metrics={[]} cacheHitRate={0} />);

    expect(container.querySelector(".recharts-tooltip-wrapper")).toHaveStyle({ zIndex: "10" });
  });

  it("shows only totals and cost in compact tooltips", () => {
    render(<UsageTrendTooltip active compact label="09-28" payload={[
      { dataKey: "totalTokens", value: 120 },
      { dataKey: "costUSD", value: 0.25 },
    ]} t={(key: string) => key} />);

    expect(screen.getByText("120")).toBeInTheDocument();
    expect(screen.getByText("$0.25")).toBeInTheDocument();
    expect(screen.queryByText("project_modal.input")).not.toBeInTheDocument();
  });

  it("expands the whole chart card and exits with Escape", async () => {
    const user = userEvent.setup();
    render(<UsageTrendsCard daily={[]} metrics={[]} cacheHitRate={0} />);

    await user.click(screen.getByRole("button", { name: "Expand chart to full screen" }));

    expect(screen.getByRole("dialog", { name: "Usage Trends" })).toContainElement(screen.getByTestId("usage-trends-card"));
    expect(document.body.style.overflow).toBe("hidden");
    await user.click(screen.getByRole("button", { name: "Exit full screen" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe("");

    await user.click(screen.getByRole("button", { name: "Expand chart to full screen" }));

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe("");
    expect(screen.getByRole("button", { name: "Expand chart to full screen" })).toBeInTheDocument();
  });

  it("toggles chart series from the legend", async () => {
    const user = userEvent.setup();
    render(<UsageTrendsCard daily={[]} metrics={[]} cacheHitRate={0} />);

    const inputLegend = screen.getByRole("button", { name: "Input" });
    const costLegend = screen.getByRole("button", { name: "Cost" });

    expect(inputLegend).toHaveAttribute("aria-pressed", "true");
    expect(costLegend).toHaveAttribute("aria-pressed", "true");

    await user.click(inputLegend);
    await user.click(costLegend);

    expect(inputLegend).toHaveAttribute("aria-pressed", "false");
    expect(costLegend).toHaveAttribute("aria-pressed", "false");

    await user.click(inputLegend);

    expect(inputLegend).toHaveAttribute("aria-pressed", "true");
    expect(costLegend).toHaveAttribute("aria-pressed", "false");
  });
});
