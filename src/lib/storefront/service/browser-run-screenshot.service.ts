import {
  CAPTURE_STATE_GLOBAL,
  captureSettleScript,
  type CapturePageState,
} from "./capture-settle-script";
import type {
  ThemeScreenshots,
  ThemeScreenshotter,
  ThemeScreenshotViewport,
} from "./theme-screenshot.types";

/** The part of a WebSocket a capture uses; a Worker's and a test's both fit. */
export interface BrowserSocket {
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "message" | "close" | "error",
    listener: (event: { data?: unknown }) => void,
  ): void;
}

export type BrowserConnect = (options: {
  /** Cloudflare's experimental pool, the only one with WebGL. */
  lab: boolean;
}) => Promise<BrowserSocket>;

export interface BrowserRunScreenshotOptions {
  connect: BrowserConnect;
  /** How often the page is asked whether it is ready. */
  pollMs?: number;
}

/** What one session may take: browser time is billed until it is closed. */
const STANDARD = { lab: false, settleMs: 15_000, sessionMs: 45_000 } as const;
/** WebGL is drawn by the CPU there, so a 3D page needs longer to settle. */
const WEBGL = { lab: true, settleMs: 25_000, sessionMs: 70_000 } as const;

/** Requests that stay open by design say nothing about a page being ready. */
const NEVER_AWAITED = new Set([
  "WebSocket",
  "EventSource",
  "Media",
  "Ping",
  "Preflight",
]);

type Session = typeof STANDARD | typeof WEBGL;

const ENDPOINT = "https://api.cloudflare.com/client/v4/accounts";
/** Idle time after which Cloudflare ends a session this never got to close. */
const KEEP_ALIVE_MS = 30_000;
const CONNECT_LIMIT_MS = 20_000;

/**
 * Captures a page through Cloudflare Browser Run, over the browser's own
 * protocol (CDP).
 *
 * The one-request screenshot endpoint cannot wait for an opening animation on
 * a site whose security policy refuses injected scripts, and has no WebGL at
 * all. Over CDP both work, and one session photographs every viewport.
 *
 * Ordinary sessions come first. Only a page that asked for WebGL and got none
 * is photographed again in a lab session, which Cloudflare calls experimental:
 * when that one fails, the ordinary pictures are kept.
 */
export class BrowserRunScreenshotter implements ThemeScreenshotter {
  private readonly connect: BrowserConnect;
  private readonly pollMs: number;

  constructor(options: BrowserRunScreenshotOptions) {
    this.connect = options.connect;
    this.pollMs = options.pollMs ?? 250;
  }

  async capture(request: {
    url: string;
    viewports: readonly ThemeScreenshotViewport[];
  }): Promise<ThemeScreenshots> {
    const ordinary = await this.run(request, STANDARD);
    if (!ordinary.needsWebGl) return ordinary.shots;
    try {
      return (await this.run(request, WEBGL)).shots;
    } catch (error) {
      console.warn(
        "The WebGL capture failed; keeping the pictures without it:",
        error instanceof Error ? error.message : String(error),
      );
      return ordinary.shots;
    }
  }

  private async run(
    request: { url: string; viewports: readonly ThemeScreenshotViewport[] },
    session: Session,
  ): Promise<{ shots: ThemeScreenshots; needsWebGl: boolean }> {
    const browser = new CdpConnection(
      await this.connect({ lab: session.lab }),
      session.sessionMs,
    );
    try {
      const pages = await Promise.all(
        request.viewports.map((viewport) =>
          this.photograph(browser, request.url, viewport, session.settleMs),
        ),
      );
      return {
        shots: Object.fromEntries(
          pages.map((page) => [page.name, page.bytes]),
        ) as ThemeScreenshots,
        needsWebGl: pages.some((page) => page.needsWebGl),
      };
    } finally {
      browser.end();
    }
  }

