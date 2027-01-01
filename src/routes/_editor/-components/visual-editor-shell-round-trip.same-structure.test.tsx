/**
 * The preview reports its structure on every DOM commit of the page. A report
 * that says what the last one said is not a reason to render the editor.
 */
import { beforeEach, expect, it, vi } from "vitest";

import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import {
  fromPreview,
  heroNode,
  renderShellWithHero,
  selectHeading,
} from "./visual-editor-shell-round-trip.harness";

const renders = vi.hoisted(() => ({ rail: 0 }));
vi.mock("./editor-panel-rail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./editor-panel-rail")>();
  return {
    ...actual,
    EditorPanelRail: (
      props: React.ComponentProps<typeof actual.EditorPanelRail>,
    ) => {
      renders.rail += 1;
      return <actual.EditorPanelRail {...props} />;
    },
  };
});

beforeEach(() => useThemeWorkspaceStore.setState({ workspaces: {} }));

it("renders for a structure that changed, not for one said again", async () => {
  renderShellWithHero(
    `export function Hero() { return <section><h1>Hi</h1></section>; }`,
    "hero",
  );
  await selectHeading();
  const report = (label: string) =>
    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [{ ...heroNode, label }],
    });
  report("h1");
  const settled = renders.rail;

  for (let count = 0; count < 20; count += 1) report("h1");
  expect(renders.rail - settled).toBe(0);

  report("Renamed");
  expect(renders.rail).toBeGreaterThan(settled);
});
