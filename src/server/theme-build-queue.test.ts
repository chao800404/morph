import { describe, expect, it, vi } from "vitest";

const executeQueuedBuild = vi.fn();
const getThemeBuild = vi.fn();
const markBuildResult = vi.fn();
const failAbandonedBuilds = vi.fn();

vi.mock("@/lib/storefront/service/theme-build-service.factory", () => ({
  createServerThemeBuildService: () => ({
    executeQueuedBuild,
    getThemeBuild,
    failAbandonedBuilds,
  }),
}));

vi.mock("@/lib/storefront/dal/storefront-theme-dependency.dal", () => ({
  storefrontThemeDependencyDal: { markBuildResult },
}));

const runReleasePreviewCapture = vi.fn();
vi.mock("./release-preview-capture", () => ({ runReleasePreviewCapture }));

const runThemePackagesAhead = vi.fn();
vi.mock("@/lib/storefront/service/theme-packages-ahead", () => ({
  runThemePackagesAhead,
}));

const {
  dispatchThemeBuild,
  processThemeBuildQueue,
  sweepAbandonedThemeBuilds,
} = await import("./theme-build-queue");

const BUILD_ID = "3f1a2b4c-5d6e-4f70-8192-a3b4c5d6e7f8";

const message = (overrides: Record<string, unknown> = {}) => ({
  body: {
    version: 1,
    type: "theme-build",
    storefrontId: "11111111-2222-4333-8444-555555555555",
    themeId: "66666666-7777-4888-8999-aaaaaaaaaaaa",
    buildId: BUILD_ID,
    ...overrides,
  },
  ack: vi.fn(),
});

describe("processThemeBuildQueue", () => {
  it("builds a message whose build is still pending", async () => {
    getThemeBuild.mockResolvedValueOnce({ id: BUILD_ID, status: "queued" });
    executeQueuedBuild.mockResolvedValueOnce({
      id: BUILD_ID,
      status: "succeeded",
    });

    await processThemeBuildQueue({ messages: [message()] });

    expect(executeQueuedBuild).toHaveBeenCalledTimes(1);
  });

  it("skips a build cancelled before the consumer picked it up", async () => {
    // Queues cannot revoke a delivered message, so the consumer is what stops
    // the work. Building anyway would spend a Sandbox on a result that the
    // cancellation would then refuse to record.
    const queued = message();
    getThemeBuild.mockResolvedValueOnce({ id: BUILD_ID, status: "cancelled" });

    await processThemeBuildQueue({ messages: [queued] });

    expect(executeQueuedBuild).not.toHaveBeenCalled();
    expect(queued.ack).toHaveBeenCalledTimes(1);
  });

  it("skips a build that already finished", async () => {
    const queued = message();
    getThemeBuild.mockResolvedValueOnce({ id: BUILD_ID, status: "succeeded" });

    await processThemeBuildQueue({ messages: [queued] });

    expect(executeQueuedBuild).not.toHaveBeenCalled();
    expect(queued.ack).toHaveBeenCalledTimes(1);
  });

  it("installs packages ahead once, whatever comes of it", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    runThemePackagesAhead.mockRejectedValueOnce(new Error("no container"));
    const packages = message({
      type: "theme-packages",
      packages: "a".repeat(64),
    });
    executeQueuedBuild.mockClear();

    await processThemeBuildQueue({ messages: [packages] });

    expect(runThemePackagesAhead).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ packages: "a".repeat(64) }),
    );
    expect(packages.ack).toHaveBeenCalledTimes(1);
    expect(executeQueuedBuild).not.toHaveBeenCalled();
  });

  it("acknowledges a malformed message instead of poisoning the queue", async () => {
    const malformed = { body: { nope: true }, ack: vi.fn() };

    await processThemeBuildQueue({ messages: [malformed] });

    expect(malformed.ack).toHaveBeenCalledTimes(1);
    expect(getThemeBuild).not.toHaveBeenCalled();
  });
});

