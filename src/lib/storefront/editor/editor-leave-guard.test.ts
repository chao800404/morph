import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyEditorNavigation,
  createEditorLeaveGuard,
  isRouteDocumentAdoption,
  type EditorLeaveFlush,
  type EditorLeavePrompt,
} from "./editor-leave-guard";

describe("isRouteDocumentAdoption", () => {
  const editor = "/store/s/themes/t/editor";
  const at = (search: Record<string, unknown>, pathname = editor) => ({
    pathname,
    search,
  });
  const known = {
    createdRouteDocuments: new Map([["/about", "route-about"]]),
    isSharedDocument: (id: string) => id === "index" || id === "product",
  };

  it("lets the editor move from the borrowed index onto the route document it created", () => {
    expect(
      isRouteDocumentAdoption(
        at({ routePath: "/about", templateId: "index" }),
        at({ routePath: "/about", templateId: "route-about", template: "page" }),
        known,
      ),
    ).toBe(true);
  });

  it("is not a page switch on another route, even to a document it created", () => {
    expect(
      isRouteDocumentAdoption(
        at({ routePath: "/contact", templateId: "index" }),
        at({ routePath: "/about", templateId: "route-about" }),
        known,
      ),
    ).toBe(false);
  });

  it("does not let another document on the same route through", () => {
    expect(
      isRouteDocumentAdoption(
        at({ routePath: "/about", templateId: "index" }),
        at({ routePath: "/about", templateId: "someone-elses" }),
        known,
      ),
    ).toBe(false);
  });

  it("only replaces a shared document, never a route's own", () => {
    expect(
      isRouteDocumentAdoption(
        at({ routePath: "/about", templateId: "route-other" }),
        at({ routePath: "/about", templateId: "route-about" }),
        known,
      ),
    ).toBe(false);
    // Nor the way back, from the route's document to the index.
    expect(
      isRouteDocumentAdoption(
        at({ routePath: "/about", templateId: "route-about" }),
        at({ routePath: "/about", templateId: "index" }),
        known,
      ),
    ).toBe(false);
  });

  it("knows nothing it was not told by the server, whatever the URL says", () => {
    expect(
      isRouteDocumentAdoption(
        at({ routePath: "/about", templateId: "index" }),
        at({ routePath: "/about", templateId: "route-about", adopt: "1" }),
        { ...known, createdRouteDocuments: new Map() },
      ),
    ).toBe(false);
  });

  it("never covers leaving the editor or a missing id", () => {
    expect(
      isRouteDocumentAdoption(
        at({ routePath: "/about", templateId: "index" }),
        at(
          { routePath: "/about", templateId: "route-about" },
          "/store/s/themes/other/editor",
        ),
        known,
      ),
    ).toBe(false);
    // A missing id on the way in: still no adoption without the document
    // this editor created.
    expect(
      isRouteDocumentAdoption(
        at({ routePath: "/about" }),
        at({ routePath: "/about", templateId: "someone-elses" }),
        known,
      ),
    ).toBe(false);
  });

  // PR #495 owner invariant 1: a route without its own document keeps no
  // borrowed id in the address, so the editor's adoption of the document
  // its own write created goes from no id to that id. (This used to be
  // asserted false: the address always carried the borrowed index id.)
  it("lets the editor move from no id onto the route document it created", () => {
    expect(
      isRouteDocumentAdoption(
        at({ routePath: "/about" }),
        at({ routePath: "/about", templateId: "route-about" }),
        known,
      ),
    ).toBe(true);
  });
});

