import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { EditorLeaveKind } from "@/lib/storefront/editor/editor-leave-guard";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { postEditorToPreviewMessage } from "@/lib/storefront/editor/preview-protocol";
import { storefrontThemeQueries } from "../-queries/storefront-theme.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import {
  VisualEditorShell,
  type EditorNavigationGuard,
} from "./visual-editor-shell";
import {
  answerFramePings,
  createLiveFrame,
  frameEnvelope,
  modelCurrentBridge,
  reloadFrameDocument,
} from "@/lib/test-utils/preview-frame-handshake";

/**
 * Leaving, or switching pages, before a content edit's debounce has fired.
 *
 * The edit is made the way the canvas makes one (an inline-text commit), so
 * it waits out the real 300ms debounce in the real shell. The router is played
 * by calling the guard the shell hands it, which is what `useBlocker` does.
 *
 * Timing is never raced. Only `setTimeout` is faked, from the moment the edit
 * is made, and the clock is moved in steps far shorter than the debounce: a
 * write that arrives did so because the navigation sent it, not because the
 * timer happened to fire. Every server answer is a promise the test resolves.
 */

const EDITOR_ORIGIN = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://preview.morph.test";
const PREVIEW_SESSION = "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e";
/** The frame comes up and names its page, as a live one does. */
const liveFrame = createLiveFrame({
  origin: PREVIEW_ORIGIN,
  session: PREVIEW_SESSION,
});

const updateSectionProps = vi.hoisted(() => vi.fn());
const getThemeEditor = vi.hoisted(() => vi.fn());

