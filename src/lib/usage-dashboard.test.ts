import { expect, it } from "vitest";
import { getExportFileName } from "./usage-dashboard";

it("exports custom calendar ranges with a filename valid on Windows", () => {
  const dates = { startDate: "2026-09-30", endDate: "2026-10-01" };
  expect(getExportFileName("custom:2026-09-30_2026-10-01", dates, "xlsx"))
    .toBe("codex-usage-custom-2026-09-30_to_2026-10-01.xlsx");
  expect(getExportFileName("7d", dates, "markdown"))
    .toBe("codex-usage-7d-2026-09-30_to_2026-10-01.md");
});