  private async photograph(
    browser: CdpConnection,
    url: string,
    viewport: ThemeScreenshotViewport,
    settleMs: number,
  ) {
    const { targetId } = await browser.send<{ targetId: string }>(
      "Target.createTarget",
      // Its own window: a tab behind another is not drawn, and its opening
      // animation would stand still.
      { url: "about:blank", newWindow: true },
    );
    const { sessionId } = await browser.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
    );
    const page = <T>(method: string, params: Record<string, unknown> = {}) =>
      browser.send<T>(method, params, sessionId);

    const downloads = new Map<string, string>();
    browser.onEvent(sessionId, (method, { requestId, type }) => {
      if (method === "Network.requestWillBeSent") {
        if (!NEVER_AWAITED.has(type ?? "")) downloads.set(requestId, type ?? "");
      } else if (/^Network\.loading(Finished|Failed)$/.test(method)) {
        downloads.delete(requestId);
      }
    });

    await page("Page.enable");
    await page("Network.enable");
    await page("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      // The card renders these small; at scale 1 the text in them is
      // unreadable on a high-density display.
      deviceScaleFactor: 2,
      mobile: viewport.name === "mobile",
    });
    // The pages share the session; without this the one behind is paused.
    await page("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page("Page.addScriptToEvaluateOnNewDocument", {
      source: captureSettleScript(settleMs),
    });
    const { errorText } = await page<{ errorText?: string }>("Page.navigate", {
      url,
    });
    if (errorText) throw new Error(`The page did not open: ${errorText}`);

    const state = await this.settled(page, downloads);
    // A failing page would otherwise be stored as what the release looks like.
    if (state.status >= 400) {
      throw new Error(`The page answered ${state.status}`);
    }

    // The first screenful only: a full-page capture is mostly footer.
    // A picture of a page behind another never arrives: the pages load
    // together and take turns here.
    const data = await browser.inTurn(async () => {
      await page("Page.bringToFront");
      const shot = await page<{ data: string }>("Page.captureScreenshot", {
        format: "webp",
        quality: 85,
      });
      return shot.data;
    });
    return {
      name: viewport.name,
      bytes: Uint8Array.from(atob(data), (char) => char.charCodeAt(0)),
      needsWebGl: state.needsWebGl,
    };
  }

  /** Polled, so a page that redirects itself is simply asked again. */
  private async settled(
    page: <T>(method: string, params?: Record<string, unknown>) => Promise<T>,
    downloads: ReadonlyMap<string, string>,
  ): Promise<CapturePageState> {
    for (;;) {
      const scripts = [...downloads.values()].filter(
        (type) => type === "Script",
      ).length;
      const answer = await page<{ result?: { value?: CapturePageState } }>(
        "Runtime.evaluate",
        {
          expression: `globalThis.${CAPTURE_STATE_GLOBAL}?.(${scripts}, ${downloads.size - scripts})`,
          returnByValue: true,
        },
      ).catch((error: unknown) => {
        if (error instanceof CdpCommandError) return null;
        throw error;
      });
      const state = answer?.result?.value;
      if (state?.ready) return state;
      await new Promise((resolve) => setTimeout(resolve, this.pollMs));
    }
  }
}

type PageEventListener = (
  method: string,
  params: { requestId: string; type?: string },
) => void;

/** The browser refused one command; the connection itself still works. */
class CdpCommandError extends Error {}

class CdpConnection {
  private nextId = 0;
  private failure: Error | null = null;
  private turn: Promise<unknown> = Promise.resolve();
  private readonly waiting = new Map<
    number,
    { resolve: (value: never) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Map<string, PageEventListener>();
  private readonly deadline: ReturnType<typeof setTimeout>;

  constructor(
    private readonly socket: BrowserSocket,
    limitMs: number,
  ) {
    socket.addEventListener("message", ({ data }) => this.receive(data));
    socket.addEventListener("close", () =>
      this.fail(new Error("Browser Run closed the session")),
    );
    socket.addEventListener("error", () =>
      this.fail(new Error("The Browser Run connection failed")),
    );
    this.deadline = setTimeout(
      () => this.fail(new Error(`The capture took longer than ${limitMs} ms`)),
      limitMs,
    );
  }

  send<T>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  /** What one page reports by itself, such as its requests. */
  onEvent(sessionId: string, listener: PageEventListener): void {
    this.listeners.set(sessionId, listener);
  }

  /** Runs one task at a time, in the order asked. */
  inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = this.turn.then(task);
    this.turn = result.catch(() => {});
    return result;
  }

