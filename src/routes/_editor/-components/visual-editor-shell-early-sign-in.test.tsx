import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { StorefrontThemeFileDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { VisualEditorShell } from "./visual-editor-shell";

/**
 * The preview's frame signs in while the preview starts
 * (early-preview-sign-in.ts), as the shell uses it: the frame then opens the
 * preview itself. Without a finished sign-in, or when the browser did not
 * keep it, the frame signs in as it always has.
 */

const PREVIEW_ORIGIN = `https://pv-${"0".repeat(32)}.preview.morph.test`;
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
const FILE_PATH = "src/components/Hero.tsx";

const getThemeEditor = vi.hoisted(() => vi.fn());
const startPreview = vi.hoisted(() => vi.fn());
const issueAccess = vi.hoisted(() => vi.fn());
const listThemeFiles = vi.hoisted(() => vi.fn());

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
    // Asked again on mount. Left real it goes to a server that is not there,
    // and fails half a second later with a notice of its own.
    listStorefrontThemeFiles: listThemeFiles,
    saveStorefrontThemeFile: vi.fn(),
    getStorefrontThemeFile: vi.fn(),
  }),
);

vi.mock(
  "@/server/storefront/storefront-theme-preview-server.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    startThemePreviewServer: startPreview,
    applyThemePreviewFiles: vi.fn(),
    touchThemePreviewServer: vi.fn(),
    probeThemePreviewAddress: vi.fn(async () => ({
      success: true,
      message: "ok",
      data: { state: "unknown" },
    })),
  }),
);

vi.mock("@/server/storefront/storefront-theme-preview-access.serverFn", () => ({
  issueThemePreviewAccess: issueAccess,
}));

vi.mock("./editor-code-language-support", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./editor-code-language-support")>()),
  configureThemeTypeScript: vi.fn(),
  disposeThemeWorkspaceModels: vi.fn(),
  ensureThemeWorkspaceModels: vi.fn(),
  registerTailwindCompletionProvider: vi.fn(() => ({ dispose: vi.fn() })),
}));

vi.mock("./editor-code-formatter", () => ({
  formatEditorCode: vi.fn(async (content: string) => content),
}));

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

const heroFile = {
  id: "file-hero",
  storefrontId: "storefront-1",
  themeId: "theme-1",
  path: FILE_PATH,
  content: "export default function Hero() { return <section>x</section>; }\n",
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-10-17T00:00:00.000Z",
  updatedAt: "2026-10-17T00:00:00.000Z",
} as StorefrontThemeFileDTO;

const context = {
  previewChannel: {
    editorOrigin: "http://localhost:3000",
    sessionId: PREVIEW_SESSION,
    previewOrigin: PREVIEW_ORIGIN,
  },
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

const themeTree = {
  files: [heroFile],
  tree: [
    {
      name: "src",
      path: "src",
      isDirectory: true,
      children: [
        {
          name: "components",
          path: "src/components",
          isDirectory: true,
          children: [{ name: "Hero.tsx", path: FILE_PATH, isDirectory: false }],
        },
      ],
    },
  ],
  sourceGeneration: 1,
  latestPublishedRevision: null,
};

function renderShell(editor: StorefrontThemeEditorDTO = context) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(
    storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey,
    themeTree as never,
  );
  render(
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={editor}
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
  return client;
}

beforeEach(() => {
  startPreview.mockReset();
  issueAccess.mockReset().mockResolvedValue({
    success: true,
    message: "ok",
    data: { code: "c".repeat(64), expiresAt: "2026-12-23T15:00:00.000Z" },
  });
  listThemeFiles.mockReset().mockResolvedValue({
    success: true,
    message: "ok",
    data: themeTree,
  });
  useThemeWorkspaceStore.setState({ workspaces: {} });
  useEditorWriteGateStore.setState({ gates: {} });
  getThemeEditor.mockResolvedValue({
    success: true,
    message: "ok",
    data: context,
  });
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(toast, "info").mockImplementation(() => "");
  vi.spyOn(toast, "success").mockImplementation(() => "");
  vi.spyOn(toast, "warning").mockImplementation(() => "");
});

afterEach(() => {
  vi.restoreAllMocks();
});

const BEGIN = "/__morph/preview-auth/begin";

const hiddenFrame = () =>
  document.querySelector<HTMLIFrameElement>('iframe[src*="hold=1"]');
const previewFrame = () =>
  document.querySelector<HTMLIFrameElement>(
    'iframe[title$="storefront preview"]',
  );

/** What a frame's page says to the editor. */
function say(frame: HTMLIFrameElement, data: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data,
        origin: PREVIEW_ORIGIN,
        source: frame.contentWindow,
      }),
    );
  });
}

