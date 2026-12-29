import { prebuildOfflinePreloadSource } from "../theme-framework/astro-prebuild-scripts";
import type { SandboxDependencySession } from "./sandbox-toolchain";

/** Keep the preload outside author-controlled paths. Never interpolate manifest commands. */
export async function runContainerAstroPrebuild(
  session: Pick<SandboxDependencySession, "exec">,
  cwd: string,
  scripts: readonly string[],
  remainingMs: () => number,
) {
  if (!scripts.length) return true;
  if (scripts.length > 8 || scripts.some(path => !/^scripts\/[\w.-]+\.(mjs|cjs|js)$/.test(path))) return false;
  const hook = "data:text/javascript;base64," + btoa(prebuildOfflinePreloadSource());
  for (const script of scripts) {
    const timeoutMs = Math.min(120_000, remainingMs());
    if (timeoutMs <= 0) return false;
    const result = await session.exec(
      `node --import '${hook}' '${script}'`,
      { cwd, timeoutMs, timeout: timeoutMs, env: { NODE_ENV: "production", CI: "true", NODE_OPTIONS: "" } },
    );
    if (!(result.success ?? result.exitCode === 0)) return false;
  }
  return true;
}
