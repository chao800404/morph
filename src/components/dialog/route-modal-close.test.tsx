import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useCloseOnEscape } from "./route-modal-close";

afterEach(cleanup);

function Surface({ onClose }: { onClose: () => void }) {
  useCloseOnEscape(onClose);
  return (
    <div>
      <Select defaultValue="draft">
        <SelectTrigger aria-label="Status">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="draft">Draft</SelectItem>
          <SelectItem value="published">Published</SelectItem>
        </SelectContent>
      </Select>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button">Actions</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Duplicate</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog>
        <DialogTrigger asChild>
          <button type="button">Open dialog</button>
        </DialogTrigger>
        <DialogContent>
          <DialogTitle>Confirm</DialogTitle>
          <DialogDescription>Nested dialog</DialogDescription>
        </DialogContent>
      </Dialog>
    </div>
  );
}

describe("useCloseOnEscape", () => {
  it("closes the surface when Escape is pressed with no overlay open", () => {
    const onClose = vi.fn();
    render(<Surface onClose={onClose} />);

    fireEvent.keyDown(window, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores Escape while a Radix Select is open, then closes on the next Escape", async () => {
    const onClose = vi.fn();
    render(<Surface onClose={onClose} />);

    const trigger = screen.getByRole("combobox", { name: "Status" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const listbox = await screen.findByRole("listbox");

    fireEvent.keyDown(listbox, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores Escape while a Radix DropdownMenu is open", async () => {
    const onClose = vi.fn();
    render(<Surface onClose={onClose} />);

    fireEvent.pointerDown(screen.getByRole("button", { name: "Actions" }), {
      button: 0,
      ctrlKey: false,
    });
    const menu = await screen.findByRole("menu");

    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ignores Escape while a Radix Dialog is open", async () => {
    const onClose = vi.fn();
    render(<Surface onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: "Open dialog" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("still closes a RouteFullscreenSurface-like role=dialog container without data-state=open", () => {
    const onClose = vi.fn();
    function FullscreenSurface() {
      useCloseOnEscape(onClose);
      return <div role="dialog" aria-modal="true" aria-label="Create product" />;
    }
    render(<FullscreenSurface />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores Escape when an overlay is open even if the keydown is dispatched on window", async () => {
    const onClose = vi.fn();
    render(<Surface onClose={onClose} />);

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Status" }), {
      key: "ArrowDown",
    });
    await screen.findByRole("listbox");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});
