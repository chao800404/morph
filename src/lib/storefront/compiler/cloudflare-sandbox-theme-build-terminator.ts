import type { CloudflareSandboxProvider } from "./cloudflare-sandbox-vite-theme-build-runner";
import type { ThemeBuildTerminator } from "./theme-build-terminator.types";

/**
 * Ends a build by destroying the container it runs in.
 *
 * The runner addresses its container by build id, and a container belongs to
 * a Durable Object, so requesting the same id from another Worker invocation
 * reaches the very container that is building. `destroy()` is used rather
 * than killing processes individually: it is the same path the runner's own
 * timeout takes, and does not depend on process-tree kill semantics.
 */
export class CloudflareSandboxThemeBuildTerminator implements ThemeBuildTerminator {
  constructor(
    private readonly containers: Readonly<{
      getSandbox(
        id: string,
      ): Promise<Pick<
        Awaited<ReturnType<CloudflareSandboxProvider["getSandbox"]>>,
        "destroy"
      >>;
    }>,
  ) {}

  async terminate(buildId: string): Promise<void> {
    // A build that never reached its container has nothing to destroy, and one
    // that just finished may have destroyed itself. Neither is a cancellation
    // failure: the row has already been claimed, which is what decides the
    // outcome.
    await (await this.containers.getSandbox(buildId)).destroy();
  }
}
