import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BrowserRunScreenshotter,
  browserRunConnect,
  createBrowserRunScreenshotter,
  type BrowserSocket,
} from "./browser-run-screenshot.service";
import type { CapturePageState } from "./capture-settle-script";

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
] as const;
const REQUEST = { url: "https://shop.example.com/", viewports: VIEWPORTS };

type Sent = {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
};

/** A browser that answers the commands a capture sends. */
function fakeBrowser(options: {
  picture: string;
  states?: (CapturePageState | "navigating")[];
  refuse?: string;
  silentOn?: string;
  /** Sent by the page once it is opened. */
  events?: { method: string; params: object }[];
}) {
  const sent: Sent[] = [];
  const states = [...(options.states ?? [])];
  let receive: (event: { data?: unknown }) => void = () => {};
  let targets = 0;
  const socket: BrowserSocket = {
    send: (raw) => {
      const command = JSON.parse(raw) as Sent;
      sent.push(command);
      if (command.method === options.silentOn) return;
      const reply = (body: object) =>
        queueMicrotask(() =>
          receive({ data: JSON.stringify({ id: command.id, ...body }) }),
        );
      if (command.method === options.refuse) {
        return reply({ error: { message: `${command.method} refused` } });
      }
      switch (command.method) {
        case "Target.createTarget":
          return reply({ result: { targetId: `t${++targets}` } });
        case "Target.attachToTarget":
          return reply({ result: { sessionId: `s-${command.params.targetId}` } });
        case "Runtime.evaluate": {
          const state = states.length > 1 ? states.shift() : states[0];
          if (state === "navigating") {
            return reply({ error: { message: "Cannot find context" } });
          }
          return reply({
            result: {
              result: {
                value: state ?? { ready: true, needsWebGl: false, status: 200 },
              },
            },
          });
        }
        case "Page.navigate":
          for (const event of options.events ?? []) {
            queueMicrotask(() =>
              receive({
                data: JSON.stringify({
                  ...event,
                  sessionId: command.sessionId,
                }),
              }),
            );
          }
          return reply({ result: {} });
        case "Page.captureScreenshot":
          return reply({ result: { data: btoa(options.picture) } });
        default:
          return reply({ result: {} });
      }
    },
    close: vi.fn(),
    addEventListener: (type, listener) => {
      if (type === "message") receive = listener;
    },
  };
  const methods = () => sent.map((command) => command.method);
  return { socket, sent, methods };
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createBrowserRunScreenshotter", () => {
  it("returns null until the deployment has credentials", () => {
    // Capture is optional infrastructure: without a token, publishing must
    // still work and simply produce no picture.
    expect(createBrowserRunScreenshotter({})).toBeNull();
    expect(
      createBrowserRunScreenshotter({ CLOUDFLARE_ACCOUNT_ID: "acct" }),
    ).toBeNull();
    expect(
      createBrowserRunScreenshotter({ BROWSER_RENDERING_API_TOKEN: "tok" }),
    ).toBeNull();
    expect(
      createBrowserRunScreenshotter({
        CLOUDFLARE_ACCOUNT_ID: "",
        BROWSER_RENDERING_API_TOKEN: "tok",
      }),
    ).toBeNull();
    expect(
      createBrowserRunScreenshotter({
        CLOUDFLARE_ACCOUNT_ID: "acct",
        BROWSER_RENDERING_API_TOKEN: "tok",
      }),
    ).toBeInstanceOf(BrowserRunScreenshotter);
  });
});

