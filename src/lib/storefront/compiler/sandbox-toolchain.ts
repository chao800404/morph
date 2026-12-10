import {
  shortToolchainId,
  type ThemeToolchain,
} from "../theme-framework/theme-toolchains";

/** The one session capability this needs, as both build and preview sessions have it. */
export type SandboxToolchainSession = {
  exec(
    command: string,
    options?: { cwd?: string; timeout?: number; timeoutMs?: number },
  ): Promise<{
    success?: boolean;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  }>;
};

/**
 * Where a Theme's own dependencies would be installed, when Morph installs
 * any: one function here, `installThemeDependencies`, beside the link step
 * below that it would replace. It does not exist yet. Today a workspace only
 * links to a toolchain the image already holds, and nothing in src/lib or
 * src/server runs a package manager
 * (sandbox-install-isolation.test.ts pins that at zero and names this file
 * as the one place the first install may appear).
 *
 * Its contract is fixed before it is written:
 *
 * - a frozen lockfile: what is installed is what was reviewed, never what a
 *   range resolves to that day;
 * - `--ignore-scripts`: no package's install script runs, as in the image
 *   (Dockerfile.sandbox) and the `toolchain:*` scripts;
 * - offline, or egress to the registry only;
 * - a fresh container per retry: a failed install leaves nothing a second
 *   attempt builds on;
 * - no platform credential in the environment the install runs in;
 * - no package manager configuration from the Theme (`.npmrc`, `.yarnrc*`,
 *   `pnpm-workspace.yaml`, `.pnpmfile.*`): those never reach a workspace
 *   (`isPackageManagerConfigPath`, theme-workspace-path.ts).
 */

/**
 * Before anything of the Theme is written or run: the container's manifest for
 * the recorded toolchain must be the one the build records, and this build's
 * workspace is linked to that toolchain (and to no other).
 *
 * A compatibility and provenance check, not tamper evidence: processes in the
 * container run as root, so code that runs after this can still change the
 * installed files. It shows the container declared the expected toolchain
 * when the build began.
 */
export async function prepareSandboxToolchain(
  session: SandboxToolchainSession,
  toolchain: ThemeToolchain,
  addLog: (level: "info" | "warn" | "error", message: string) => void,
  options: Readonly<{
    /**
     * False when the caller links the workspace itself: the Live Preview
     * makes the link inside its write fence, by the workspace's owner only
     * (user, 2026-11-24). The build links here, as before.
     */
    link?: boolean;
  }> = {},
): Promise<
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; code: string; message: string }>
> {
  const hashed = await session.exec(`sha256sum ${toolchain.manifestPath}`, {
    cwd: "/",
    timeout: 30_000,
    timeoutMs: 30_000,
  });
  const found = (hashed.stdout ?? "").trim().split(/\s+/)[0] ?? "";
  if (
    !(hashed.success ?? hashed.exitCode === 0) ||
    !/^[0-9a-f]{64}$/.test(found)
  ) {
    return {
      ok: false,
      code: "THEME_TOOLCHAIN_MISMATCH",
      message: `The container has no readable manifest for toolchain ${shortToolchainId(toolchain.id)} at ${toolchain.manifestPath}.`,
    };
  }
  if (found !== toolchain.id) {
    return {
      ok: false,
      code: "THEME_TOOLCHAIN_MISMATCH",
      message: `The container's toolchain manifest hashes to ${found}, but the build records ${toolchain.id}. It is not built with a different toolchain.`,
    };
  }
  if (options.link === false) {
    addLog(
      "info",
      `Toolchain ${toolchain.framework} ${shortToolchainId(toolchain.id)} checked against its manifest.`,
    );
    return { ok: true };
  }
  const linked = await session.exec(
    `mkdir -p /workspace && rm -f /workspace/node_modules && ln -s ${toolchain.root}/node_modules /workspace/node_modules`,
    { cwd: "/", timeout: 30_000, timeoutMs: 30_000 },
  );
  if (!(linked.success ?? linked.exitCode === 0)) {
    return {
      ok: false,
      code: "THEME_TOOLCHAIN_LINK_FAILED",
      message: `Could not link the workspace to toolchain ${shortToolchainId(toolchain.id)}: ${linked.stderr || linked.stdout || "unknown error"}`,
    };
  }
  addLog(
    "info",
    `Toolchain ${toolchain.framework} ${shortToolchainId(toolchain.id)} checked against its manifest and linked.`,
  );
  return { ok: true };
}
