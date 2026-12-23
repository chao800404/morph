import { fireEvent, screen } from "@testing-library/react";

export function openRailPanel(name: "Pages" | "Sections") {
  const trigger = screen.getByRole("button", { name });
  if (trigger.getAttribute("aria-pressed") !== "true") {
    fireEvent.click(trigger);
  }
}
