import { WorkerEntrypoint } from "cloudflare:workers";
import {
  describeSandboxStartError,
  type SandboxStartProbeResult,
} from "@/lib/storefront/compiler/sandbox-build-start";
import {
  answerContainerFileTransfer,
  CONTAINER_TRANSFER_ORIGIN,
} from "@/lib/storefront/service/container-file-transfer";
import {
  answerExternalHostGateway,
  EXTERNAL_HOST_GATEWAY,
  isExternalHostGateway,
} from "@/lib/storefront/external-hosts/external-host-gateway";
import { answerContainerExternalHost } from "./external-host-egress";
import {
  CONTAINER_HOME,
  type ContainerEgressProps,
  ContainerObject,
  type ContainerSettings,
  ContainerStartError,
} from "./container-object";

/**
 * Sized by CPU, the most one container takes: on staging (2026-12-23, one
 * 1,950-file Astro Theme, same code) 4 vCPU brought the compile from 51 s to
 * 29 s, laying the files out from 7.4 s to 2.8 s and the packages from 28.7 s
 * to 19.6 s. CPU is billed as it is used, memory and disk only until the
 * build's container is destroyed. 12 GiB is the least Cloudflare allows for
 * 4 vCPU (3 GiB each).
 *
 * Disk: a Theme that installs its own packages needs it. The largest measured
 * (2026-12-16, a 1.1 GB installed set with a 321 MB archive) peaked at
 * 3.65 GB with the image.
 */
const INSTANCE = { vcpu: 4, memoryMib: 12288, diskMb: 12000 } as const;

/** Between asking a platform that had no room for the container. */
const NO_ROOM_WAITS_MS = [2_000, 5_000, 10_000];

export type BuildContainerBindings = Readonly<{
  BuildContainer: DurableObjectNamespace<BuildContainer>;
  R2_BUCKET?: R2Bucket;
}>;

/**
 * The Durable Object a Theme's builds, package installs, deployments and
 * migrations each get a container of their own from, destroyed with the job
 * that asked for it.
 *
 * Its network is its own. Two internal hosts are answered here: the container
 * may read its job's own stored files, until the first code that is not
 * Morph's runs in it (container-file-transfer.ts), and a page being
 * prerendered may read the hosts an admin allowed (external-host-gateway.ts).
 *
 * `Sandbox` stays deployed beside it. Which one is used is decided in one
 * place, build-session.ts.
 */
export class BuildContainer extends ContainerObject<BuildContainerBindings> {
  protected settings(): ContainerSettings {
    return {
      scope: "storefront.build.container",
      enableInternet: true,
      // No HTTPS is intercepted, so there is no certificate to point at.
      env: CONTAINER_HOME,
      instance: INSTANCE,
    };
  }

  protected async guardEgress(): Promise<void> {
    const answers = this.egress("BuildContainerEgress");
    for (const origin of [CONTAINER_TRANSFER_ORIGIN, EXTERNAL_HOST_GATEWAY])
      await this.container.interceptOutboundHttp(
        new URL(origin).hostname,
        answers,
      );
  }

  protected override ensureStarted(): Promise<void> {
    return this.begin(async (stops) => {
      for (const waitMs of NO_ROOM_WAITS_MS) {
        try {
          return await this.startImage(stops);
        } catch (error) {
          const noRoom =
            error instanceof ContainerStartError && error.context.retryable;
          if (!noRoom) throw error;
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          if (stops !== this.stops) throw error;
        }
      }
      return this.startImage(stops);
    });
  }

  /**
   * Starts the container if it is not running, and answers with the outcome
   * as a value: an error thrown to another object keeps only its message
   * (sandbox-build-start.ts). Its caller asks again, so this does not.
   */
  async probeStart(timeoutMs: number): Promise<SandboxStartProbeResult> {
    try {
      await this.begin((stops) => this.startImage(stops, timeoutMs));
      await this.run(["true"], { limitMs: timeoutMs });
      return { ok: true };
    } catch (error) {
      return describeSandboxStartError(error);
    }
  }
}

/** What `BuildContainer` answers itself: stored files and allowed hosts. */
export class BuildContainerEgress extends WorkerEntrypoint<BuildContainerBindings> {
  override async fetch(request: Request): Promise<Response> {
    // The object of the container that asks, never one the request names.
    const { containerId } = (
      this.ctx as unknown as { props: ContainerEgressProps }
    ).props;
    const { BuildContainer: namespace, R2_BUCKET: bucket } = this.env;
    if (isExternalHostGateway(request)) {
      return answerExternalHostGateway(request, (asked) =>
        answerContainerExternalHost(asked, {
          containerId,
          readSite: () =>
            namespace.get(namespace.idFromString(containerId)).site(),
          env: this.env as unknown as Record<string, unknown>,
          waitUntil: (work) => this.ctx.waitUntil(work),
        }),
      );
    }
    const answered = await answerContainerFileTransfer(request, {
      resolve: async (token, first, last) =>
        namespace
          .get(namespace.idFromString(containerId))
          .resolveFileTransfer(token, first, last),
      get: async (key) => (await bucket?.get(key)) ?? null,
    });
    return answered ?? new Response(null, { status: 403 });
  }
}
