#!/usr/bin/env node
/**
 * Proves a toolchain installed with `npm ci --ignore-scripts` works without
 * the install scripts it skipped. Run inside the Sandbox image right after
 * the install, and on a checkout after `pnpm toolchain:<name>`:
 *
 *   node toolchain-smoke.mjs <toolchain root>
 *
 * Every installed position that declares an install script (npm's own record,
 * node_modules/.package-lock.json, `hasInstallScript`) must be one this file
 * knows how to exercise, and the exercise must pass. A package with an install
 * script that is not listed here fails the run: someone has to read what its
 * script does and either add its check below, or add one explicit
 * `npm rebuild <package>` to the install and to the allowlist of
 * src/lib/storefront/compiler/sandbox-install-isolation.test.ts.
 *
 * As of 2026-12-10 the only such packages in any toolchain are esbuild and
 * workerd. Both take their binary from an optional dependency for the
 * platform, which npm places without running anything; their `postinstall`
 * only validates or relinks that binary. Neither needs a rebuild.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const [rootArg] = process.argv.slice(2);
if (!rootArg) {
  console.error("usage: toolchain-smoke.mjs <toolchain root>");
  process.exit(2);
}
const root = path.resolve(rootArg);

/** Per package name: runs the installed position, throws when it cannot. */
const CHECKS = {
  esbuild(position) {
    const esbuild = createRequire(path.join(position, "package.json"))(position);
    const { code } = esbuild.transformSync("let value: number = 1", {
      loader: "ts",
    });
    if (!code.includes("let value = 1")) {
      throw new Error(`unexpected output ${JSON.stringify(code)}`);
    }
    return `esbuild ${esbuild.version}`;
  },
  workerd(position) {
    const version = execFileSync(
      process.execPath,
      [path.join(position, "bin", "workerd"), "--version"],
      { encoding: "utf8" },
    ).trim();
    if (!/^workerd \d{4}-\d{2}-\d{2}$/.test(version)) {
      throw new Error(`unexpected version line ${JSON.stringify(version)}`);
    }
    return version;
  },
};

const installed = JSON.parse(
  readFileSync(path.join(root, "node_modules", ".package-lock.json"), "utf8"),
);
const scripted = Object.entries(installed.packages)
  .filter(([, entry]) => entry.hasInstallScript === true)
  .map(([position]) => position)
  .sort();

let failed = false;
for (const position of scripted) {
  const name = position.slice(position.lastIndexOf("node_modules/") + 13);
  const check = CHECKS[name];
  if (!check) {
    console.error(
      `${position}: declares an install script and has no smoke check. Read its script, then add a check to sandbox/toolchain-smoke.mjs or an explicit npm rebuild.`,
    );
    failed = true;
    continue;
  }
  try {
    console.log(`${position}: ${check(path.join(root, position))}`);
  } catch (error) {
    console.error(
      `${position}: does not run without its install script: ${error instanceof Error ? error.message : String(error)}`,
    );
    failed = true;
  }
}
if (failed) process.exit(1);
console.log(
  `${scripted.length} package(s) with an install script run without it in ${root}.`,
);
