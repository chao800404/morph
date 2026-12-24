#!/usr/bin/env node
/**
 * Fails when an installed package has a high or critical advisory that nobody
 * has judged: the app's packages, and each toolchain the container image
 * installs, from their lockfiles. Nothing is installed or run.
 *
 *   node scripts/check-dependency-advisories.mjs
 *
 * One that does not reach Morph is written down in dependency-advisories.json
 * with the reason and a day to look again; past that day it fails again. An
 * entry no lockfile needs any more fails too, so the list only holds what is
 * true.
 *
 * It asks the registry, so its answer changes with no change here. It runs
 * weekly and where a lockfile changes (dependency-advisories.yml), never as a
 * gate on other work.
 */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const JUDGED = new Set(["high", "critical"]);
const GHSA = /GHSA(?:-[0-9a-z]{4}){3}/;

/** `pnpm audit --json`: one entry per advisory. */
export function readPnpmAudit(report) {
  return Object.values(report.advisories).map((entry) => ({
    advisory: entry.github_advisory_id,
    package: entry.module_name,
    severity: entry.severity,
    title: entry.title,
    fixed: entry.patched_versions,
  }));
}

/** `npm audit --json`: a package's advisories are the objects in its `via`. */
export function readNpmAudit(report) {
  return Object.values(report.vulnerabilities).flatMap((entry) =>
    entry.via
      .filter((via) => typeof via === "object")
      .map((via) => ({
        advisory: GHSA.exec(via.url)?.[0] ?? via.url,
        package: via.name,
        severity: via.severity,
        title: via.title,
        fixed: `not ${via.range}`,
      })),
  );
}

/** What is wrong, as lines; empty when every advisory is fixed or judged. */
export function judgeAdvisories({ found, accepted, today }) {
  const problems = new Set();
  const used = new Set();
  for (const { place, ...advisory } of found) {
    if (!JUDGED.has(advisory.severity)) continue;
    const entry = accepted.find(
      (candidate) =>
        candidate.advisory === advisory.advisory &&
        candidate.package === advisory.package,
    );
    if (entry) used.add(entry);
    if (entry && entry.reviewBy >= today) continue;
    problems.add(
      `${place}: ${advisory.severity} ${advisory.package} ${advisory.advisory} (fixed in ${advisory.fixed}) ${advisory.title}` +
        (entry ? ` [accepted until ${entry.reviewBy}; look again]` : ""),
    );
  }
  for (const entry of accepted) {
    if (!used.has(entry)) {
      problems.add(
        `dependency-advisories.json: ${entry.package} ${entry.advisory} is no longer found; remove it`,
      );
    }
  }
  return [...problems];
}

/** Both exit non-zero when they find something, so the output decides. */
function audit(command, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
      (error, stdout) => {
        try {
          const report = JSON.parse(stdout);
          if (!report.metadata?.vulnerabilities) throw new Error(stdout);
          resolve(report);
        } catch (unreadable) {
          reject(
            new Error(
              `${command} ${args.join(" ")} in ${cwd} did not answer: ${error?.message ?? unreadable.message}`.slice(
                0,
                600,
              ),
            ),
          );
        }
      },
    );
  });
}

async function main() {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const toolchains = path.join(root, "sandbox/toolchains");
  const places = [
    ["app", readPnpmAudit, "pnpm", ["audit", "--prod", "--json"], root],
    ...[
      ...readdirSync(toolchains).map((name) => path.join(toolchains, name)),
      path.join(root, "sandbox/platform"),
    ].map((directory) => [
      path.relative(root, directory),
      readNpmAudit,
      "npm",
      ["audit", "--package-lock-only", "--json"],
      directory,
    ]),
  ];
  const found = await Promise.all(
    places.map(async ([place, read, command, args, cwd]) =>
      read(await audit(command, args, cwd)).map((advisory) => ({
        place,
        ...advisory,
      })),
    ),
  );
  const problems = judgeAdvisories({
    found: found.flat(),
    accepted: JSON.parse(
      readFileSync(
        path.join(root, "scripts/dependency-advisories.json"),
        "utf8",
      ),
    ),
    today: new Date().toISOString().slice(0, 10),
  });
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
  console.log(
    `no unjudged high or critical advisory in ${places.length} lockfiles`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
