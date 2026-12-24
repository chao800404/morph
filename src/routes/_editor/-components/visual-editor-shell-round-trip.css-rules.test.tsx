/**
 * A style edit on a TanStack Start site without Tailwind: a rule in the site's
 * stylesheet and a class for it, each written as any Design edit is.
 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import {
  STYLE_AFTER,
  STYLE_SOURCE,
  applyStylePatch,
  controlledThemeFile,
  renderShellWithHero,
  stylePatchTarget,
} from "./visual-editor-shell-round-trip.harness";

const ROOT = "src/routes/__root.tsx";
const CSS = "src/styles/app.css";
const root = { [ROOT]: `import appCss from "../styles/app.css?url"` };
const plain = { ...root, [CSS]: "body {\n  margin: 0;\n}\n" };

beforeEach(() => {
  useThemeWorkspaceStore.setState({ workspaces: {} });
  stylePatchTarget.filePath = "src/components/Hero.tsx";
  stylePatchTarget.elementName = "section";
  stylePatchTarget.styles = { paddingTop: "32px" };
});
afterEach(() => {
  stylePatchTarget.styles = null;
});

function site(files: Record<string, string>, source = STYLE_SOURCE) {
  const server = controlledThemeFile(source);
  for (const [path, content] of Object.entries(files)) {
    server.addOtherFile(path, content);
  }
  renderShellWithHero(source, undefined, undefined, undefined, files);
  return server;
}
const undo = () =>
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  });

describe("a style on a Start site without Tailwind", () => {
  it("is a rule in its stylesheet, and undoing takes the class away first", async () => {
    const server = site(plain);
    applyStylePatch();

    const rule = `${plain[CSS]}.hero-box {\n  padding-top: 32px;\n}\n`;
    await waitFor(() => expect(server.otherFile(CSS)?.content).toBe(rule));
    await waitFor(() =>
      expect(server.file().content).toBe(
        STYLE_SOURCE.replace(`"p-4"`, `"p-4 hero-box"`),
      ),
    );

    undo();
    await waitFor(() => expect(server.file().content).toBe(STYLE_SOURCE));
    expect(server.otherFile(CSS)?.content).toBe(rule);
    undo();
    await waitFor(() =>
      expect(server.otherFile(CSS)?.content).toBe(plain[CSS]),
    );
  });

  it("changes only the stylesheet when the element has a rule", async () => {
    const source = STYLE_SOURCE.replace(`"p-4"`, `"hero-box"`);
    const server = site(
      { ...root, [CSS]: ".hero-box {\n  padding-top: 8px;\n}\n" },
      source,
    );
    applyStylePatch();
    await waitFor(() =>
      expect(server.otherFile(CSS)?.content).toBe(
        ".hero-box {\n  padding-top: 32px;\n}\n",
      ),
    );
    expect(server.file().content).toBe(source);
  });

  it("says so where a control has no CSS to write", () => {
    stylePatchTarget.styles = null;
    const info = vi.spyOn(toast, "info");
    const server = site(plain);
    applyStylePatch();
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining("does not use Tailwind"),
    );
    expect(server.save).not.toHaveBeenCalled();
  });
});

it("is a class where the site's stylesheet brings Tailwind in", async () => {
  const server = site({ ...root, [CSS]: `@import "tailwindcss";\n` });
  applyStylePatch();
  await waitFor(() => expect(server.file().content).toBe(STYLE_AFTER));
  expect(server.otherFile(CSS)?.content).toBe(`@import "tailwindcss";\n`);
});
