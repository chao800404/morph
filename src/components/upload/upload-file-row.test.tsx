import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UploadFileRow } from "./upload-file-row";

afterEach(cleanup);

it("names the file and removes it", () => {
  const remove = vi.fn();
  render(<UploadFileRow name="site.zip" detail="2 MB" onRemove={remove} />);
  expect(screen.getByText("2 MB")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove site.zip" }));
  expect(remove).toHaveBeenCalledOnce();
});

it("cannot be removed while it is worked on, or when nothing removes it", () => {
  const { rerender } = render(
    <UploadFileRow
      name="site.zip"
      detail="Uploading"
      status="busy"
      onRemove={vi.fn()}
    />,
  );
  expect(screen.getByRole("button")).toHaveProperty("disabled", true);
  rerender(<UploadFileRow name="site.zip" detail="Uploaded" status="done" />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Uploaded");
});