describe("BrowserRunScreenshotter", () => {
  it("photographs every viewport in one ordinary session and closes it", async () => {
    const browser = fakeBrowser({ picture: "plain" });
    const connect = vi.fn(async () => browser.socket);

    const shots = await new BrowserRunScreenshotter({ connect }).capture(
      REQUEST,
    );

    expect(connect.mock.calls).toEqual([[{ lab: false }]]);
    expect(text(shots.desktop)).toBe("plain");
    expect(text(shots.mobile)).toBe("plain");
    expect(
      browser.sent
        .filter(({ method }) => method.endsWith("setDeviceMetricsOverride"))
        .map(({ params }) => params),
    ).toEqual([
      { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
      { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
    ]);
    // An open browser is billed until it is closed.
    expect(browser.methods().at(-1)).toBe("Browser.close");
    expect(browser.socket.close).toHaveBeenCalled();
  });

  it("brings each page to the front for its own picture", async () => {
    // Browser Run never answers a picture of a page that is behind another.
    const browser = fakeBrowser({ picture: "plain" });

    await new BrowserRunScreenshotter({
      connect: async () => browser.socket,
    }).capture(REQUEST);

    const shutter = browser.sent
      .filter(({ method }) => /bringToFront|captureScreenshot/.test(method))
      .map(({ method, sessionId }) => `${method} ${sessionId}`);
    expect(shutter).toEqual([
      "Page.bringToFront s-t1",
      "Page.captureScreenshot s-t1",
      "Page.bringToFront s-t2",
      "Page.captureScreenshot s-t2",
    ]);
  });

  it("waits until the page says it is ready, across a redirect", async () => {
    const browser = fakeBrowser({
      picture: "settled",
      states: [
        { ready: false, needsWebGl: false, status: 200 },
        "navigating",
        { ready: false, needsWebGl: false, status: 200 },
        { ready: true, needsWebGl: false, status: 200 },
      ],
    });

    await new BrowserRunScreenshotter({
      connect: async () => browser.socket,
      pollMs: 1,
    }).capture({ ...REQUEST, viewports: [VIEWPORTS[0]] });

    const methods = browser.methods();
    expect(methods.filter((m) => m === "Runtime.evaluate")).toHaveLength(4);
    expect(methods.indexOf("Page.captureScreenshot")).toBeGreaterThan(
      methods.lastIndexOf("Runtime.evaluate"),
    );
    // The settle script has to be in place before the page's own scripts.
    expect(
      methods.indexOf("Page.addScriptToEvaluateOnNewDocument"),
    ).toBeLessThan(methods.indexOf("Page.navigate"));
  });

  it("tells the page which of its downloads are still open", async () => {
    const asked = (requestId: string, type: string) => ({
      method: "Network.requestWillBeSent",
      params: { requestId, type },
    });
    const browser = fakeBrowser({
      picture: "",
      events: [
        asked("script", "Script"),
        asked("model", "Fetch"),
        asked("texture", "Image"),
        asked("chat", "WebSocket"),
        asked("done", "Fetch"),
        { method: "Network.loadingFinished", params: { requestId: "done" } },
        asked("lost", "Script"),
        { method: "Network.loadingFailed", params: { requestId: "lost" } },
      ],
    });

    await new BrowserRunScreenshotter({
      connect: async () => browser.socket,
    }).capture({ ...REQUEST, viewports: [VIEWPORTS[0]] });

    expect(
      browser.sent.find(({ method }) => method === "Runtime.evaluate")?.params
        .expression,
    ).toBe("globalThis.__morphCaptureState?.(1, 2)");
    expect(browser.methods().indexOf("Network.enable")).toBeLessThan(
      browser.methods().indexOf("Page.navigate"),
    );
  });

  it("photographs a 3D page again where there is WebGL", async () => {
    const needsWebGl = { ready: true, needsWebGl: true, status: 200 };
    const plain = fakeBrowser({ picture: "no 3D", states: [needsWebGl] });
    const lab = fakeBrowser({ picture: "3D" });
    const connect = vi.fn(async ({ lab: wanted }: { lab: boolean }) =>
      wanted ? lab.socket : plain.socket,
    );

    const shots = await new BrowserRunScreenshotter({ connect }).capture(
      REQUEST,
    );

    expect(connect.mock.calls).toEqual([[{ lab: false }], [{ lab: true }]]);
    expect(text(shots.desktop)).toBe("3D");
    expect(plain.methods().at(-1)).toBe("Browser.close");
    expect(lab.methods().at(-1)).toBe("Browser.close");
  });

  it("keeps the ordinary pictures when the experimental session fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const plain = fakeBrowser({
      picture: "no 3D",
      states: [{ ready: true, needsWebGl: true, status: 200 }],
    });

    const shots = await new BrowserRunScreenshotter({
      connect: async ({ lab }) => {
        if (lab) throw new Error("lab sessions are unavailable");
        return plain.socket;
      },
    }).capture(REQUEST);

    expect(text(shots.desktop)).toBe("no 3D");
  });

  it("refuses to pass an error page off as the storefront", async () => {
    const browser = fakeBrowser({
      picture: "500",
      states: [{ ready: true, needsWebGl: false, status: 500 }],
    });

    await expect(
      new BrowserRunScreenshotter({
        connect: async () => browser.socket,
      }).capture(REQUEST),
    ).rejects.toThrow("The page answered 500");
    expect(browser.methods()).not.toContain("Page.captureScreenshot");
    expect(browser.methods().at(-1)).toBe("Browser.close");
  });

  it("closes the browser when a command is refused", async () => {
    const browser = fakeBrowser({ picture: "", refuse: "Page.navigate" });

    await expect(
      new BrowserRunScreenshotter({
        connect: async () => browser.socket,
      }).capture(REQUEST),
    ).rejects.toThrow("Page.navigate refused");
    expect(browser.methods().at(-1)).toBe("Browser.close");
  });

  it("gives up on a browser that stops answering", async () => {
    vi.useFakeTimers();
    const browser = fakeBrowser({ picture: "", silentOn: "Page.navigate" });
    const capture = new BrowserRunScreenshotter({
      connect: async () => browser.socket,
    }).capture(REQUEST);
    const outcome = expect(capture).rejects.toThrow("took longer than");

    await vi.advanceTimersByTimeAsync(45_000);

    await outcome;
    expect(browser.methods().at(-1)).toBe("Browser.close");
  });
});

