import type {
  CloudflareSandboxSession,
  CloudflareSandboxReadFileOptions,
} from "@/lib/storefront/compiler/cloudflare-sandbox-vite-theme-build-runner";
import type { BuildContainer } from "@/server/build-container";
import type { BuildPreviewContainer } from "@/server/build-preview-container";
import type { BuildPreviewSandboxSession } from "./build-preview/cloudflare-sandbox-build-preview-server";

/**
 * The one place that decides which Durable Object class a Theme's builds,
 * package installs, deployments, migrations and Build Previews run under, and
 * the one way to reach them.
 *
 * The runtime's own containers (`BuildContainer`, `BuildPreviewContainer`)
 * where they are bound; the Sandbox SDK's (`Sandbox`, `BuildPreviewSandbox`)
 * where they are not or where `MORPH_BUILD_CONTAINER=sandbox` asks for them.
 * That variable is the way back: all four classes stay deployed, and nothing
 * such a container holds is its only copy.
 */

type Bindings = Readonly<Record<string, unknown>> | undefined;

const wayBack = (bindings: Bindings) =>
  bindings?.MORPH_BUILD_CONTAINER === "sandbox";
const usesBuildContainer = (bindings: Bindings) =>
  Boolean(bindings?.BuildContainer) && !wayBack(bindings);
const usesBuildPreviewContainer = (bindings: Bindings) =>
  Boolean(bindings?.BuildPreviewContainer) && !wayBack(bindings);

/** Whether there are containers to build and deploy in here at all. */
export const buildContainersBound = (bindings: Bindings) =>
  usesBuildContainer(bindings) || Boolean(bindings?.Sandbox);

export const buildPreviewContainersBound = (bindings: Bindings) =>
  usesBuildPreviewContainer(bindings) || Boolean(bindings?.BuildPreviewSandbox);

/** Loaded when asked for: the SDK imports `cloudflare:workers`. */
async function sdkSession(
  binding: unknown,
  id: string,
  ...options: object[]
): Promise<unknown> {
  const { getSandbox } = (await import("@cloudflare/sandbox")) as unknown as {
    getSandbox(binding: unknown, id: string, ...options: object[]): unknown;
  };
  return getSandbox(binding, id, ...options);
}

/** The container of one job, by the job's id. Getting it starts nothing. */
export async function buildSession(
  bindings: Bindings,
  id: string,
): Promise<CloudflareSandboxSession> {
  if (!usesBuildContainer(bindings)) {
    return (await sdkSession(
      bindings?.Sandbox,
      id,
    )) as CloudflareSandboxSession;
  }
  const namespace = bindings!
    .BuildContainer as DurableObjectNamespace<BuildContainer>;
  const stub = namespace.get(namespace.idFromName(id));
  return {
    probeStart: (timeoutMs) => stub.probeStart(timeoutMs),
    exec: (command, options) => stub.exec(command, options),
    mkdir: (path, options) => stub.mkdir(path, options),
    writeFile: (path, content, options) =>
      stub.writeFile(path, content, options),
    readFile: async (path, options) => {
      const encoding =
        typeof options === "string"
          ? options
          : (options as CloudflareSandboxReadFileOptions | undefined)?.encoding;
      return (await stub.readFile(path, { encoding })) as {
        content: string | Uint8Array | ReadableStream<Uint8Array>;
      };
    },
    // Every command runs beside the others already.
    createSession: async () => undefined,
    openFileTransfer: (files) => stub.openFileTransfer(files),
    sealFileTransfers: () => stub.sealFileTransfers(),
    setSite: (storefrontId) => stub.setSite(storefrontId),
    destroy: () => stub.destroy(),
  };
}

/** The container one Build Preview is served from. Getting it starts nothing. */
export async function buildPreviewSession(
  bindings: Bindings,
  name: string,
): Promise<BuildPreviewSandboxSession> {
  if (!usesBuildPreviewContainer(bindings)) {
    // Commands share nothing, so two can run at once: in the SDK's default
    // session each waits for the one before it.
    return (await sdkSession(bindings?.BuildPreviewSandbox, name, {
      enableDefaultSession: false,
    })) as BuildPreviewSandboxSession;
  }
  const namespace = bindings!
    .BuildPreviewContainer as DurableObjectNamespace<BuildPreviewContainer>;
  const stub = namespace.get(namespace.idFromName(name));
  const waiting = (id: string) => ({
    waitForPort: (
      port: number,
      options?: { mode?: "tcp" | "http"; timeout?: number },
    ) => stub.waitForPort(id, port, options),
  });
  return {
    setSite: (storefrontId) => stub.setSite(storefrontId),
    exec: (command) => stub.exec(command),
    writeFile: (path, content, options) =>
      stub.writeFile(path, content, options),
    startProcess: async (command, options) => {
      const id = await stub.startProcess(command, options);
      return { id, ...waiting(id) };
    },
    listProcesses: async () =>
      (await stub.listProcesses()).map((process) => ({
        ...process,
        ...waiting(process.id),
      })),
    getProcessLogs: (id) => stub.getProcessLogs(id),
    killProcess: (id) => stub.killProcess(id),
    containerFetch: (request, port) => stub.containerFetch(request, port),
    setSleepAfter: (value) => stub.setSleepAfter(value),
    destroy: () => stub.destroy(),
  };
}
