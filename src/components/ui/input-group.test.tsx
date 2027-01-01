import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { InputGroup, InputGroupInput, InputGroupTextarea } from "./input-group";

afterEach(cleanup);

it("draws the focus line around the group, not again around its input", () => {
  render(
    <InputGroup>
      <InputGroupInput aria-label="Rate" />
      <InputGroupTextarea aria-label="Note" />
    </InputGroup>,
  );
  for (const name of ["Rate", "Note"]) {
    const classes = screen.getByLabelText(name).className.split(" ");
    expect(classes).toContain("focus-visible:outline-none");
    expect(classes).not.toContain("focus-visible:outline-solid");
  }
});