/** A start that answers when it is told to, with a `pv-` address. */
function pendingStart() {
  let answer!: (value: unknown) => void;
  startPreview.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  return async () => {
    await act(async () => {
      answer({
        success: true,
        message: "Live Preview server ready",
        data: { url: `${PREVIEW_ORIGIN}/`, access: "pv-exchange" },
      });
    });
    await waitFor(() => expect(previewFrame()).not.toBeNull());
    return previewFrame()!;
  };
}

async function signedInEarly() {
  await waitFor(() => expect(hiddenFrame()).not.toBeNull());
  const frame = hiddenFrame()!;
  const flowId = new URL(frame.src).searchParams.get("flow")!;
  const post = vi
    .spyOn(frame.contentWindow!, "postMessage")
    .mockImplementation(() => undefined);
  say(frame, {
    type: "morph:preview-auth-begin",
    flowId,
    binderHash: "a".repeat(64),
  });
  await waitFor(() => expect(post).toHaveBeenCalled());
  say(frame, { type: "morph:preview-auth-ready", flowId });
  expect(hiddenFrame()).toBeNull();
}

describe("a preview frame signed in while its preview starts", () => {
  it("opens the preview itself, with no second sign-in", async () => {
    const answer = pendingStart();
    renderShell();
    await signedInEarly();
    const frame = await answer();
    const url = new URL(frame.src);
    expect(url.pathname).toBe("/");
    expect(url.searchParams.get("previewSession")).toBe(PREVIEW_SESSION);
    expect(issueAccess).toHaveBeenCalledTimes(1);
  });

  it("signs in by itself when the browser did not keep the early sign-in", async () => {
    const answer = pendingStart();
    renderShell();
    await signedInEarly();
    const frame = await answer();
    say(frame, { type: "morph:preview-access-ended", reason: "GRANT_UNKNOWN" });
    await waitFor(() =>
      expect(new URL(previewFrame()!.src).pathname).toBe(BEGIN),
    );
    expect(new URL(previewFrame()!.src).searchParams.has("hold")).toBe(false);
  });

  it("reconnects once when access ends, then says so until the author retries", async () => {
    const answer = pendingStart();
    renderShell();
    await waitFor(() => expect(hiddenFrame()).not.toBeNull());
    const frame = await answer();
    const signIn = frame.src;
    const ended = {
      type: "morph:preview-access-ended",
      reason: "GRANT_UNKNOWN",
    };
    startPreview.mockClear();
    say(frame, ended);
    await waitFor(() => expect(startPreview).toHaveBeenCalledTimes(1));
    const again = await answer();
    expect(again.src).not.toBe(signIn);

    say(again, ended);
    expect(
      await screen.findByText("Preview access ended. Retry Preview."),
    ).toBeTruthy();
    // The start's answer is still held; it is not news for the ended frame.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(
      screen.getByText("Preview access ended. Retry Preview."),
    ).toBeTruthy();
    expect(startPreview).toHaveBeenCalledTimes(1);
  });

  it("signs in by itself when the preview is ready first", async () => {
    const answer = pendingStart();
    renderShell();
    await waitFor(() => expect(hiddenFrame()).not.toBeNull());
    const frame = await answer();
    expect(new URL(frame.src).pathname).toBe(BEGIN);
    expect(hiddenFrame()).toBeNull();
  });

  it("does nothing ahead where the preview's address is not known", async () => {
    const answer = pendingStart();
    const { previewOrigin: _unknown, ...previewChannel } =
      context.previewChannel!;
    renderShell({ ...context, previewChannel });
    await waitFor(() => expect(startPreview).toHaveBeenCalled());
    expect(hiddenFrame()).toBeNull();
    const frame = await answer();
    expect(new URL(frame.src).pathname).toBe(BEGIN);
  });
});
