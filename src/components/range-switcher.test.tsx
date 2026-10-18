// @vitest-environment jsdom

import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { RangeSwitcher } from "./range-switcher";

beforeAll(async () => { await i18n.changeLanguage("en"); });

async function openCustom() {
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Select time range" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("menuitemradio", { name: "Last 7 Days" })).toBeInTheDocument();
  await user.click(screen.getByRole("menuitem", { name: "Custom" }));
  return user;
}

function Picker({ initial = "custom:2026-09-01_2026-10-15" }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return <><RangeSwitcher value={value} onChange={setValue} /><output data-testid="range-value">{value}</output></>;
}

describe("custom date range", () => {
  it("selects start and end independently in calendars across months and preserves the applied dates", async () => {
    render(<Picker />);
    const user = await openCustom();
    const dialog = screen.getByRole("dialog", { name: "Select Custom Range" });
    const startCalendar = dialog.querySelector('[data-date-boundary="from"]') as HTMLElement;
    const endCalendar = dialog.querySelector('[data-date-boundary="to"]') as HTMLElement;
    expect(within(startCalendar).getAllByRole("combobox")).toHaveLength(2);
    await user.click(within(startCalendar).getByRole("button", { name: /September 10/ }));
    await user.click(within(endCalendar).getByRole("button", { name: /October 10/ }));
    await user.click(screen.getByRole("button", { name: "Apply Range" }));
    expect(screen.getByTestId("range-value")).toHaveTextContent("custom:2026-09-10_2026-10-10");
    await openCustom();
    expect(screen.getByLabelText("Start date")).toHaveValue("2026-09-10");
    expect(screen.getByLabelText("End date")).toHaveValue("2026-10-10");
  });

  it("validates reversed dates, supports a single day, and discards canceled edits", async () => {
    render(<Picker />);
    const user = await openCustom();
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-10-16" } });
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-10-15" } });
    await user.click(screen.getByRole("button", { name: "Apply Range" }));
    expect(screen.getByRole("alert")).toHaveTextContent("End date cannot be earlier than start date.");
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-10-16" } });
    await user.click(screen.getByRole("button", { name: "Apply Range" }));
    expect(screen.getByTestId("range-value")).toHaveTextContent("custom:2026-10-16_2026-10-16");
    await openCustom();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await user.click(screen.getByRole("button", { name: "Apply Range" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Please select both start and end dates.");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await openCustom();
    expect(screen.getByLabelText("Start date")).toHaveValue("2026-10-16");
  });

  it("initializes from the current preset instead of an earlier draft", async () => {
    render(<Picker initial="7d" />);
    const user = await openCustom();
    const from = screen.getByLabelText<HTMLInputElement>("Start date").value;
    const to = screen.getByLabelText<HTMLInputElement>("End date").value;
    expect((Date.parse(to) - Date.parse(from)) / 86400000).toBe(6);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("range-value")).toHaveTextContent("7d");
  });
});