describe("release preview messages", () => {
  const previewMessage = () => ({
    body: {
      version: 1,
      type: "release-preview",
      storefrontId: "11111111-2222-4333-8444-555555555555",
      releaseId: "99999999-8888-4777-8666-555555555555",
    },
    ack: vi.fn(),
  });

  it("captures the release and never builds", async () => {
    executeQueuedBuild.mockClear();
    runReleasePreviewCapture.mockClear();
    const msg = previewMessage();

    await processThemeBuildQueue({ messages: [msg] });

    expect(runReleasePreviewCapture).toHaveBeenCalledWith({
      version: 1,
      type: "release-preview",
      storefrontId: "11111111-2222-4333-8444-555555555555",
      releaseId: "99999999-8888-4777-8666-555555555555",
    });
    expect(executeQueuedBuild).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalled();
  });

  it("acknowledges a capture that failed rather than retrying it", async () => {
    // Browser Run's daily cap is the common failure, and retrying would spend
    // the remaining budget re-failing. The card falls back on its own.
    runReleasePreviewCapture.mockClear();
    runReleasePreviewCapture.mockRejectedValueOnce(new Error("429"));
    const msg = previewMessage();

    await expect(
      processThemeBuildQueue({ messages: [msg] }),
    ).resolves.toBeUndefined();
    expect(msg.ack).toHaveBeenCalled();
  });

  it("drops a malformed preview message instead of poisoning the queue", async () => {
    runReleasePreviewCapture.mockClear();
    const msg = {
      body: { version: 1, type: "release-preview", storefrontId: "not-a-uuid" },
      ack: vi.fn(),
    };

    await processThemeBuildQueue({ messages: [msg] });

    expect(runReleasePreviewCapture).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalled();
  });
});

describe("the cron's sweep of abandoned builds", () => {
  it("tells the dependency request of each build it failed, and goes on past one it cannot tell", async () => {
    // The consumer tells the request of every failed build; a build failed
    // by the sweep had no consumer left to do it.
    markBuildResult.mockReset();
    failAbandonedBuilds.mockResolvedValueOnce([
      { id: "b1", status: "failed", errorMessage: "THEME_BUILD_ABANDONED: one" },
      { id: "b2", status: "failed", errorMessage: "THEME_BUILD_ABANDONED: two" },
    ]);
    markBuildResult.mockRejectedValueOnce(new Error("D1 answered an error"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(sweepAbandonedThemeBuilds()).resolves.toBe(2);
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
    expect(markBuildResult).toHaveBeenCalledWith(
      "b1",
      "failed",
      "THEME_BUILD_ABANDONED: one",
    );
    expect(markBuildResult).toHaveBeenCalledWith(
      "b2",
      "failed",
      "THEME_BUILD_ABANDONED: two",
    );
  });

  it("tells nothing when no build was abandoned", async () => {
    markBuildResult.mockReset();
    failAbandonedBuilds.mockResolvedValueOnce([]);
    await expect(sweepAbandonedThemeBuilds()).resolves.toBe(0);
    expect(markBuildResult).not.toHaveBeenCalled();
  });
});

describe("dispatchThemeBuild", () => {
  const build = {
    id: BUILD_ID,
    storefrontId: "11111111-2222-4333-8444-555555555555",
    themeId: "66666666-7777-4888-8999-aaaaaaaaaaaa",
    sourceRevisionId: "rev-1",
    status: "queued",
  } as any;

  const dispatch = async (options: { here: unknown; send?: () => Promise<void> }) => {
    markBuildResult.mockClear();
    const send = vi.fn(options.send ?? (async () => undefined));
    const waitUntil = vi.fn();
    const executeBuildFromPublicFiles = vi.fn(async () => {
      if (options.here instanceof Error) throw options.here;
      return options.here as any;
    });
    const answer = dispatchThemeBuild({
      build,
      queue: { send } as any,
      service: { executeBuildFromPublicFiles },
      waitUntil,
    });
    const result = await answer.catch((error: unknown) => error);
    return { result, send, waitUntil, executeBuildFromPublicFiles };
  };

  it("answers a build done here as done, and queues it all the same", async () => {
    const done = { ...build, status: "succeeded" };
    const { result, send, waitUntil } = await dispatch({ here: done });
    expect(result).toBe(done);
    expect(send).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(markBuildResult).toHaveBeenCalledWith(BUILD_ID, "ready");
  });

  it("answers a build that needs a container as queued", async () => {
    const { result, send } = await dispatch({ here: null });
    expect(result).toBe(build);
    expect(send).toHaveBeenCalledTimes(1);
    expect(markBuildResult).not.toHaveBeenCalled();
  });

  it("leaves the build to the queue when trying it here fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { result } = await dispatch({ here: new Error("D1") });
    warn.mockRestore();
    expect(result).toBe(build);
  });

  it("fails only when nobody has the build", async () => {
    const lost = new Error("queue unavailable");
    const send = async () => {
      throw lost;
    };
    expect((await dispatch({ here: null, send })).result).toBe(lost);
    const done = { ...build, status: "succeeded" };
    expect((await dispatch({ here: done, send })).result).toBe(done);
  });
});
