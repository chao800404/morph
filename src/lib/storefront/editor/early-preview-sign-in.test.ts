// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EARLY_PREVIEW_SIGN_IN_MAX_AGE_MS,
  startEarlyPreviewSignIn,
} from "./early-preview-sign-in";
import { previewSessionHash } from "./preview-channel-bootstrap";

const ORIGIN = `https://pv-${"0".repeat(32)}.preview.example.test`;
const EDITOR = "https://app.example.test";
const SESSION = "11111111-1111-4111-8111-111111111111";
const CODE = "c".repeat(64);
const HASH = "a".repeat(64);

afterEach(() => {
  document.body.replaceChildren();
});

function signIn(
  issue: Parameters<typeof startEarlyPreviewSignIn>[0]["issue"] = async () =>
    CODE,
) {
  let now = 1_000;
  const started = startEarlyPreviewSignIn({
    previewOrigin: ORIGIN,
    editorOrigin: EDITOR,
    previewSession: SESSION,
    sandbox: "allow-same-origin allow-scripts",
    issue,
    now: () => now,
  });
  const frame = document.querySelector("iframe")!;
  const flowId = new URL(frame.src).searchParams.get("flow")!;
  const post = vi
    .spyOn(frame.contentWindow!, "postMessage")
    .mockImplementation(() => undefined);
  const say = (
    data: Record<string, unknown>,
    from: { origin?: string; source?: Window | null } = {},
  ) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { flowId, ...data },
        origin: from.origin ?? ORIGIN,
        source: "source" in from ? from.source : frame.contentWindow,
      }),
    );
  return {
    started,
    frame,
    flowId,
    post,
    say,
    begin: () => say({ type: "morph:preview-auth-begin", binderHash: HASH }),
    ready: () => say({ type: "morph:preview-auth-ready" }),
    at: (value: number) => (now = value),
    take: (overrides: { origin?: string; previewSession?: string } = {}) =>
      started.take({
        origin: ORIGIN,
        previewSession: SESSION,
        ...overrides,
      }),
  };
}

const frames = () => document.querySelectorAll("iframe").length;

describe("signing the preview's frame in while the preview starts", () => {
  it("frames the begin page out of sight, held, in the preview's own sandbox", () => {
    const { frame } = signIn();
    const url = new URL(frame.src);
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe("/__morph/preview-auth/begin");
    expect(url.searchParams.get("hold")).toBe("1");
    expect(url.searchParams.get("editorOrigin")).toBe(EDITOR);
    expect(url.searchParams.has("mode")).toBe(false);
    expect(frame.hidden).toBe(true);
    expect(frame.getAttribute("sandbox")).toBe(
      "allow-same-origin allow-scripts",
    );
  });

  it("answers its frame with a code bound to this session, and hands the flow over once", async () => {
    const issue = vi.fn(async () => CODE);
    const s = signIn(issue);
    s.begin();
    await vi.waitFor(() =>
      expect(s.post).toHaveBeenCalledExactlyOnceWith(
        { type: "morph:preview-auth-code", flowId: s.flowId, code: CODE },
        ORIGIN,
      ),
    );
    expect(issue).toHaveBeenCalledExactlyOnceWith({
      flowId: s.flowId,
      binderHash: HASH,
      previewSessionHash: await previewSessionHash(SESSION),
    });
    // Not signed in until the preview's host says so.
    expect(s.take()).toBeNull();
    s.ready();
    expect(frames()).toBe(0);
    expect(s.take()).toMatchObject({ flowId: s.flowId, ended: true });
    expect(s.take()).toBeNull();
  });

  it("believes only its own frame, on the preview's origin, after its code was issued", async () => {
    const issue = vi.fn(async () => CODE);
    const s = signIn(issue);
    s.ready();
    s.say(
      { type: "morph:preview-auth-begin", binderHash: HASH },
      { origin: "https://evil.test" },
    );
    s.say(
      { type: "morph:preview-auth-begin", binderHash: HASH },
      { source: window },
    );
    expect(issue).not.toHaveBeenCalled();
    s.begin();
    await vi.waitFor(() => expect(s.post).toHaveBeenCalled());
    s.say({ type: "morph:preview-auth-ready" }, { source: window });
    s.say({ type: "morph:preview-auth-ready", flowId: "f".repeat(32) });
    expect(s.take()).toBeNull();
  });

  it("is not used for another preview address or session, nor once it is old", async () => {
    const done = async () => {
      const s = signIn();
      s.begin();
      await vi.waitFor(() => expect(s.post).toHaveBeenCalled());
      s.ready();
      return s;
    };
    expect((await done()).take({ origin: "https://pv-b.test" })).toBeNull();
    expect((await done()).take({ previewSession: "other" })).toBeNull();
    const old = await done();
    old.at(1_000 + EARLY_PREVIEW_SIGN_IN_MAX_AGE_MS);
    expect(old.take()).toBeNull();
  });

  it.each([
    ["no code is issued", async () => null],
    [
      "issuing fails",
      async () => {
        throw new Error("offline");
      },
    ],
  ])("gives up quietly when %s", async (_name, issue) => {
    const s = signIn(issue);
    s.begin();
    await vi.waitFor(() => expect(frames()).toBe(0));
    s.ready();
    expect(s.post).not.toHaveBeenCalled();
    expect(s.take()).toBeNull();
  });

  it("stopped, it leaves nothing behind and answers no one", async () => {
    const issue = vi.fn(async () => CODE);
    const s = signIn(issue);
    s.started.stop();
    expect(frames()).toBe(0);
    s.begin();
    expect(issue).not.toHaveBeenCalled();
  });

  it("stopped after it signed in, it can still be used", async () => {
    const s = signIn();
    s.begin();
    await vi.waitFor(() => expect(s.post).toHaveBeenCalled());
    s.ready();
    s.started.stop();
    expect(s.take()).not.toBeNull();
  });
});
