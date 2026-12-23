import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { postEditorToPreviewMessage } from "@/lib/storefront/editor/preview-protocol";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { listStorefrontThemeFiles } from "@/server/storefront/storefront-theme-files.serverFn";
import {
  applyThemePreviewFiles,
  probeThemePreviewAddress,
  startThemePreviewServer,
  touchThemePreviewServer,
} from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import {
  PREVIEW_RELOAD_STALLED_MESSAGE,
  VisualEditorShell,
} from "./visual-editor-shell";

/**
 * A ready frame whose document began reloading after a failed hot import,
 * and whose reload never commits.
 *
 * The old document stays up and keeps answering the heartbeat, but it
 * confirms no revision again. Its answers say it is reloading
 * (`reloading: true`); the editor gives the reload a bounded time to bring a
 * new document up, then takes the existing automatic recovery: one
 * reconnect, then Retry Preview.
 */

const EDITOR_ORIGIN = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const SESSION = "aaaaaaaa-1111-4111-8111-111111111111";
const DOC_A = "a".repeat(32);
const DOC_B = "b".repeat(32);
const DOC_C = "c".repeat(32);

const getThemeEditor = vi.hoisted(() => vi.fn());

vi.mock(
  "@/server/storefront/storefront-themes.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getStorefrontThemeEditor: getThemeEditor,
  }),
);
vi.mock(
  "@/server/storefront/storefront-theme-files.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    listStorefrontThemeFiles: vi.fn(),
  }),
);
vi.mock(
  "@/server/storefront/storefront-theme-preview-server.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    startThemePreviewServer: vi.fn(),
    applyThemePreviewFiles: vi.fn(),
    touchThemePreviewServer: vi.fn(),
    probeThemePreviewAddress: vi.fn(),
  }),
);
vi.mock("@/lib/storefront/editor/preview-protocol", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  postEditorToPreviewMessage: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({
    to,
    children,
    ...rest
  }: {
    to?: string;
    children?: React.ReactNode;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

const context = {
  previewChannel: { editorOrigin: EDITOR_ORIGIN, sessionId: PREVIEW_SESSION },
  storefront: {
    id: "storefront-1",
    name: "Store",
    domain: null,
    status: "active",
  },
  theme: { id: "theme-1", name: "Theme", sourceGeneration: 1 },
  templates: [
    {
      id: "template-1",
      type: "index",
      name: "Home",
      document: {
        version: 1,
        sections: [{ id: "hero", type: "hero", props: { heading: "Welcome" } }],
      },
      draftGeneration: 1,
      version: 1,
    },
  ],
} as unknown as StorefrontThemeEditorDTO;

const routeFile = {
  id: "file-index",
  storefrontId: "storefront-1",
  themeId: "theme-1",
  path: "src/routes/index.tsx",
  content: "export default function Index() { return <main />; }\n",
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: "2026-12-09T00:00:00.000Z",
};
const tree = () => ({
  files: [routeFile],
  tree: [
    {
      name: "src",
      path: "src",
      isDirectory: true,
      children: [
        {
          name: "routes",
          path: "src/routes",
          isDirectory: true,
          children: [
            { name: "index.tsx", path: routeFile.path, isDirectory: false },
          ],
        },
      ],
    },
  ],
  sourceGeneration: 1,
  latestPublishedRevision: null,
});

function renderShell() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(
    themePreviewServerQueries.forTheme("storefront-1", "theme-1").queryKey,
    {
      success: true,
      message: "Live Preview server ready",
      data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview` },
    } as never,
  );
  client.setQueryData(
    storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey,
    tree() as never,
  );
  return render(
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={context}
        search={
          {
            template: "index",
            templateId: "template-1",
            viewport: "desktop",
          } as StorefrontThemeEditorSearch
        }
        onSearchChange={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

const frame = () => document.querySelector("iframe");

/** The document active in the frame: the one a ping reaches. */
let active: string | null = null;
/** Whether the active document answers that it is reloading. */
let reloading = false;
let answeredPings = 0;
/** Whether the active document has stopped answering altogether. */
let silent = false;

type Posted = {
  type: string;
  heartbeatId?: number;
  routeRequestId?: number;
  styleRevision?: number;
};
const posted = () =>
  vi
    .mocked(postEditorToPreviewMessage)
    .mock.calls.map(([, message]) => message as Posted);

function dispatchFrom(id: string | null, data: Record<string, unknown>) {
  const current = frame();
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          ...data,
          previewSession: PREVIEW_SESSION,
          ...(id === null ? {} : { previewDocument: id }),
        },
        origin: PREVIEW_ORIGIN,
        source: current?.contentWindow ?? null,
      }),
    );
  });
}

/** The active document answers every ping it has not answered yet. */
function answerPings() {
  if (silent) return;
  const pings = posted().filter(
    (message) => message.type === "morph:storefront-preview-ping",
  );
  for (const ping of pings.slice(answeredPings)) {
    answeredPings += 1;
    dispatchFrom(active, {
      type: "morph:storefront-preview-pong",
      heartbeatId: ping.heartbeatId,
      ...(reloading ? { reloading: true } : {}),
    });
  }
}

function fromDocument(id: string | null, data: Record<string, unknown>) {
  dispatchFrom(id, data);
  answerPings();
}

const tick = (ms = 20) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    answerPings();
  });

/** Lets `ms` pass a second at a time, answering pings as a live page does. */
async function live(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) await tick(1_000);
}

/** Document `id` becomes the active one and says it is ready. */
async function ready(id: string) {
  active = id;
  fromDocument(id, {
    type: "morph:storefront-preview-ready",
    capabilities: ["selection-field-section", "section-presentation-ack-v1"],
  });
  await tick(0);
  await tick(0);
  fromDocument(id, {
    type: "morph:storefront-preview-route-applied",
    routeRequestId: posted()
      .filter((message) => message.type === "morph:storefront-preview-set-route")
      .at(-1)?.routeRequestId,
    routePath: "/",
  });
  await tick(0);
}

async function frameUp(id: string) {
  renderShell();
  await waitFor(() => expect(frame()).toBeTruthy());
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
  await ready(id);
  // Healthy for a moment: the heartbeat runs, and nothing reconnects.
  await live(6_000);
}

beforeEach(() => {
  active = null;
  reloading = false;
  silent = false;
  answeredPings = 0;
  useThemeWorkspaceStore.setState({
    acceptedGenerations: {},
    observedGenerations: {},
    generations: {},
    workspaces: {},
    files: {},
    activeWorkspaceKey: null,
  });
  useThemeWorkspaceStore.getState().setBaseSourceGeneration(1, {
    storefrontId: "storefront-1",
    themeId: "theme-1",
  });
  useEditorWriteGateStore.setState({ gates: {} });
  getThemeEditor.mockReset();
  getThemeEditor.mockResolvedValue({ success: true, message: "ok", data: context });
  vi.mocked(postEditorToPreviewMessage).mockReset();
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(toast, "info").mockImplementation(() => "");
  vi.spyOn(toast, "warning").mockImplementation(() => "");
  vi.spyOn(toast, "success").mockImplementation(() => "");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.mocked(listStorefrontThemeFiles).mockReset();
  vi.mocked(listStorefrontThemeFiles).mockImplementation(
    async () => ({ success: true, message: "ok", data: tree() }) as never,
  );
  vi.mocked(startThemePreviewServer).mockReset();
  vi.mocked(startThemePreviewServer).mockResolvedValue({
    success: true,
    message: "Live Preview server ready",
    data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview` },
  } as never);
  vi.mocked(touchThemePreviewServer).mockReset();
  vi.mocked(touchThemePreviewServer).mockResolvedValue({
    success: true,
    message: "Live Preview server checked",
    data: {
      previewId: "preview-1",
      serving: true,
      servedInstance: { session: SESSION, serial: 1 },
    },
  } as never);
  vi.mocked(applyThemePreviewFiles).mockReset();
  vi.mocked(applyThemePreviewFiles).mockImplementation(
    async (request: unknown) =>
      ({
        success: true,
        message: "Live Preview files written",
        data: {
          previewId: "preview-1",
          changed: [],
          unchanged: (
            request as { data: { files: Array<{ path: string }> } }
          ).data.files.map((file) => file.path),
          skipped: [],
          servedInstance: { session: SESSION, serial: 1 },
        },
      }) as never,
  );
  vi.mocked(probeThemePreviewAddress).mockReset();
  vi.mocked(probeThemePreviewAddress).mockResolvedValue({
    success: true,
    message: "ok",
    data: { state: "unknown" },
  } as never);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("a ready frame whose reload never commits", () => {
  it("is left alone while it answers plainly", async () => {
    await frameUp(DOC_A);
    const first = frame();
    await live(40_000);
    expect(frame()).toBe(first);
    expect(startThemePreviewServer).not.toHaveBeenCalled();
  });

  it("is given its reload's time, then reconnected once through the automatic recovery", async () => {
    await frameUp(DOC_A);
    const first = frame();

    // From here on the document says it is reloading, and nothing new comes up.
    reloading = true;
    await live(14_000);
    expect(frame()).toBe(first);
    expect(startThemePreviewServer).not.toHaveBeenCalled();

    // The next ping reports the mark at most 5 s after it was set, and the
    // check runs every second: about 21 s in all.
    await live(8_000);
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(frame()).not.toBe(first);
  });

  it("is not reconnected when a new document's ready is confirmed as the time runs out", async () => {
    await frameUp(DOC_A);
    const first = frame();
    reloading = true;
    await live(10_000);

    // The reload commits. Its ready is confirmed, and the clock runs past
    // the old document's deadline before React has rendered the new round.
    act(() => {
      reloading = false;
      active = DOC_B;
      fromDocument(DOC_B, {
        type: "morph:storefront-preview-ready",
        capabilities: ["selection-field-section", "section-presentation-ack-v1"],
      });
      vi.advanceTimersByTime(12_000);
    });
    await tick(0);
    await tick(0);
    fromDocument(DOC_B, {
      type: "morph:storefront-preview-route-applied",
      routeRequestId: posted()
        .filter((message) => message.type === "morph:storefront-preview-set-route")
        .at(-1)?.routeRequestId,
      routePath: "/",
    });
    await live(10_000);
    expect(frame()).toBe(first);
    expect(startThemePreviewServer).not.toHaveBeenCalled();

    // The new document's own failed import is judged from its own mark.
    reloading = true;
    await live(22_000);
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(frame()).not.toBe(first);
  });

  it("fails with Retry Preview when the reconnected frame stalls the same way within a minute of being ready", async () => {
    await frameUp(DOC_A);
    const first = frame();
    reloading = true;
    await live(22_000);
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    const second = frame();
    expect(second).not.toBe(first);

    // The reconnect's frame comes up healthy.
    reloading = false;
    answeredPings = posted().filter(
      (message) => message.type === "morph:storefront-preview-ping",
    ).length;
    await ready(DOC_C);
    await live(50_000);
    expect(frame()).toBe(second);

    // Then it stalls too. Its first marked pong comes before a minute of
    // readiness, so the time given to its reload does not count as healthy.
    reloading = true;
    await live(25_000);
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(frame()).toBe(second);
    expect(screen.getByText(PREVIEW_RELOAD_STALLED_MESSAGE)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Retry Preview/ })).toBeTruthy();
  });
});

