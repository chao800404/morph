// @vitest-environment node
// SPIKE F3 (never merge): which planned workspace files differ when a full
// Start Live Preview gains one page.
import { describe, expect, it } from "vitest";
import { planThemeSandboxWorkspace } from "./theme-sandbox-workspace";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { STARTER_THEME_FILES } from "@/lib/storefront/starter-theme-files";
import {
  diffWorkspaceFileDigests,
  workspaceFileDigests,
} from "./preview-server-observation";

const PAGE = `import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/spike-f3")({ component: SpikeF3Route });

function SpikeF3Route() {
  return (
    <main></main>
  );
}
`;

const plan = (extra: Array<{ path: string; content: string }>) => {
  const files = [...STARTER_THEME_FILES, ...extra];
  const planned = planThemeSandboxWorkspace({
    files,
    entry: "src/routes/index.tsx",
    buildId: "spike-f3",
    approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
    mode: "preview-server",
    previewRuntime: "start",
    previewContent: { templates: {}, pages: {}, contentTicket: 1 },
  } as Parameters<typeof planThemeSandboxWorkspace>[0]);
  if (!planned.ok) throw new Error(JSON.stringify(planned).slice(0, 500));
  return {
    digests: workspaceFileDigests(planned.workspaceFiles),
    source: new Set(files.map((file) => file.path)),
  };
};

describe("SPIKE F3: the plan of a Start preview across a page add", () => {
  it("differs only in the route file", () => {
    const before = plan([]);
    const after = plan([{ path: "src/routes/spike-f3.tsx", content: PAGE }]);
    const added = diffWorkspaceFileDigests(
      before.digests,
      after.digests,
      after.source,
    );
    const removed = diffWorkspaceFileDigests(
      after.digests,
      before.digests,
      before.source,
    );
    console.log("SPIKE-F3-PLAN add", JSON.stringify(added.paths));
    console.log("SPIKE-F3-PLAN remove", JSON.stringify(removed.paths));
    expect(added.paths).toEqual(["/workspace/src/routes/spike-f3.tsx"]);
    expect(removed.paths).toEqual(["/workspace/src/routes/spike-f3.tsx"]);
  });
});
