import { Sandbox as SdkSandbox } from "@cloudflare/sandbox";
import {
  answerContainerFileTransfer,
  CONTAINER_TRANSFER_ORIGIN,
  ContainerFileTransfers,
  type ContainerTransferFile,
} from "@/lib/storefront/service/container-file-transfer";
import {
  describeSandboxStartError,
  type SandboxStartProbeResult,
} from "@/lib/storefront/compiler/sandbox-build-start";

/**
 * The Durable Object class Theme build containers ran under before
 * `BuildContainer`; the way back (build-session.ts). (Binding
 * `Sandbox`, class name `Sandbox`, as before: the name is what Wrangler's
 * migrations know, so it is kept).
 *
 * The SDK's class with two things more. The build's start probe runs here,
 * inside the Durable Object, because a start failure thrown across RPC
 * arrives as a plain `Error` with only its message, and the build could not
 * tell a failed start from any other failure (sandbox-build-start.ts).
 *
 * And the container may read its build's own stored files, until the first
 * code that is not Morph's runs in it (container-file-transfer.ts). Only that
 * one internal host is answered here: its network is otherwise its own.
 */
export class Sandbox extends SdkSandbox {
  private readonly fileTransfers = new ContainerFileTransfers();

  override async onStart() {
    this.fileTransfers.containerStarted();
    await super.onStart();
  }

  override onStop(params: Parameters<SdkSandbox["onStop"]>[0]) {
    this.fileTransfers.seal();
    return super.onStop(params);
  }

  /** Null where this container may read nothing: the build writes its files. */
  async openFileTransfer(
    files: readonly ContainerTransferFile[],
  ): Promise<string | null> {
    return this.fileTransfers.open(files, Date.now());
  }

  async resolveFileTransfer(
    token: string,
    first: number,
    last: number,
  ): Promise<readonly ContainerTransferFile[] | null> {
    return this.fileTransfers.resolve(token, first, last, Date.now());
  }

  async sealFileTransfers(): Promise<void> {
    this.fileTransfers.seal();
  }

  /**
   * Runs `true` in the container, starting it if it is not running, and
   * answers with the outcome as a value. Has no effect of its own.
   */
  async probeStart(timeoutMs: number): Promise<SandboxStartProbeResult> {
    try {
      await this.exec("true", {
        cwd: "/",
        timeout: timeoutMs,
      });
      return { ok: true };
    } catch (error) {
      return describeSandboxStartError(error);
    }
  }
}

type TransferBindings = Readonly<{
  Sandbox: DurableObjectNamespace<Sandbox>;
  R2_BUCKET?: R2Bucket;
}>;

// Assigned, not a static field: see preview-sandbox.ts.
Sandbox.outboundByHost = {
  [new URL(CONTAINER_TRANSFER_ORIGIN).hostname]: async (request, env, ctx) => {
    const { Sandbox: namespace, R2_BUCKET: bucket } =
      env as unknown as TransferBindings;
    const answered = await answerContainerFileTransfer(request, {
      // The object of the container that asks, never one the request names.
      resolve: async (token, first, last) =>
        namespace
          .get(namespace.idFromString(ctx.containerId))
          .resolveFileTransfer(token, first, last),
      get: async (key) => (await bucket?.get(key)) ?? null,
    });
    return answered ?? new Response(null, { status: 403 });
  },
};