vi.mock(
  "@/server/storefront/storefront-themes.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    updateStorefrontThemeSectionProps: updateSectionProps,
    getStorefrontThemeEditor: getThemeEditor,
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

const baseSearch = {
  template: "index",
  templateId: "template-1",
  viewport: "desktop",
} as StorefrontThemeEditorSearch;

const heroNode = {
  id: "hero:node:heading",
  parentId: null,
  sectionId: "hero",
  label: "Heading",
  kind: "heading",
  tagName: "h1",
  target: {
    sectionId: "hero",
    nodeId: "hero:node:heading",
    elementKey: "heading",
    fieldKey: "heading",
    fieldPath: "heading",
    isSection: false,
  },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAVED = { success: true, data: { draftGeneration: 2, droppedProps: [] } };

/**
 * A saved answer as the server gives it: with the document it now holds,
 * one generation past the one the write was sent at. A write that follows is
 * composed on that document; without it, the editor reads the page first.
 */
function savedWith(heading: string, sentAt = 1) {
  return {
    success: true,
    data: {
      draftGeneration: sentAt + 1,
      droppedProps: [],
      document: {
        version: 1,
        sections: [{ id: "hero", type: "hero", props: { heading } }],
      },
    },
  };
}
const savedEcho = async ({
  data,
}: {
  data: { props: Record<string, unknown>; expectedDraftGeneration: number };
}) =>
  savedWith(
    String(data.props.heading ?? "Welcome"),
    data.expectedDraftGeneration,
  );

function editorHolding(props: Record<string, unknown>) {
  return {
    success: true,
    message: "ok",
    data: {
      ...context,
      templates: [
        {
          ...context.templates[0],
          document: {
            version: 1,
            sections: [{ id: "hero", type: "hero", props }],
          },
        },
      ],
    },
  };
}

function renderShell(
  shellContext: StorefrontThemeEditorDTO = context,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  client.setQueryData(
    themePreviewServerQueries.forTheme("storefront-1", "theme-1").queryKey,
    {
      success: true,
      message: "Live Preview server ready",
      data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview` },
    } as never,
  );
  const guardRef: { current: EditorNavigationGuard | null } = { current: null };
  const shellAt = (
    search: StorefrontThemeEditorSearch,
    nextContext: StorefrontThemeEditorDTO = shellContext,
  ) => (
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={nextContext}
        search={search}
        onSearchChange={vi.fn()}
        navigationGuardRef={guardRef}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(shellAt(baseSearch));
  liveFrame.ready();
  /** The router having moved to `search`, as it does once a navigation goes. */
  const moveTo = (
    search: StorefrontThemeEditorSearch,
    nextContext?: StorefrontThemeEditorDTO,
  ) => act(() => rerender(shellAt(search, nextContext)));
  /** Asks the shell, as the router does, and records the answer. */
  const navigate = (kind: EditorLeaveKind) => {
    const outcome: { blocked?: boolean } = {};
    void guardRef.current!(kind).then((blocked) => {
      outcome.blocked = blocked;
    });
    return outcome;
  };
  return { navigate, moveTo, client };
}

function fromPreview(data: Record<string, unknown>) {
  liveFrame.before(data);
  const frame = document.querySelector("iframe");
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: frameEnvelope({ ...data, previewSession: PREVIEW_SESSION }),
        origin: PREVIEW_ORIGIN,
        source: frame?.contentWindow ?? null,
      }),
    );
  });
  liveFrame.after(data);
}

async function selectHeading() {
  fromPreview({
    type: "morph:storefront-preview-structure",
    nodes: [heroNode],
  });
  const row = await screen.findByText("h1");
  act(() => {
    row.closest("button")?.click();
  });
}

function typeHeading(
  value: string,
  originalValue: string,
  finishRequestId?: number,
) {
  fromPreview({
    type: "morph:storefront-preview-commit-inline-text",
    sectionId: "hero",
    fieldKey: "heading",
    fieldPath: "heading",
    value,
    originalValue,
    ...(finishRequestId === undefined ? {} : { finishRequestId }),
  });
}

/** Moves the clock, well short of the 300ms debounce, and lets work settle. */
const tick = (ms = 20) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    answerFramePings({ origin: PREVIEW_ORIGIN, session: PREVIEW_SESSION });
  });

const saveStatus = () =>
  document
    .querySelector("[data-editor-save-status]")
    ?.getAttribute("aria-label");

const sentHeadings = () =>
  updateSectionProps.mock.calls.map(
    ([request]) =>
      (request as { data: { props: { heading?: string } } }).data.props.heading,
  );

/** Renders, selects the heading, and types into it with the clock frozen. */
async function editBeforeDebounce(value = "Hello") {
  const shell = renderShell();
  await selectHeading();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  typeHeading(value, "Welcome");
  await tick(0);
  return shell;
}

beforeEach(() => {
  useThemeWorkspaceStore.setState({ workspaces: {} });
  useEditorWriteGateStore.setState({ gates: {} });
  getThemeEditor.mockResolvedValue(editorHolding({ heading: "Hello" }));
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(toast, "info").mockImplementation(() => "");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the save state while an edit waits out its debounce", () => {
  it("says Unsaved, not the publish state, until the write is sent", async () => {
    const write = deferred<unknown>();
    updateSectionProps.mockReturnValue(write.promise);
    await editBeforeDebounce();

    // Nothing has been sent; the old toolbar said "Unpublished" here.
    expect(updateSectionProps).not.toHaveBeenCalled();
    expect(saveStatus()).toBe("Unsaved");

    await tick(300);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    expect(saveStatus()).toBe("Saving…");

    write.resolve(SAVED);
    await tick();
    expect(saveStatus()).toMatch(/^(Unpublished|Published)$/);
  });

  it("does not take an older write's answer as saving a newer edit", async () => {
    const first = deferred<unknown>();
    updateSectionProps
      .mockReturnValueOnce(first.promise)
      .mockImplementation(savedEcho);
    await editBeforeDebounce();
    await tick(300);
    expect(sentHeadings()).toEqual(["Hello"]);

    // Typed again while the first write is out.
    typeHeading("Hello again", "Hello");
    first.resolve(savedWith("Hello"));
    await tick();

    // The answer was for "Hello"; "Hello again" has not been sent.
    expect(sentHeadings()).toEqual(["Hello"]);
    expect(saveStatus()).toBe("Unsaved");

    await tick(300);
    expect(sentHeadings()).toEqual(["Hello", "Hello again"]);
    expect(saveStatus()).toMatch(/^(Unpublished|Published)$/);
  });
});

describe("navigating before the debounce fired", () => {
  it("sends the edit at once, and navigates only once it is stored", async () => {
    const write = deferred<unknown>();
    updateSectionProps.mockReturnValue(write.promise);
    const { navigate } = await editBeforeDebounce();

    const outcome = navigate("leave-editor");
    await tick();

    // Sent by the navigation, 20ms in: the debounce has not fired.
    expect(sentHeadings()).toEqual(["Hello"]);
    expect(outcome.blocked).toBeUndefined();

    write.resolve(SAVED);
    await tick();
    expect(outcome.blocked).toBe(false);

    // The cancelled debounce does not send it a second time.
    await tick(1_000);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
  });

  it("stays, keeps the edit and says so when the save fails", async () => {
    updateSectionProps.mockResolvedValue({
      success: false,
      message: "The heading is too long.",
    });
    const { navigate } = await editBeforeDebounce();

    const outcome = navigate("leave-editor");
    await tick();

    expect(outcome.blocked).toBeUndefined();
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Your changes were not saved");
    expect(dialog.textContent).toContain("The heading is too long.");

    act(() => {
      screen.getByRole("button", { name: "Stay here" }).click();
    });
    await tick();
    expect(outcome.blocked).toBe(true);
    // Kept, and shown as not saved.
    expect(saveStatus()).toBe("Save failed");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("does not send again, or navigate, when an earlier save got no answer", async () => {
    updateSectionProps.mockRejectedValue(new Error("offline"));
    const { navigate } = await editBeforeDebounce();
    await tick(300);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);

    // A newer edit, then a navigation: the unanswered write may have landed,
    // so nothing goes until the author checks.
    typeHeading("Hello again", "Hello");
    const outcome = navigate("leave-editor");
    await tick();

    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    expect(outcome.blocked).toBeUndefined();
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "It could not be confirmed whether an earlier save was stored.",
    );

    act(() => {
      screen.getByRole("button", { name: "Leave and discard" }).click();
    });
    await tick(1_000);
    expect(outcome.blocked).toBe(false);
    // Discarded means not sent after the author left, either.
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
  });

  it("sends nothing while writes are paused", async () => {
    updateSectionProps.mockResolvedValue(SAVED);
    const { navigate } = await editBeforeDebounce();
    act(() => {
      useEditorWriteGateStore
        .getState()
        .pause(
          { storefrontId: "storefront-1", themeId: "theme-1" },
          "AUTH_REQUIRED",
          "theme",
        );
    });

    const outcome = navigate("switch-page");
    await tick();

    expect(updateSectionProps).not.toHaveBeenCalled();
    expect(outcome.blocked).toBeUndefined();
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "Your sign-in has expired.",
    );

    act(() => {
      screen
        .getByRole("button", { name: "Switch, keep draft unsaved" })
        .click();
    });
    await tick(1_000);
    expect(outcome.blocked).toBe(false);
    // Paused writes stay paused: the debounce that was cancelled is not
    // replaced by a send of its own.
    expect(updateSectionProps).not.toHaveBeenCalled();
  });

  it("cancels the navigation when the author types again while it waits", async () => {
    const write = deferred<unknown>();
    updateSectionProps
      .mockReturnValueOnce(write.promise)
      .mockImplementation(savedEcho);
    const { navigate } = await editBeforeDebounce();

    const outcome = navigate("switch-page");
    await tick();
    expect(sentHeadings()).toEqual(["Hello"]);

    typeHeading("Hello again", "Hello");
    await tick();
    expect(outcome.blocked).toBe(true);
    expect(toast.info).toHaveBeenCalledWith(
      "Stayed on this page because you kept editing.",
      expect.anything(),
    );

    // The first save landing does not revive the navigation, and the newer
    // edit is saved on its own schedule.
    write.resolve(savedWith("Hello"));
    await tick(300);
    expect(sentHeadings()).toEqual(["Hello", "Hello again"]);
    expect(outcome.blocked).toBe(true);
  });

  it("offers a way out of a save that does not answer", async () => {
    updateSectionProps.mockReturnValue(new Promise(() => {}));
    const { navigate } = await editBeforeDebounce();

    const outcome = navigate("leave-editor");
    await tick(399);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await tick(1);
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "Saving your changes…",
    );

    act(() => {
      screen.getByRole("button", { name: "Leave without waiting" }).click();
    });
    await tick();
    expect(outcome.blocked).toBe(false);
  });

  it("goes at once when nothing is waiting", async () => {
    updateSectionProps.mockResolvedValue(SAVED);
    const { navigate } = await editBeforeDebounce();
    await tick(300);
    await tick();
    expect(updateSectionProps).toHaveBeenCalledTimes(1);

    const outcome = navigate("leave-editor");
    await tick(0);
    expect(outcome.blocked).toBe(false);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
  });
});

describe("a held draft when nothing is waiting to be sent", () => {
  /**
   * The write gate's answers keep the draft and stop the navigation, page
   * switches included; leaving never sends it again to get away.
   */
  it("stops a page switch on a conflicted edit, without resending it", async () => {
    updateSectionProps.mockResolvedValue({
      success: false,
      message: "Template draft was modified concurrently.",
      error: "TEMPLATE_DRAFT_CONFLICT",
    });
    const { navigate } = await editBeforeDebounce();
    await tick(300);
    await tick();
    expect(saveStatus()).toBe("Out of date");
    expect(updateSectionProps).toHaveBeenCalledTimes(1);

    const outcome = navigate("switch-page");
    await tick();

    expect(outcome.blocked).toBeUndefined();
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "out of date with the document",
    );

    act(() => {
      screen
        .getByRole("button", { name: "Switch, keep draft unsaved" })
        .click();
    });
    await tick(1_000);
    // Switched, and still not resent: the draft waits for the rebase.
    expect(outcome.blocked).toBe(false);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
    expect(saveStatus()).toBe("Out of date");
    expect(
      screen.getByRole("button", { name: "Load latest, keep mine" }),
    ).toBeTruthy();
  });

  it("stops a page switch on a write whose outcome is unknown, without resending it", async () => {
    updateSectionProps.mockRejectedValue(new Error("offline"));
    const { navigate } = await editBeforeDebounce();
    await tick(300);
    await tick();
    expect(updateSectionProps).toHaveBeenCalledTimes(1);

    const outcome = navigate("switch-page");
    await tick();

    expect(outcome.blocked).toBeUndefined();
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "It could not be confirmed whether an earlier save was stored.",
    );
    act(() => {
      screen.getByRole("button", { name: "Stay here" }).click();
    });
    await tick(1_000);
    expect(outcome.blocked).toBe(true);
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
  });

  it("does not send while the account has lost permission, and leaves only when told", async () => {
    updateSectionProps.mockResolvedValue(SAVED);
    const { navigate } = await editBeforeDebounce();
    act(() => {
      useEditorWriteGateStore
        .getState()
        .pause(
          { storefrontId: "storefront-1", themeId: "theme-1" },
          "ACCESS_DENIED",
          "theme",
        );
    });

    const outcome = navigate("leave-editor");
    await tick();

    expect(outcome.blocked).toBeUndefined();
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "Your account is not allowed to make this change.",
    );
    act(() => {
      screen.getByRole("button", { name: "Leave and discard" }).click();
    });
    await tick(1_000);
    expect(outcome.blocked).toBe(false);
    expect(updateSectionProps).not.toHaveBeenCalled();
  });
});

describe("a draft kept across a page switch", () => {
  /** Home (A) and a product template (B), each with its own section. */
  const twoPages = {
    ...context,
    templates: [
      context.templates[0],
      {
        id: "template-2",
        type: "product",
        name: "Product",
        document: {
          version: 1,
          sections: [{ id: "banner", type: "banner", props: { title: "B" } }],
        },
        draftGeneration: 1,
        version: 1,
      },
    ],
  } as unknown as StorefrontThemeEditorDTO;
  const pageB = {
    template: "product",
    templateId: "template-2",
    viewport: "desktop",
  } as StorefrontThemeEditorSearch;

  it("stays A's: B is not written, and back on A the rebase sends A's draft to A", async () => {
    updateSectionProps.mockResolvedValue({
      success: false,
      message: "Template draft was modified concurrently.",
      error: "TEMPLATE_DRAFT_CONFLICT",
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // A as another writer left it, for the rebase to read.
    client.setQueryData(
      storefrontThemeQueries.detail("storefront-1", "theme-1").queryKey,
      {
        success: true,
        data: {
          ...twoPages,
          templates: [
            {
              ...twoPages.templates[0],
              draftGeneration: 5,
              document: {
                version: 1,
                sections: [
                  {
                    id: "hero",
                    type: "hero",
                    props: { heading: "Theirs", cta: "New" },
                  },
                ],
              },
            },
            twoPages.templates[1],
          ],
        },
      } as never,
    );
    const { navigate, moveTo } = renderShell(twoPages, client);
    await selectHeading();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    typeHeading("Hello", "Welcome");
    await tick(300);
    await tick();
    expect(saveStatus()).toBe("Out of date");

    // A to B, keeping the draft.
    const toB = navigate("switch-page");
    await tick();
    act(() => {
      screen
        .getByRole("button", { name: "Switch, keep draft unsaved" })
        .click();
    });
    await tick();
    expect(toB.blocked).toBe(false);
    moveTo(pageB);
    await tick(1_000);

    // Nothing was written for B, and A's conflict is still A's.
    const requests = () =>
      updateSectionProps.mock.calls.map(
        ([request]) =>
          (
            request as {
              data: {
                templateId: string;
                sectionId: string;
                props: Record<string, unknown>;
              };
            }
          ).data,
      );
    expect(requests().map((request) => request.templateId)).toEqual([
      "template-1",
    ]);
    expect(saveStatus()).toBe("Out of date");

    // Back to A, and the update resends A's draft, rebased, to A.
    moveTo(baseSearch);
    await tick();
    updateSectionProps.mockResolvedValue(SAVED);
    act(() => {
      screen.getByRole("button", { name: "Load latest, keep mine" }).click();
    });
    await tick();
    await tick();
    // Read-back rebases the retained draft, then waits for the current frame
    // to acknowledge every section before another explicit write attempt.
    expect(requests()).toHaveLength(1);
    act(() => {
      screen.getByRole("button", { name: "Load latest, keep mine" }).click();
    });
    await tick();
    await tick();

    expect(requests()).toHaveLength(2);
    expect(requests()[1]).toMatchObject({
      templateId: "template-1",
      sectionId: "hero",
      // Only the edited field is sent; the server retains its latest CTA
      // through the existing partial-merge contract, not a client echo.
      props: { heading: "Hello" },
    });
    expect(requests()[1]!.props).toEqual({ heading: "Hello" });
    expect(
      requests().some((request) => request.templateId === "template-2"),
    ).toBe(false);
  });
});

describe("text still open for typing on the canvas", () => {
  const finishRequests = () =>
    vi
      .mocked(postEditorToPreviewMessage)
      .mock.calls.map(
        ([, message]) =>
          message as { type: string; commit?: boolean; requestId?: number },
      )
      .filter(
        (message) =>
          message.type === "morph:storefront-preview-finish-inline-text",
      );

  /** Opens an inline edit on the heading, as the preview reports one. */
  async function openInlineEdit() {
    const shell = renderShell();
    await selectHeading();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fromPreview({
      type: "morph:storefront-preview-inline-text-editing",
      editing: true,
    });
    await tick(0);
    return shell;
  }

  it("counts as unsaved, and is warned about on reload", async () => {
    await openInlineEdit();

    expect(saveStatus()).toBe("Unsaved");
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("is finished on the author's say-so, saved, and only then navigated from", async () => {
    const write = deferred<unknown>();
    updateSectionProps.mockReturnValue(write.promise);
    const { navigate } = await openInlineEdit();

    const outcome = navigate("leave-editor");
    await tick();
    // Asked, not decided: nothing ended, nothing sent.
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "You are still editing text on the page",
    );
    expect(finishRequests()).toEqual([]);

    act(() => {
      screen
        .getByRole("button", { name: "Finish editing and continue" })
        .click();
    });
    await tick(0);
    expect(finishRequests()).toMatchObject([
      { type: "morph:storefront-preview-finish-inline-text", commit: true },
    ]);
    const requestId = finishRequests()[0]!.requestId!;

    // The preview answers as it does: the commit naming the request, then
    // the close.
    typeHeading("Typed on the canvas", "Welcome", requestId);
    fromPreview({
      type: "morph:storefront-preview-inline-text-editing",
      editing: false,
    });
    await tick();

    // Not cancelled by its own commit, and sent at once.
    expect(sentHeadings()).toEqual(["Typed on the canvas"]);
    expect(outcome.blocked).toBeUndefined();

    write.resolve(SAVED);
    await tick();
    expect(outcome.blocked).toBe(false);
  });

  /** Opens an edit, asks to leave, chooses finish; returns what it asked. */
  async function finishing(write: Promise<unknown>) {
    updateSectionProps.mockReturnValue(write);
    const shell = await openInlineEdit();
    const outcome = shell.navigate("leave-editor");
    await tick();
    act(() => {
      screen
        .getByRole("button", { name: "Finish editing and continue" })
        .click();
    });
    await tick(0);
    return { ...shell, outcome, requestId: finishRequests()[0]!.requestId! };
  }

  it("is cancelled by an ordinary commit arriving while it finishes", async () => {
    const { outcome } = await finishing(deferred<unknown>().promise);

    // Not the request's answer: no id, so it is the author editing again.
    typeHeading("Typed elsewhere", "Welcome");
    await tick(0);

    expect(outcome.blocked).toBe(true);
  });

  it("is cancelled by an undo arriving while it finishes", async () => {
    updateSectionProps.mockResolvedValue(SAVED);
    const shell = renderShell();
    await selectHeading();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // An earlier edit, saved, so there is something to undo; the document
    // now holds it.
    typeHeading("Saved before", "Welcome");
    await tick(300);
    await tick();
    shell.moveTo(baseSearch, {
      ...context,
      templates: [
        {
          ...context.templates[0],
          document: {
            version: 1,
            sections: [
              { id: "hero", type: "hero", props: { heading: "Saved before" } },
            ],
          },
        },
      ],
    } as unknown as StorefrontThemeEditorDTO);
    await tick();
    fromPreview({
      type: "morph:storefront-preview-inline-text-editing",
      editing: true,
    });
    await tick(0);
    const outcome = shell.navigate("leave-editor");
    await tick();
    act(() => {
      screen
        .getByRole("button", { name: "Finish editing and continue" })
        .click();
    });
    await tick(0);

    // The editor's own Ctrl+Z. A frame's history shortcut is advisory only
    // (W1 change 2) and undoes nothing; see the describe below.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true }),
      );
    });
    await tick(0);

    expect(outcome.blocked).toBe(true);
  });

  it("lets the request's own commit through once: a repeat is input", async () => {
    const { outcome, requestId } = await finishing(deferred<unknown>().promise);

    typeHeading("Typed on the canvas", "Welcome", requestId);
    await tick(0);
    expect(outcome.blocked).toBeUndefined();

    // The same answer again, while finishing is still open.
    typeHeading("Typed on the canvas, again", "Typed on the canvas", requestId);
    await tick(0);
    expect(outcome.blocked).toBe(true);
  });

  it("treats the request's commit arriving after the edit closed as input", async () => {
    const write = deferred<unknown>();
    const { outcome, requestId } = await finishing(write.promise);
    typeHeading("Typed on the canvas", "Welcome", requestId);
    fromPreview({
      type: "morph:storefront-preview-inline-text-editing",
      editing: false,
    });
    await tick();
    // Saving now, the edit over.
    expect(sentHeadings()).toEqual(["Typed on the canvas"]);
    expect(outcome.blocked).toBeUndefined();

    typeHeading("Late", "Typed on the canvas", requestId);
    await tick(0);
    expect(outcome.blocked).toBe(true);
  });

  it("is put back, not sent, when the author discards it", async () => {
    updateSectionProps.mockResolvedValue(SAVED);
    const { navigate } = await openInlineEdit();

    const outcome = navigate("leave-editor");
    await tick();
    act(() => {
      screen.getByRole("button", { name: "Discard text and leave" }).click();
    });
    await tick(1_000);

    expect(finishRequests()).toMatchObject([
      { type: "morph:storefront-preview-finish-inline-text", commit: false },
    ]);
    expect(outcome.blocked).toBe(false);
    expect(updateSectionProps).not.toHaveBeenCalled();
  });

  it("is not taken as finished when the frame is replaced while finishing it", async () => {
    updateSectionProps.mockResolvedValue(SAVED);
    const { navigate, client } = await openInlineEdit();

    const outcome = navigate("leave-editor");
    await tick();
    act(() => {
      screen
        .getByRole("button", { name: "Finish editing and continue" })
        .click();
    });
    await tick(0);
    // The preview reloads (a new address) before it answers: the typed text
    // went with the old document.
    act(() => {
      client.setQueryData(
        themePreviewServerQueries.forTheme("storefront-1", "theme-1").queryKey,
        {
          success: true,
          message: "Live Preview server ready",
          data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview?again` },
        } as never,
      );
    });
    await tick();

    expect(outcome.blocked).toBeUndefined();
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "could not be finished, so it was not saved",
    );
    expect(updateSectionProps).not.toHaveBeenCalled();
  });

  it("stays when the page does not finish the edit", async () => {
    const { navigate } = await openInlineEdit();

    const outcome = navigate("switch-page");
    await tick();
    act(() => {
      screen
        .getByRole("button", { name: "Finish editing and continue" })
        .click();
    });
    // The preview never answers.
    await tick(2_000);

    expect(outcome.blocked).toBeUndefined();
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "could not be finished, so it was not saved",
    );
  });
});

