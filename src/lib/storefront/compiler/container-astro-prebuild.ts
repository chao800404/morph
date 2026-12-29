import { authorExecutable, type AuthorStep } from "../theme-framework/native-prebuild-step";
import {
  astroPrebuildStepLabel,
  prebuildOfflinePreloadSource,
  type AstroPrebuildStep,
} from "../theme-framework/astro-prebuild-scripts";
import type { SandboxDependencySession } from "./sandbox-toolchain";

type Exec = Pick<SandboxDependencySession, "exec">;

/** How the steps other than a script reach the site's own packages. */
export type ContainerPrebuildTools = Readonly<{
  /** The directory whose `node_modules` the build or preview runs from. */
  binRoot: string;
  /** The Astro config the build or preview itself uses. */
  configPath: string;
  env: Readonly<Record<string, string>>;
}>;

export type ContainerPrebuildResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: string }>;

const succeeded = (result: { success?: boolean; exitCode?: number }) =>
  result.success ?? result.exitCode === 0;

/** Paths are Morph's own; quoted all the same. */
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function stepCommand(step: AstroPrebuildStep, tools: ContainerPrebuildTools) {
  const bin = (name: string) => quote(`${tools.binRoot}/node_modules/.bin/${name}`);
  switch (step.kind) {
    case "script":
      // The preload stays outside author-controlled paths.
      return `node --import 'data:text/javascript;base64,${btoa(prebuildOfflinePreloadSource())}' '${step.path}'`;
    case "clean":
      return `rm -rf './${step.path}'`;
    case "sync":
      return `${bin("astro")} sync --config ${quote(tools.configPath)}`;
    case "check":
      return step.tool === "astro"
        ? `${bin("astro")} check --config ${quote(tools.configPath)}`
        : `${bin("tsc")} --noEmit`;
  }
}

/**
 * Runs a validated plan's steps in the author's order. Each command is built
 * here from the step's kind; nothing of the manifest's text is interpolated.
 */
export async function runContainerAstroPrebuild(
  session: Exec,
  cwd: string,
  steps: readonly AstroPrebuildStep[],
  tools: ContainerPrebuildTools,
  remainingMs: () => number,
): Promise<ContainerPrebuildResult> {
  if (
    steps.length > 8 ||
    steps.some(
      (step) =>
        step.kind === "script" &&
        !/^scripts\/[\w.-]+\.(mjs|cjs|js)$/.test(step.path),
    )
  ) {
    return { ok: false, reason: "the plan holds a step Morph does not run" };
  }
  for (const step of steps) {
    const label = astroPrebuildStepLabel(step);
    const timeoutMs = Math.min(120_000, remainingMs());
    if (timeoutMs <= 0) {
      return { ok: false, reason: `"${label}" was not started: time ran out` };
    }
    if (step.kind === "check") {
      const needed =
        step.tool === "astro" ? ["@astrojs/check", "typescript"] : ["typescript"];
      const present = await session.exec(
        needed
          .map((name) => `test -d ${quote(`${tools.binRoot}/node_modules/${name}`)}`)
          .join(" && "),
        { cwd, timeoutMs: 10_000, timeout: 10_000 },
      );
      if (!succeeded(present)) {
        return {
          ok: false,
          reason: `"${label}" needs ${needed.join(" and ")} from the site's own installed packages`,
        };
      }
    }
    // `timeout` ends the command inside the container: a wait given up on
    // from outside would leave it writing to the workspace.
    const seconds = Math.max(1, Math.floor(timeoutMs / 1000));
    const outerMs = timeoutMs + 10_000;
    const result = await session.exec(
      `timeout -k 2 ${seconds} ${stepCommand(step, tools)}`,
      {
        cwd,
        timeoutMs: outerMs,
        timeout: outerMs,
        env:
          step.kind === "script"
            ? { NODE_ENV: "production", CI: "true", NODE_OPTIONS: "" }
            : { ...tools.env, CI: "true" },
      },
    );
    if (!succeeded(result)) {
      const timedOut = result.exitCode === 124 || result.exitCode === 137;
      const said = [result.stderr, result.stdout]
        .filter(Boolean)
        .join("\n")
        .trim()
        .slice(-1200);
      return {
        ok: false,
        reason: `"${label}" ${timedOut ? `did not finish within ${seconds} s` : "failed"}${said ? `: ${said}` : ""}`,
      };
    }
  }
  return { ok: true };
}

