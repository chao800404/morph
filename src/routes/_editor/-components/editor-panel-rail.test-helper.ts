import { fireEvent, screen } from "@testing-library/react";

export function openRailPanel(name: "頁面" | "區塊") {
  const trigger = screen.getByRole("button", { name });
  if (trigger.getAttribute("aria-pressed") !== "true") {
    fireEvent.click(trigger);
  }
}