describe("reloading or closing the tab", () => {
  const unload = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("warns only while an edit is not stored", async () => {
    updateSectionProps.mockResolvedValue(SAVED);
    await editBeforeDebounce();

    expect(unload()).toBe(true);

    await tick(300);
    await tick();
    expect(saveStatus()).toMatch(/^(Unpublished|Published)$/);
    expect(unload()).toBe(false);
  });
});

describe("a list conflict the update stopped on", () => {
  it("offers Discard mine for an undeclared list, and every message names it", async () => {
    const rows = (...titles: string[]) =>
      titles.map((title) => ({ id: title.toLowerCase(), title }));
    const withRows = (items: unknown, generation = 1) =>
      ({
        ...context,
        templates: [
          {
            ...context.templates[0],
            draftGeneration: generation,
            document: {
              version: 1,
              sections: [
                {
                  id: "hero",
                  type: "hero",
                  props: { heading: "Welcome", items },
                },
              ],
            },
          },
        ],
      }) as unknown as StorefrontThemeEditorDTO;
    updateSectionProps.mockResolvedValue({
      success: false,
      message: "Template draft was modified concurrently.",
      error: "TEMPLATE_DRAFT_CONFLICT",
    });
    // The other writer added a row in front.
    const latest = {
      success: true,
      message: "ok",
      data: withRows(rows("C", "A", "B"), 7),
    };
    getThemeEditor.mockResolvedValue(latest);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(
      storefrontThemeQueries.detail("storefront-1", "theme-1").queryKey,
      latest as never,
    );
    const { navigate } = renderShell(withRows(rows("A", "B")), client);

    fromPreview({
      type: "morph:storefront-preview-structure",
      nodes: [
        {
          ...heroNode,
          id: "hero:node:row-title",
          target: {
            sectionId: "hero",
            nodeId: "hero:node:row-title",
            fieldKey: "title",
            fieldPath: "items.1.title",
            itemId: "b",
            isSection: false,
          },
        },
      ],
    });
    const row = await screen.findByText("h1");
    act(() => {
      row.closest("button")?.click();
    });
    fromPreview({
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "title",
      fieldPath: "items.1.title",
      value: "B edited",
      originalValue: "B",
    });
    await waitFor(() => expect(saveStatus()).toBe("Out of date"));
    act(() => {
      screen.getByRole("button", { name: "Load latest, keep mine" }).click();
    });
    // This fixture has no Theme contentFields declaration for `items`, so the
    // Inspector has no array card for a list-only discard. The user's rule
    // (Task 41 31-B): where no path-scoped discard exists, the generic
    // "Discard mine…" for that section is the way out, and every message
    // names it rather than hedging about what the Inspector may show.
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "Use Discard mine… in the toolbar to discard all of your unsaved changes to hero",
        ),
      ),
    );
    expect(toast.error).not.toHaveBeenCalledWith(
      expect.stringContaining("if the Inspector exposes one"),
    );
    expect(screen.getByRole("button", { name: "Discard mine…" })).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: /Discard unsaved changes to items/i,
      }),
    ).toBeNull();
    expect(updateSectionProps).toHaveBeenCalledTimes(1);

    // Leaving would lose the draft: it is stopped, and the dialog points at
    // the way out that works here. Pointing at "keep mine" would send the
    // author round in a circle.
    const leaving = navigate("leave-editor");
    const leaveDialog = await screen.findByRole("alertdialog", {}, { timeout: 5000 });
    expect(leaveDialog.textContent).toContain("Use Discard mine… in the toolbar");
    expect(leaveDialog.textContent).not.toContain("if the Inspector exposes one");
    act(() => {
      screen.getByRole("button", { name: "Stay here" }).click();
    });
    await waitFor(() => expect(leaving.blocked).toBe(true));
    expect(saveStatus()).toBe("Out of date");
    expect(screen.getByRole("button", { name: "Discard mine…" })).toBeTruthy();

    // Another page of the same editor asks first, as it does for every held
    // draft, and goes only once the author says to keep it unsaved. The
    // draft stays in this tab with its way out, and nothing is sent.
    const switching = navigate("switch-page");
    const switchDialog = await screen.findByRole(
      "alertdialog",
      {},
      { timeout: 5000 },
    );
    expect(switching.blocked).toBeUndefined();
    expect(switchDialog.textContent).toContain("Use Discard mine… in the toolbar");
    act(() => {
      screen
        .getByRole("button", { name: "Switch, keep draft unsaved" })
        .click();
    });
    await waitFor(() => expect(switching.blocked).toBe(false));
    expect(saveStatus()).toBe("Out of date");
    expect(screen.getByRole("button", { name: "Discard mine…" })).toBeTruthy();
    expect(updateSectionProps).toHaveBeenCalledTimes(1);

    // The exit asks first and states exactly what goes: every unsaved change
    // to that section, which here is the list, and nothing of other sections.
    act(() => {
      screen.getByRole("button", { name: "Discard mine…" }).click();
    });
    const discardDialog = await screen.findByRole("alertdialog");
    expect(discardDialog.textContent).toContain(
      "all of your unsaved changes to hero (items)",
    );
    expect(discardDialog.textContent).toContain(
      "Other sections keep their changes",
    );
    act(() => {
      screen.getByRole("button", { name: "Discard and load latest" }).click();
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Discard mine…" })).toBeNull(),
    );
    expect(saveStatus()).not.toBe("Out of date");
    expect(updateSectionProps).toHaveBeenCalledTimes(1);
  });
});