describe("browserRunConnect", () => {
  it("opens a session, in the lab pool only when asked", async () => {
    const accept = vi.fn();
    const fetchImpl = vi.fn(async () => ({ webSocket: { accept } }));
    const connect = browserRunConnect({
      accountId: "acct",
      apiToken: "tok",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await connect({ lab: false });
    await connect({ lab: true });

    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toContain(
      "/accounts/acct/browser-rendering/devtools/browser?keep_alive=",
    );
    expect(calls[0][0]).not.toContain("lab=");
    expect(calls[1][0]).toContain("&lab=true");
    expect(calls[0][1].headers).toMatchObject({
      Authorization: "Bearer tok",
      Upgrade: "websocket",
    });
    expect(accept).toHaveBeenCalledTimes(2);
  });

  it("bounds the opening without cutting the opened session", async () => {
    // The first 3D capture on staging was cut after exactly this limit.
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const connect = (answer: Promise<unknown>) =>
      browserRunConnect({
        accountId: "acct",
        apiToken: "tok",
        fetchImpl: ((_url: string, init: RequestInit) => {
          signals.push(init.signal!);
          return answer;
        }) as unknown as typeof fetch,
      })({ lab: true });

    await connect(Promise.resolve({ webSocket: { accept: vi.fn() } }));
    void connect(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(signals.map((signal) => signal.aborted)).toEqual([false, true]);
  });

  it("carries Cloudflare's reason into the error", async () => {
    // A bad token and a daily cap both fail here, and without the body they
    // would be indistinguishable in the logs.
    const connect = browserRunConnect({
      accountId: "acct",
      apiToken: "tok",
      fetchImpl: (async () =>
        new Response("Browser time limit exceeded for today", {
          status: 429,
        })) as unknown as typeof fetch,
    });

    await expect(connect({ lab: false })).rejects.toThrow(
      /429.*Browser time limit exceeded/,
    );
  });
});