/**
 * A navigation that arrives while an edit is still waiting to be saved.
 *
 * Every outcome is a promise the test resolves by hand and the only timer is
 * faked, so "navigated before the debounce fired" is a fixed order of calls,
 * not a race against a 300ms timer.
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(initiallyPending = true) {
  let pending = initiallyPending;
  const flushes: Array<ReturnType<typeof deferred<EditorLeaveFlush>>> = [];
  const prompts: Array<EditorLeavePrompt | null> = [];
  const discard = vi.fn();
  const onBlocked = vi.fn();
  const flush = vi.fn(() => {
    const next = deferred<EditorLeaveFlush>();
    flushes.push(next);
    return next.promise;
  });
  const guard = createEditorLeaveGuard({
    hasPendingWrites: () => pending,
    flush,
    onPrompt: (prompt) => prompts.push(prompt),
    discard,
    onBlocked,
    promptDelayMs: 400,
  });
  return {
    guard,
    flush,
    flushes,
    prompts,
    discard,
    onBlocked,
    setPending: (value: boolean) => {
      pending = value;
    },
    lastPrompt: () => prompts.at(-1),
  };
}

/** Lets the guard's promise callbacks run. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a navigation with nothing waiting", () => {
  it("goes at once and sends nothing", async () => {
    const { guard, flush, prompts } = harness(false);

    await expect(guard.request("leave-editor")).resolves.toBe(false);

    expect(flush).not.toHaveBeenCalled();
    expect(prompts).toEqual([]);
  });
});

describe("a navigation before the debounce fired", () => {
  it("sends the edit now and goes once it is stored", async () => {
    const h = harness();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));

    // Sent at once, not when the debounce would have ended.
    expect(h.flush).toHaveBeenCalledWith("leave-editor");
    await settle();
    expect(blocked).toBeUndefined();

    h.setPending(false);
    h.flushes[0]!.resolve({ saved: true });
    await settle();

    expect(blocked).toBe(false);
    expect(h.discard).not.toHaveBeenCalled();
    // Quick enough that nothing was ever asked.
    expect(h.prompts.filter(Boolean)).toEqual([]);
  });

  it("stays and says why when the save fails, keeping the edit", async () => {
    const h = harness();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));

    h.flushes[0]!.resolve({ saved: false, reason: "Save failed: offline" });
    await settle();

    // Not navigated, and not discarded: the author decides.
    expect(blocked).toBeUndefined();
    expect(h.discard).not.toHaveBeenCalled();
    expect(h.lastPrompt()).toEqual({
      phase: "not-saved",
      kind: "leave-editor",
      reason: "Save failed: offline",
    });

    h.guard.stay();
    await settle();
    expect(blocked).toBe(true);
    expect(h.onBlocked).toHaveBeenCalledWith("leave-editor", "stayed");
    expect(h.lastPrompt()).toBeNull();
  });

  it("reports a flush that throws as not saved rather than going", async () => {
    const h = harness();
    let blocked: boolean | undefined;
    void h.guard.request("switch-page").then((value) => (blocked = value));

    h.flushes[0]!.reject(new Error("Content is out of date."));
    await settle();

    expect(blocked).toBeUndefined();
    expect(h.lastPrompt()).toMatchObject({
      phase: "not-saved",
      reason: "Content is out of date.",
    });
  });

  it("treats an unknown outcome as not saved, and leaves only when told", async () => {
    // The flush sends nothing while an earlier save is unanswered; it says
    // so, and the guard does not resend or navigate on its own.
    const h = harness();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));

    h.flushes[0]!.resolve({
      saved: false,
      reason: "It could not be confirmed whether an earlier save was stored.",
    });
    await settle();
    expect(h.flush).toHaveBeenCalledTimes(1);
    expect(blocked).toBeUndefined();

    h.guard.leave();
    await settle();

    expect(h.discard).toHaveBeenCalledWith("leave-editor");
    expect(blocked).toBe(false);
    expect(h.flush).toHaveBeenCalledTimes(1);
  });

  it("does not take an answer as stored while a newer edit is held", async () => {
    const h = harness();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));

    // The answer arrives, but something is still pending.
    h.flushes[0]!.resolve({ saved: true });
    await settle();

    expect(blocked).toBeUndefined();
    expect(h.lastPrompt()).toMatchObject({ phase: "not-saved" });
  });
});

describe("a slow save", () => {
  it("offers a way out while it runs, and goes if it then lands", async () => {
    const h = harness();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));

    await vi.advanceTimersByTimeAsync(399);
    expect(h.prompts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.lastPrompt()).toEqual({ phase: "saving", kind: "leave-editor" });

    h.setPending(false);
    h.flushes[0]!.resolve({ saved: true });
    await settle();
    expect(blocked).toBe(false);
    expect(h.lastPrompt()).toBeNull();
  });

  it("lets the author leave without waiting for an answer that never comes", async () => {
    const h = harness();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));
    await vi.advanceTimersByTimeAsync(400);

    h.guard.leave();
    await settle();

    expect(blocked).toBe(false);
    expect(h.discard).toHaveBeenCalledWith("leave-editor");

    // An answer arriving afterwards changes nothing.
    h.flushes[0]!.resolve({ saved: false, reason: "late" });
    await settle();
    expect(h.lastPrompt()).toBeNull();
  });
});

describe("editing again while a navigation waits", () => {
  it("cancels the navigation, during the save", async () => {
    const h = harness();
    let blocked: boolean | undefined;
    void h.guard.request("switch-page").then((value) => (blocked = value));

    h.guard.noteInput();
    await settle();

    expect(blocked).toBe(true);
    expect(h.onBlocked).toHaveBeenCalledWith("switch-page", "kept-editing");
    expect(h.discard).not.toHaveBeenCalled();

    // The earlier save landing does not revive it.
    h.setPending(false);
    h.flushes[0]!.resolve({ saved: true });
    await settle();
    expect(blocked).toBe(true);
    expect(h.lastPrompt()).toBeNull();
    expect(h.guard.waiting).toBe(false);
  });

  it("cancels the navigation, while the author is being asked", async () => {
    const h = harness();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));
    h.flushes[0]!.resolve({ saved: false, reason: "Save failed" });
    await settle();

    h.guard.noteInput();
    await settle();

    expect(blocked).toBe(true);
    expect(h.lastPrompt()).toBeNull();
  });

  it("does nothing when no navigation is waiting", () => {
    const h = harness();
    h.guard.noteInput();
    expect(h.onBlocked).not.toHaveBeenCalled();
  });
});

describe("a second navigation while one waits", () => {
  it("drops the first and handles the second", async () => {
    const h = harness();
    let first: boolean | undefined;
    let second: boolean | undefined;
    void h.guard.request("switch-page").then((value) => (first = value));
    void h.guard.request("leave-editor").then((value) => (second = value));
    await settle();

    expect(first).toBe(true);
    expect(h.onBlocked).toHaveBeenCalledWith("switch-page", "superseded");

    // The first flush answering is not the second's answer.
    h.flushes[0]!.resolve({ saved: false, reason: "old" });
    await settle();
    expect(h.prompts.filter(Boolean)).toEqual([]);

    h.setPending(false);
    h.flushes[1]!.resolve({ saved: true });
    await settle();
    expect(second).toBe(false);
  });
});

describe("classifyEditorNavigation", () => {
  const at = (search: Record<string, unknown>, pathname = "/store/s/themes/t/editor") => ({
    pathname,
    search,
  });

  it("calls another route leaving the editor", () => {
    expect(
      classifyEditorNavigation(at({}), at({}, "/dashboard/online-store")),
    ).toBe("leave-editor");
  });

  it("calls another page a page switch, with home as the absent routePath", () => {
    expect(
      classifyEditorNavigation(at({}), at({ routePath: "/about" })),
    ).toBe("switch-page");
    expect(
      classifyEditorNavigation(at({ routePath: "/about" }), at({})),
    ).toBe("switch-page");
    expect(
      classifyEditorNavigation(at({ routePath: "/" }), at({})),
    ).toBeNull();
  });

  it("calls another template a page switch, but not filling one in", () => {
    expect(
      classifyEditorNavigation(
        at({ templateId: "a" }),
        at({ templateId: "b" }),
      ),
    ).toBe("switch-page");
    expect(
      classifyEditorNavigation(at({}), at({ templateId: "a" })),
    ).toBeNull();
  });

  it("lets selection and viewport changes through", () => {
    expect(
      classifyEditorNavigation(
        at({ templateId: "a", section: "hero" }),
        at({ templateId: "a", section: "footer", viewport: "mobile" }),
      ),
    ).toBeNull();
  });
});

describe("text still open for typing on the page", () => {
  function withOpenEdit() {
    let open = true;
    let pending = false;
    const finishes: Array<{
      commit: boolean;
      answer: ReturnType<typeof deferred<boolean>>;
    }> = [];
    const prompts: Array<EditorLeavePrompt | null> = [];
    const flushes: Array<ReturnType<typeof deferred<EditorLeaveFlush>>> = [];
    const discard = vi.fn();
    const guard = createEditorLeaveGuard({
      hasPendingWrites: () => pending,
      hasOpenEdit: () => open,
      finishOpenEdit: (commit) => {
        const answer = deferred<boolean>();
        finishes.push({ commit, answer });
        return answer.promise;
      },
      flush: () => {
        const next = deferred<EditorLeaveFlush>();
        flushes.push(next);
        return next.promise;
      },
      onPrompt: (prompt) => prompts.push(prompt),
      discard,
      promptDelayMs: 400,
    });
    return {
      guard,
      finishes,
      flushes,
      prompts,
      discard,
      /** The preview ended the edit, having committed `typed` (or not). */
      closeEdit: (committed: boolean) => {
        open = false;
        pending = committed;
      },
      setPending: (value: boolean) => {
        pending = value;
      },
      lastPrompt: () => prompts.at(-1),
    };
  }

  it("asks first, and sends nothing until the author says", async () => {
    const h = withOpenEdit();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));
    await settle();

    expect(h.lastPrompt()).toEqual({ phase: "open-edit", kind: "leave-editor" });
    expect(h.finishes).toEqual([]);
    expect(h.flushes).toEqual([]);
    expect(blocked).toBeUndefined();
  });

  it("finishes the edit, saves what it committed, then goes", async () => {
    const h = withOpenEdit();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));

    h.guard.finishEdit();
    expect(h.finishes.map((finish) => finish.commit)).toEqual([true]);

    // The commit it produces is not reported as input by the caller (see
    // `isRequestedInlineFinishCommit`), so nothing calls noteInput here.
    h.closeEdit(true);
    h.finishes[0]!.answer.resolve(true);
    await settle();
    expect(blocked).toBeUndefined();
    expect(h.flushes).toHaveLength(1);

    h.setPending(false);
    h.flushes[0]!.resolve({ saved: true });
    await settle();
    expect(blocked).toBe(false);
  });

  it("is cancelled by input that arrives while the edit is being finished", async () => {
    const h = withOpenEdit();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));
    h.guard.finishEdit();

    h.guard.noteInput();
    await settle();
    expect(blocked).toBe(true);

    // Finishing answering afterwards neither revives it nor saves for it.
    h.closeEdit(true);
    h.finishes[0]!.answer.resolve(true);
    await settle();
    expect(blocked).toBe(true);
    expect(h.flushes).toEqual([]);
  });

  it("stays, with the text still open, when the author stays", async () => {
    const h = withOpenEdit();
    let blocked: boolean | undefined;
    void h.guard.request("switch-page").then((value) => (blocked = value));

    h.guard.stay();
    await settle();

    expect(blocked).toBe(true);
    expect(h.finishes).toEqual([]);
  });

  it("puts the text back, not sends it, when the author discards it", async () => {
    const h = withOpenEdit();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));

    h.guard.leave();
    await settle();

    expect(h.finishes.map((finish) => finish.commit)).toEqual([false]);
    expect(h.discard).toHaveBeenCalledWith("leave-editor");
    expect(h.flushes).toEqual([]);
    expect(blocked).toBe(false);
  });

  it("says so, and does not go, when the page does not finish the edit", async () => {
    const h = withOpenEdit();
    let blocked: boolean | undefined;
    void h.guard.request("leave-editor").then((value) => (blocked = value));

    h.guard.finishEdit();
    h.finishes[0]!.answer.resolve(false);
    await settle();

    expect(blocked).toBeUndefined();
    expect(h.lastPrompt()).toMatchObject({ phase: "not-saved" });
    expect(h.flushes).toEqual([]);
  });
});