const BASELINE = "/tmp/morph-prebuild-baseline.tar";
const FILES = "/tmp/morph-prebuild-files";
/** Left out of the baseline: installed packages, and Git's own directory. */
const KEPT = ["node_modules", ".git"];
/** Morph's own files and every link: no step may add to these. */
const listGuarded = `{ find ./.morph -type f; find . ${KEPT.map((name) => `-path ./${name} -prune -o`).join(" ")} -type l -print; } 2>/dev/null | sort`;

/**
 * Runs a preview's steps so that the server behind them only ever starts on
 * the author's files plus complete generated ones. When a step fails, or the
 * steps changed or removed an authored file, touched `.morph/` or added a
 * link, the workspace is put back as it was. `unusable`: it could not be.
 */
export async function runPreviewContainerAstroPrebuild(
  session: Exec,
  cwd: string,
  steps: readonly AstroPrebuildStep[],
  tools: ContainerPrebuildTools,
  remainingMs: () => number,
): Promise<ContainerPrebuildResult | Readonly<{ ok: false; reason: string; unusable: true }>> {
  const short = { cwd, timeoutMs: 60_000, timeout: 60_000 };
  const saved = await session.exec(
    `tar -cf ${BASELINE} ${KEPT.map((name) => `--exclude=./${name}`).join(" ")} . && ${listGuarded} > ${FILES}`,
    short,
  );
  if (!succeeded(saved)) {
    return { ok: false, reason: "the workspace could not be saved first" };
  }
  let result: ContainerPrebuildResult;
  try {
    result = await runContainerAstroPrebuild(session, cwd, steps, tools, remainingMs);
    if (result.ok) {
      // `tar -d` names each saved file that differs; times and modes may. The
      // site's own build output is what a clean step is there to remove.
      const checked = await session.exec(
        [
          `tar -df ${BASELINE} 2>&1 | grep -vE '(Mod time|Mode|Uid|Gid) differs$' | grep -vE '^(tar: )?\\./(dist|\\.astro)(/|:)' | head -n 5`,
          `${listGuarded} | comm -13 ${FILES} - | head -n 5`,
          "true",
        ].join("; "),
        short,
      );
      const changed = (checked.stdout ?? "").trim();
      if (!succeeded(checked) || changed) {
        result = {
          ok: false,
          reason: `scripts.prebuild changed files it must leave alone: ${changed.slice(0, 600) || "could not be checked"}`,
        };
      }
    }
  } catch (error) {
    result = {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (result.ok) {
    await session.exec(`rm -f ${BASELINE} ${FILES}`, short).catch(() => {});
    return result;
  }
  const restored = await session
    .exec(
      `find . -mindepth 1 -maxdepth 1 ${KEPT.map((name) => `! -name ${name}`).join(" ")} -exec rm -rf {} + && tar -xf ${BASELINE} && rm -f ${BASELINE} ${FILES}`,
      short,
    )
    .then(succeeded, () => false);
  return restored ? result : { ...result, unusable: true };
}

/** Build containers need networking for installation. Never fall back to a
 * connected process when the runtime cannot isolate an author's command. */
export async function runContainerAuthorSteps(
  session: Exec,
  cwd: string,
  steps: readonly AuthorStep[],
  binRoot: string,
  remaining: () => number,
  /** Told each step that finished, so the build's log shows it was run. */
  onRan?: (step: string, durationMs: number) => void,
): Promise<ContainerPrebuildResult> {
  for (const step of steps) {
    const ms = remaining();
    const startedAt = Date.now();
    const label = step.join(" ");
    if (ms <= 0) return { ok: false, reason: label + ": deadline exceeded" };
    const bun = "/opt/morph-platform/node_modules/@oven/bun-linux-x64/bin/bun";
    const executable = authorExecutable(step, binRoot + "/node_modules", "node", bun);
    const argv = [executable, ...step.slice(1)].map(quote).join(" ");
    try {
      const result = await session.exec(
        `timeout -k 1 ${ms / 1000} ${bun} ./author-offline.mjs ${quote(cwd)} ${argv}`,
        { cwd: "/opt/morph-platform", timeout: ms, timeoutMs: ms, env: {
          // As a package manager runs a script: the site's own tools are on the path.
          PATH: `${binRoot}/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
          CI:"true", NODE_ENV:"production", NODE_OPTIONS:"", ASTRO_TELEMETRY_DISABLED:"1",
          BUN_CONFIG_NO_INSTALL:"1", WRANGLER_SEND_METRICS:"false",
        } },
      );
      if (!succeeded(result)) return { ok:false, reason: label + ": " +
        (result.stderr || result.stdout || "exit " + result.exitCode).slice(-1200) };
      onRan?.(label, Date.now() - startedAt);
    } catch (e) {
      return {ok:false,reason:label + ": " + String(e).slice(-1200)};
    }
  }
  return { ok: true };
}
