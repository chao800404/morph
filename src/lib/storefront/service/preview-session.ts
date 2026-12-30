import type {
  PreviewServerProcess,
  PreviewServerSession,
} from "@/lib/storefront/compiler/cloudflare-sandbox-vite-preview-server";
import type { PreviewContainer } from "@/server/preview-container";
import {
  PREVIEW_CONTAINER_PORT_HEADER,
  PREVIEW_CONTAINER_TOKEN_HEADER,
  previewContainerRoute,
  previewContainerUrl,
} from "./preview-container-address";
import {
  previewProxyEnv,
  previewSandboxBinding,
} from "./preview-sandbox-binding";
import { observedPreviewNamespace } from "./preview-sandbox-cause-observation";

/**
 * The one place that decides which Durable Object class a Live Preview runs
 * under, and the one way to reach it.
 *
 * `PreviewContainer` where it is bound; `PreviewSandbox`, the Sandbox SDK's,
 * where it is not or where `MORPH_PREVIEW_CONTAINER=sandbox` asks for it.
 * That variable is the way back: both classes stay deployed, and nothing a
 * preview's container holds is its only copy, so a preview started under one
 * is simply started again under the other.
 */

type Bindings = Record<string, unknown> | undefined;

/** Everything a Live Preview's Durable Object is asked, whichever class. */
export type PreviewSession = PreviewServerSession &
  Required<
    Pick<PreviewServerSession, "getExposedPorts" | "listProcesses" | "readFile">
  > &
  Readonly<{
    closePreviewGrants(grantIds: readonly string[]): Promise<number>;
    getState(): Promise<{ status?: string }>;
    /**
     * Whose site the preview runs. Absent on `PreviewSandbox`, where every
     * other host stays refused.
     */
    setSite?(storefrontId: string): Promise<void>;
    /** Starts a stopped preview's container ahead of the start that follows. */
    wake(): Promise<void>;
  }>;

type ContainerNamespace = DurableObjectNamespace<PreviewContainer>;

const usesSandbox = (bindings: Bindings) =>
  !bindings?.PreviewContainer || bindings.MORPH_PREVIEW_CONTAINER === "sandbox";

/** Whether Live Preview containers exist here at all. */
export function previewContainersBound(bindings: Bindings): boolean {
  return Boolean(
    usesSandbox(bindings)
      ? bindings?.PreviewSandbox
      : bindings?.PreviewContainer,
  );
}

function containerStub(bindings: Bindings, previewId: string) {
  // Observed, so what a rejected `fetch` failed with is on record; see
  // preview-sandbox-cause-observation.ts.
  const namespace = observedPreviewNamespace(
    bindings!.PreviewContainer,
  ) as ContainerNamespace;
  return namespace.get(namespace.idFromName(previewId.toLowerCase()));
}

function containerSession(
  bindings: Bindings,
  previewId: string,
): PreviewSession {
  const stub = containerStub(bindings, previewId);
  const address = (
    { port, token }: { port: number; token: string },
    hostname: string,
  ) =>
    previewContainerUrl(
      { port, previewId: previewId.toLowerCase(), token },
      hostname,
    );
  const processOf = (id: string): PreviewServerProcess => ({
    id,
    waitForPort: (port, options) => stub.waitForPort(id, port, options),
    getLogs: () => stub.getProcessLogs(id),
  });
  return {
    startWithPackages: (installKey) => stub.startWithPackages(installKey),
    setSite: (storefrontId) => stub.setSite(storefrontId),
    wake: () => stub.wake(),
    exec: (command: string, options?: object) => stub.exec(command, options),
    mkdir: (path, options) => stub.mkdir(path, options),
    writeFile: (path, content, options) =>
      stub.writeFile(path, content as string, options),
    readFile: (path, options) => stub.readFile(path, options),
    listFiles: (path, options) => stub.listFiles(path, options),
    deleteFile: (path) => stub.deleteFile(path),
    startProcess: async (command, options) =>
      processOf(await stub.startProcess(command, options)),
    listProcesses: () => stub.listProcesses(),
    getProcess: async (id) =>
      (await stub.listProcesses()).some((process) => process.id === id)
        ? processOf(id)
        : null,
    getProcessLogs: (id) => stub.getProcessLogs(id),
    killProcess: async (id) => {
      if (id) await stub.killProcess(id);
    },
    exposePort: async (port, { hostname }) => ({
      url: address(await stub.exposePort(port), hostname),
    }),
    unexposePort: (port) => stub.unexposePort(port),
    getExposedPorts: async (hostname) =>
      (await stub.getExposedPorts()).map((entry) => ({
        url: address(entry, hostname),
        port: entry.port,
        status: "active",
      })),
    setSleepAfter: (value) => stub.setSleepAfter(value),
    claimPreviewStart: (input) => stub.claimPreviewStart(input),
    checkPreviewStart: (input) => stub.checkPreviewStart(input),
    endPreviewStarts: () => stub.endPreviewStarts(),
    openFileTransfer: (files) => stub.openFileTransfer(files),
    sealFileTransfers: () => stub.sealFileTransfers(),
    savePreviewViteCacheSoon: (plan) => stub.savePreviewViteCacheSoon(plan),
    keepSiteSoon: (plan) => stub.keepSiteSoon(plan),
    closePreviewGrants: (grantIds) => stub.closePreviewGrants(grantIds),
    getState: () => stub.getState(),
    destroy: () => stub.destroy(),
  } as PreviewSession;
}

/** A preview's Durable Object. Getting it starts nothing. */
export async function previewSession(
  bindings: Bindings,
  previewId: string,
): Promise<PreviewSession> {
  if (!usesSandbox(bindings)) return containerSession(bindings, previewId);
  // Loaded here: the SDK imports `cloudflare:workers`, and server functions
  // that reach this module are imported by editor modules and their tests.
  const { getSandbox } = await import("@cloudflare/sandbox");
  return getSandbox(previewSandboxBinding(bindings) as never, previewId, {
    normalizeId: true,
  }) as unknown as PreviewSession;
}

/**
 * Sends a request for a preview's own address (`<port>-<id>-<token>.<host>`)
 * to its container. Null where the host is not one.
 */
export async function forwardToPreviewContainer(
  request: Request,
  bindings: Bindings,
): Promise<Response | null> {
  if (usesSandbox(bindings)) {
    const { proxyToSandbox } = await import("@cloudflare/sandbox");
    return proxyToSandbox(request, previewProxyEnv(bindings) as never);
  }
  const route = previewContainerRoute(new URL(request.url).hostname);
  if (!route) return null;
  const headers = new Headers(request.headers);
  headers.set(PREVIEW_CONTAINER_PORT_HEADER, String(route.port));
  headers.set(PREVIEW_CONTAINER_TOKEN_HEADER, route.token);
  try {
    return await containerStub(bindings, route.previewId).fetch(
      new Request(request, { headers }),
    );
  } catch (error) {
    // The SDK's answer, word for word: preview-proxy-response.ts retries a
    // module read that got it.
    console.error(
      `[preview-container] ${error instanceof Error ? error.message : String(error)}`,
    );
    return new Response("Proxy routing error", {
      status: 500,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}
