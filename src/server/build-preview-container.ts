import { WorkerEntrypoint } from "cloudflare:workers";
import { answerBuildPreviewContainer } from "./build-preview-container-egress";
import { answerContainerExternalHost } from "./external-host-egress";
import {
  type ContainerEgressProps,
  ContainerObject,
  type ContainerSettings,
  INTERCEPTED_CONTAINER_ENV,
  message,
  plain,
} from "./container-object";

/**
 * Sized by CPU, not memory (under 460 MiB). Its start is Wrangler's own work,
 * twice over where the site has a D1 database. On staging (2026-12-24, a site
 * of 971 files and 308 MB) a quarter vCPU took 88 s from the request to the
 * answer. 1 vCPU is the least a custom size takes and 3 GiB the least memory
 * for it; a container starts only for a request the build's static files do
 * not answer.
 */
const INSTANCE = { vcpu: 1, memoryMib: 3072, diskMb: 4000 } as const;

export type BuildPreviewContainerBindings = Readonly<{
  BuildPreviewContainer: DurableObjectNamespace<BuildPreviewContainer>;
}>;

/**
 * The Durable Object Build Preview containers run under: one build's artifact
 * per capability. No internet, and every HTTP and HTTPS request answered by
 * `BuildPreviewContainerEgress` from before its first process runs.
 *
 * `BuildPreviewSandbox` stays deployed beside it. Which one is used is
 * decided in one place, build-session.ts.
 */
export class BuildPreviewContainer extends ContainerObject<BuildPreviewContainerBindings> {
  protected settings(): ContainerSettings {
    return {
      scope: "storefront.build-preview.container",
      enableInternet: false,
      env: INTERCEPTED_CONTAINER_ENV,
      instance: INSTANCE,
    };
  }

  protected async guardEgress(): Promise<void> {
    const outbound = this.egress("BuildPreviewContainerEgress");
    await this.container.interceptAllOutboundHttp(outbound);
    await this.container.interceptOutboundHttps("*", outbound);
  }

  /**
   * A request for the build's Worker, as it came. Starts nothing: its caller
   * found the Worker running, and one that is gone since holds no build.
   */
  async containerFetch(request: Request, port: number): Promise<Response> {
    this.markActivity();
    const lost = () => plain("Container suddenly disconnected, try again", 500);
    if (!this.container.running) return lost();
    try {
      return await this.container
        .getTcpPort(port)
        .fetch(request.url.replace(/^https:/, "http:"), {
          method: request.method,
          headers: request.headers,
          body: request.body,
          redirect: "manual",
        });
    } catch (error) {
      if (!this.container.running) return lost();
      console.error(
        `[build-preview-container] port ${port}: ${message(error)}`,
      );
      return message(error).includes("Network connection lost.")
        ? lost()
        : plain(`Could not reach port ${port} in the container`, 502);
    }
  }
}

/** Where every request of a `BuildPreviewContainer` ends. */
export class BuildPreviewContainerEgress extends WorkerEntrypoint<BuildPreviewContainerBindings> {
  override fetch(request: Request): Promise<Response> {
    const { containerId } = (
      this.ctx as unknown as { props: ContainerEgressProps }
    ).props;
    return answerBuildPreviewContainer(
      request,
      this.env as unknown as Record<string, unknown>,
      containerId,
      this.env.BuildPreviewContainer,
      (outside) =>
        answerContainerExternalHost(outside, {
          containerId,
          readSite: () => {
            const namespace = this.env.BuildPreviewContainer;
            return namespace.get(namespace.idFromString(containerId)).site();
          },
          env: this.env as unknown as Record<string, unknown>,
          waitUntil: (work) => this.ctx.waitUntil(work),
        }),
    );
  }
}