  /** Closing the browser, not only the socket, is what stops the billing. */
  end(): void {
    clearTimeout(this.deadline);
    this.fail(new Error("The capture ended"));
    try {
      this.socket.send(
        JSON.stringify({ id: ++this.nextId, method: "Browser.close" }),
      );
      this.socket.close();
    } catch {
      // Already closed; the keep-alive ends the session.
    }
  }

  private receive(data: unknown): void {
    if (typeof data !== "string") return;
    const message = JSON.parse(data) as {
      id?: number;
      result?: unknown;
      error?: { message?: string };
      method?: string;
      params?: { requestId: string; type?: string };
      sessionId?: string;
    };
    if (message.method && message.params && message.sessionId) {
      this.listeners.get(message.sessionId)?.(message.method, message.params);
      return;
    }
    const waiter = message.id ? this.waiting.get(message.id) : undefined;
    if (!waiter) return;
    this.waiting.delete(message.id!);
    if (message.error) {
      waiter.reject(
        new CdpCommandError(message.error.message ?? "Browser command failed"),
      );
    } else {
      waiter.resolve(message.result as never);
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const { reject } of this.waiting.values()) reject(this.failure);
    this.waiting.clear();
  }
}

/** Opens a Browser Run session from a Worker. */
export function browserRunConnect(options: {
  accountId: string;
  apiToken: string;
  /** Injected so tests never reach the network. */
  fetchImpl?: typeof fetch;
}): BrowserConnect {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async ({ lab }) => {
    // Bounds only the opening. A Worker's signal goes on to cut the opened
    // socket, so an `AbortSignal.timeout` here would end a long capture.
    const opening = new AbortController();
    const timer = setTimeout(() => opening.abort(), CONNECT_LIMIT_MS);
    const response = await fetchImpl(
      `${ENDPOINT}/${options.accountId}/browser-rendering/devtools/browser?keep_alive=${KEEP_ALIVE_MS}${lab ? "&lab=true" : ""}`,
      {
        headers: {
          Authorization: `Bearer ${options.apiToken}`,
          Upgrade: "websocket",
        },
        signal: opening.signal,
      },
    ).finally(() => clearTimeout(timer));
    const socket = (
      response as { webSocket?: (BrowserSocket & { accept(): void }) | null }
    ).webSocket;
    if (!socket) {
      // The body carries Cloudflare's reason (bad token, 429). Losing it would
      // leave every failure looking the same in the logs.
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Browser Run refused a session (${response.status}): ${detail.slice(0, 300)}`,
      );
    }
    socket.accept();
    return socket;
  };
}

/**
 * Builds a screenshotter, or reports why there is none.
 *
 * Returns `null` rather than throwing when credentials are absent: capture is
 * optional, and a deployment without a token should publish normally with no
 * picture, not fail to publish.
 */
export function createBrowserRunScreenshotter(env: {
  CLOUDFLARE_ACCOUNT_ID?: unknown;
  BROWSER_RENDERING_API_TOKEN?: unknown;
}): ThemeScreenshotter | null {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = env.BROWSER_RENDERING_API_TOKEN;
  if (typeof accountId !== "string" || accountId.length === 0) return null;
  if (typeof apiToken !== "string" || apiToken.length === 0) return null;
  return new BrowserRunScreenshotter({
    connect: browserRunConnect({ accountId, apiToken }),
  });
}
