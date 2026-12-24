import type { ThemeToolchain } from "../theme-framework/theme-toolchains";
import type { CloudflareSandboxSession } from "./cloudflare-sandbox-vite-theme-build-runner";
import {
  destroyBuildSandbox,
  probeBuildSandbox,
  SANDBOX_START_BUDGET_MS,
  startBuildSandbox,
} from "./sandbox-build-start";
import {
  claimThemeInstall,
  installThemeDependencies,
  prepareSandboxToolchain,
  THEME_DEPS_INSTALL_TAKEN_OVER,
  type ThemeDependencyArchiveStore,
} from "./sandbox-toolchain";
import type { ThemeBuildDeadline } from "./theme-build-deadline";
import { ThemeBuildDeadlineError } from "./theme-build-deadline";
import {
  THEME_BUILD_DEPENDENCY_ROOT,
  type ThemeDependencyInstall,
} from "./theme-dependency-install";

/**
 * Installs a lockfile's packages before a build asks for them, and stores the
 * set: the publish after a package change, and the next Live Preview, then
 * restore it like any other.
 *
 * The container is a build's own kind, with the same install, environment and
 * directory, and nothing of the Theme but what the install reads. It is
 * destroyed whatever happens. A failure fails nothing: the build that needs
 * the set installs it and says what is wrong.
 */
export type ThemePackagesAheadOutcome =
  | "stored"
  /** There was nothing to do: stored already. */
  | "already-stored"
  /** A build, or another install, is at this lockfile now. */
  | "elsewhere"
  /** The author changed the packages again meanwhile. */
  | "superseded"
  | "failed";

/** The longest an install may hold its container, and the queue behind it. */
const PACKAGES_AHEAD_LIMIT_MS = 5 * 60_000;
const SUPERSEDED_CHECK_MS = 10_000;

export async function installThemePackagesAhead(input: {
  install: ThemeDependencyInstall;
  toolchain: ThemeToolchain;
  store: ThemeDependencyArchiveStore;
  /** This lockfile's build container, by the id given. */
  acquire: (sandboxId: string) => Promise<CloudflareSandboxSession>;
  /** Whether the Theme's packages are no longer the ones being installed. */
  superseded: () => Promise<boolean>;
  addLog: (level: "info" | "warn" | "error", message: string) => void;
}): Promise<ThemePackagesAheadOutcome> {
  const { install, store, addLog } = input;
  const { installKey } = install;
  if (await store.readManifest(installKey)) return "already-stored";
  const claim = await claimThemeInstall(store, installKey, { yields: true });
  if (!claim) return "elsewhere";

  let session: CloudflareSandboxSession | null = null;
  let stopped: "superseded" | "elsewhere" | null = null;
  const watch = setInterval(() => {
    void Promise.all([input.superseded(), claim.stands()])
      .then(async ([changed, stands]) => {
        if (stopped || (!changed && stands)) return;
        stopped = changed ? "superseded" : "elsewhere";
        // Ends the command that is running; the deadline below starts no more.
        await session?.destroy();
      })
      .catch(() => undefined);
  }, SUPERSEDED_CHECK_MS);
  const endsAt = Date.now() + PACKAGES_AHEAD_LIMIT_MS;
  const deadline: ThemeBuildDeadline = {
    exceeded: () => stopped !== null || Date.now() >= endsAt,
    bound(timeoutMs) {
      if (this.exceeded()) throw new ThemeBuildDeadlineError();
      return Math.min(timeoutMs, endsAt - Date.now());
    },
  };
  try {
    // Stored, and the claim released, since it was asked above.
    if (await store.readManifest(installKey)) return "already-stored";
    const startDeadline = Date.now() + SANDBOX_START_BUDGET_MS;
    session = await startBuildSandbox({
      acquire: () => input.acquire(`packages-${installKey.slice(0, 40)}`),
      probe: (started) => probeBuildSandbox(started, startDeadline),
      destroy: (started) => started.destroy(),
      stillRunning: async () => stopped === null,
      deadline: startDeadline,
      log: addLog,
    });
    const container = session;
    const ready = await prepareSandboxToolchain(
      container,
      input.toolchain,
      addLog,
      { link: false },
    );
    if (!ready.ok) {
      addLog("error", ready.message);
      return "failed";
    }
    const installed = await installThemeDependencies(
      container,
      { ...install, root: THEME_BUILD_DEPENDENCY_ROOT },
      {
        install: true,
        link: false,
        store,
        claim,
        addLog,
        deadline,
        beforeInstall: async () => {
          await container.sealFileTransfers?.();
        },
      },
    );
    if (installed.ok) return "stored";
    if (installed.code === THEME_DEPS_INSTALL_TAKEN_OVER) return "elsewhere";
    return stopped ?? "failed";
  } catch (error) {
    if (stopped) return stopped;
    addLog("error", error instanceof Error ? error.message : String(error));
    return "failed";
  } finally {
    clearInterval(watch);
    await claim.release();
    if (session) await destroyBuildSandbox(session, addLog);
  }
}
