import { authorExecutable, type AuthorStep } from "../theme-framework/native-prebuild-step";
import { execFile, spawn } from "node:child_process";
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

export async function runLocalAuthorSteps(
  steps: readonly AuthorStep[], cwd: string, modules: string, remaining: () => number,
): Promise<void> {
  for (const step of steps) {
    const label = step.join(" ");
    const timeout = remaining();
    if (timeout <= 0) throw new Error(label + ": deadline exceeded");
    const argv = [authorExecutable(step, modules, process.execPath, "bun"), ...step.slice(1)];
    const mac = process.platform === "darwin";
    const program = mac ? "/usr/bin/sandbox-exec" : "unshare";
    const args = mac
      ? ["-p", "(version 1)(allow default)(deny network*)", ...argv]
      : ["-Urn", "--", ...argv];
    await new Promise<void>((resolve, reject) => {
      const child = spawn(program, args, {
        cwd, detached: true, stdio: ["ignore","pipe","pipe"],
        env: { HOME: cwd, PATH: `${modules}/.bin:${process.env.PATH ?? ""}`, CI: "true", NODE_ENV: "production",
          BUN_CONFIG_NO_INSTALL:"1", ASTRO_TELEMETRY_DISABLED:"1", WRANGLER_SEND_METRICS:"false" },
      });
      let tail = "";
      const capture = (data:Buffer) => { tail = (tail + data.toString()).slice(-1200); };
      child.stdout?.on("data", capture);
      child.stderr?.on("data", capture);
      const stop = () => {
        if (child.pid) {
          try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
        }
      };
      const timer = setTimeout(() => {
        stop();
        reject(new Error(label + ": deadline exceeded"));
      }, timeout);
      child.once("error", error => {
        clearTimeout(timer);
        reject(new Error(label + ": " + error.message));
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        stop();
        if (code === 0) resolve();
        else reject(new Error(label + ": " + (signal ?? code) + " " + tail));
      });
    });
  }
}