describe("the heartbeat of a ready round", () => {
  it("gives a newly loaded document one ping interval without treating load as a pong", async () => {
    await frameUp(DOC_A);
    const first = frame()!;
    silent = true;
    await live(12_000);
    act(() => { first.dispatchEvent(new Event("load")); });
    await live(3_000);
    expect(frame()).toBe(first);
    expect(startThemePreviewServer).not.toHaveBeenCalled();
    // Repeated iframe loads cannot postpone recovery indefinitely.
    for (let i = 0; i < 6; i++) {
      act(() => { first.dispatchEvent(new Event("load")); });
      await tick(1_000);
    }
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(frame()).not.toBe(first);
  });

  it("keeps the frame when the editor itself was asleep, and still catches one that stays silent", async () => {
    await frameUp(DOC_A);
    const first = frame();
    await live(10_000);

    // A background tab, or a computer that slept: no timer ran, and the
    // first ones to run find the last answer long past.
    vi.setSystemTime(Date.now() + 82_000);
    await live(20_000);
    expect(frame()).toBe(first);
    expect(startThemePreviewServer).not.toHaveBeenCalled();

    // A preview that did die meanwhile is found in the usual time.
    vi.setSystemTime(Date.now() + 82_000);
    silent = true;
    await live(14_000);
    expect(frame()).toBe(first);
    await live(3_000);
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(frame()).not.toBe(first);
  });

  it("starts again for a new document whose ready and source confirmation land in one render", async () => {
    await frameUp(DOC_A);
    const first = frame();
    const revision = posted()
      .filter(
        (message) => message.type === "morph:storefront-preview-update-theme-files",
      )
      .at(-1)?.styleRevision;
    expect(revision).toEqual(expect.any(Number));

    // The page reloads by itself. Its ready is confirmed and its source
    // acknowledged before React renders: the key and the phase end as they
    // were, and only the ready round moved.
    act(() => {
      active = DOC_B;
      fromDocument(DOC_B, {
        type: "morph:storefront-preview-ready",
        capabilities: ["selection-field-section", "section-presentation-ack-v1"],
      });
      fromDocument(DOC_B, {
        type: "morph:storefront-preview-theme-files-applied",
        styleRevision: revision,
      });
    });
    await tick(0);
    await live(10_000);
    expect(frame()).toBe(first);

    // The new round is watched: a stall in it is still caught.
    reloading = true;
    await live(22_000);
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(frame()).not.toBe(first);
  });

  it("counts a marked document that then went silent as unhealthy from its mark (mark at about 55 s, expiry at about 70 s)", async () => {
    await frameUp(DOC_A);
    reloading = true;
    await live(22_000);
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    const second = frame();

    reloading = false;
    answeredPings = posted().filter(
      (message) => message.type === "morph:storefront-preview-ping",
    ).length;
    await ready(DOC_C);
    await live(50_000);
    expect(frame()).toBe(second);

    // One marked answer, then nothing at all.
    reloading = true;
    const before = answeredPings;
    while (answeredPings === before) await tick(1_000);
    silent = true;
    await live(22_000);

    // Liveness names the failure, but the minute of readiness that would
    // have refilled the budget ended at the mark: no second reconnect.
    expect(startThemePreviewServer).toHaveBeenCalledTimes(1);
    expect(frame()).toBe(second);
    expect(screen.getByText(/Live Preview stopped responding/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Retry Preview/ })).toBeTruthy();
  });
});
