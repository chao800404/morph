import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  astroPrebuildStepLabel,
  type AstroPrebuildStep,
} from "../theme-framework/astro-prebuild-scripts";

/** The packages and config the local build or preview itself runs with. */
export type LocalPrebuildTools = Readonly<{
  modules: string;
  configPath: string;
  env: Readonly<Record<string, string | undefined>>;
}>;

/** One step that is not a script, in a local workspace. Throws when it fails. */
export async function runLocalAstroPrebuildStep(
  step: Exclude<AstroPrebuildStep, { kind: "script" }>,
  root: string,
  tools: LocalPrebuildTools | undefined,
  timeoutMs: number,
): Promise<void> {
  if (step.kind === "clean") {
    await fs.rm(path.join(root, step.path), { recursive: true, force: true });
    return;
  }
  const label = astroPrebuildStepLabel(step);
  const needed =
    step.kind === "sync"
      ? ["astro"]
      : step.tool === "astro"
        ? ["astro", "@astrojs/check", "typescript"]
        : ["typescript"];
  for (const name of needed) {
    const found =
      tools &&
      (await fs.stat(path.join(tools.modules, name)).then(
        () => true,
        () => false,
      ));
    if (!found) {
      throw new Error(
        `NATIVE_PREBUILD_UNSUPPORTED: "${label}" needs ${name} from the site's own packages, which this local toolchain does not have.`,
      );
    }
  }
  const { modules, configPath, env } = tools!;
  const cli =
    step.kind === "check" && step.tool === "tsc"
      ? [path.join(modules, "typescript/bin/tsc"), "--noEmit"]
      : [
          path.join(modules, "astro/bin/astro.mjs"),
          step.kind,
          "--config",
          configPath,
        ];
  await promisify(execFile)(process.execPath, cli, {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      ASTRO_TELEMETRY_DISABLED: "1",
      WRANGLER_SEND_METRICS: "false",
      CI: "true",
      ...env,
      ...(process.platform === "win32"
        ? { SystemRoot: process.env.SystemRoot }
        : {}),
    },
    timeout: Math.max(1, timeoutMs),
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
  });
}