describe("an inline edit open when the Theme's data is fetched again", () => {
  const sentToPreview = (type: string) =>
    vi
      .mocked(postEditorToPreviewMessage)
      .mock.calls.map(([, message]) => message as { type?: string })
      .filter((message) => message.type === type);
  const routeSyncs = () => sentToPreview("morph:storefront-preview-set-route");

  /** A preview that has said it is ready, with the route sent to it once. */
  function readyShell(shellContext?: StorefrontThemeEditorDTO) {
    const shell = renderShell(shellContext);
    fromPreview({ type: "morph:storefront-preview-ready" });
    expect(routeSyncs()).toEqual([
      expect.objectContaining({ templateId: "template-1", routePath: null }),
    ]);
    return shell;
  }

  // Telling the preview its route again ends the edit open on it: a Theme
  // with a router finishes the edit before navigating, committing what was
  // typed so far. A save fetches the Theme again, and a double click in that
  // window opened an edit only for it to close half a second later (E2E
  // leave-before-save, run after content-fields-sidecar).
  it("is neither ended nor sent when the same document arrives again", async () => {
    updateSectionProps.mockResolvedValue(SAVED);
    const { moveTo } = readyShell();
    fromPreview({
      type: "morph:storefront-preview-inline-text-editing",
      editing: true,
    });
    await act(async () => {});
    expect(saveStatus()).toBe("Unsaved");

    // The fetch a save makes, answered: equal to what is held, a new object.
    moveTo(baseSearch, structuredClone(context));
    await act(async () => {});

    // The page was asked for nothing: what is typed there stays there.
    expect(routeSyncs()).toHaveLength(1);
    expect(
      sentToPreview("morph:storefront-preview-finish-inline-text"),
    ).toEqual([]);
    expect(updateSectionProps).not.toHaveBeenCalled();
    expect(saveStatus()).toBe("Unsaved");
  });

  it("sends the route again for another page, another document, or a new frame", async () => {
    // A current bridge: each document names itself and answers the editor's
    // pings (C5 option A), so a reload in the frame is a confirmed new document.
    modelCurrentBridge();
    const twoDocuments = {
      ...context,
      templates: [
        ...context.templates,
        {
          ...context.templates[0],
          id: "template-2",
          type: "product",
          name: "Product",
        },
      ],
    } as unknown as StorefrontThemeEditorDTO;
    const { moveTo } = readyShell(twoDocuments);

    moveTo({ ...baseSearch, routePath: "/about" }, twoDocuments);
    await act(async () => {});
    expect(routeSyncs()).toHaveLength(2);
    expect(routeSyncs()[1]).toMatchObject({ routePath: "/about" });

    moveTo(
      { ...baseSearch, template: "product", templateId: "template-2" },
      twoDocuments,
    );
    await act(async () => {});
    expect(routeSyncs()).toHaveLength(3);
    expect(routeSyncs()[2]).toMatchObject({
      templateId: "template-2",
      routePath: null,
    });

    // The frame was rebuilt and said so: it has no route until it is told.
    reloadFrameDocument();
    fromPreview({ type: "morph:storefront-preview-ready" });
    await act(async () => {});
    expect(routeSyncs()).toHaveLength(4);
    expect(routeSyncs()[3]).toMatchObject({ templateId: "template-2" });
  });
});
