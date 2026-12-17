#!/usr/bin/env node
/**
 * Fails the build if server-only values reached the client bundle.
 *
 * The secrets in `src/cms.config.ts` are kept out of the browser by the
 * TanStack Start compiler, which replaces the body of `createServerOnlyFn`.
 * That is a transform, not a structural boundary: hoisting `process.env` above
 * the function, re-exporting it, or a regression in the compiler all break the
 * protection silently, with `tsc` and `vite build` still passing.
 *
 * This scans the built client assets instead of the source, which is the only
 * place the failure is observable.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const clientDir = join(projectRoot, "dist", "client");

/**
 * Server-only environment variable names, mirroring `.env.example` minus the
 * values that are meant to be public (`PUBLIC_URL`).
 */
const FORBIDDEN_NAMES = [
  "RESEND_API_KEY",
  "CLOUDFLARE_EMAIL_API_TOKEN",
  "CLOUDFLARE_EMAIL_ACCOUNT_ID",
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  // The secrets vault key family (MORPH_SECRETS_KEY_V1, _V2, ...).
  "MORPH_SECRETS_KEY",
  "CLOUDFLARE_D1_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_DATABASE_ID",
  "connectionString",
];

/** Credential shapes worth catching even if the variable was renamed. */
const FORBIDDEN_PATTERNS = [
  { label: "Resend API key", regex: /\bre_[A-Za-z0-9_-]{16,}/ },
  { label: "Stripe live key", regex: /\bsk_live_[A-Za-z0-9]{16,}/ },
  { label: "AWS access key id", regex: /\bAKIA[0-9A-Z]{16}\b/ },
];

const collectFiles = (dir) => {
  const entries = readdirSync(dir);
  return entries.flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? collectFiles(full) : [full];
  });
};

let files;
try {
  files = collectFiles(clientDir);
} catch {
  console.error(
    `\n[check-client-bundle] dist/client not found at ${clientDir}.\n` +
      `Run this after \`vite build\`.\n`,
  );
  process.exit(1);
}

/**
 * A source map comment carrying the map inline (`//#` in JS, `/*#` in CSS).
 * Line-leading only: bundled tooling can hold the same text inside a string
 * literal, mid-line.
 */
const INLINE_SOURCE_MAP = /^(?:\/\/|\/\*)# sourceMappingURL=data:/m;

const findings = [];

for (const file of files) {
  const rel = relative(projectRoot, file);

  // No source map may ship at all, rather than being scanned like code. The
  // client build does not emit them (`build.sourcemap` is unset in
  // vite.config.ts; only the SSR environment turns them on, into dist/server).
  // A public map publishes the original text of every client module through
  // `sourcesContent`, including source the compiler stripped from the chunk,
  // such as a `createServerOnlyFn` body; scanning it for names would flag that
  // stripped source as a leak. Refusing the file closes the gap without that
  // noise: one appearing is a build configuration change to review.
  if (file.endsWith(".map")) {
    findings.push({ file: rel, hit: "source map shipped in the client output" });
    continue;
  }

  const content = readFileSync(file, "utf8");

  if (INLINE_SOURCE_MAP.test(content)) {
    findings.push({ file: rel, hit: "inline source map shipped in the client output" });
  }

  for (const name of FORBIDDEN_NAMES) {
    if (content.includes(name)) {
      findings.push({ file: rel, hit: name });
    }
  }
  for (const { label, regex } of FORBIDDEN_PATTERNS) {
    const match = content.match(regex);
    if (match) {
      findings.push({ file: rel, hit: `${label} (${match[0].slice(0, 12)}…)` });
    }
  }
}

if (findings.length > 0) {
  console.error(
    "\n[check-client-bundle] Server-only values found in the client bundle:\n",
  );
  for (const { file, hit } of findings) {
    console.error(`  ${file}\n    → ${hit}`);
  }
  console.error(
    "\nMove the value into `cmsConfig.server`, and read `process.env` inside\n" +
      "that `createServerOnlyFn` callback rather than at module scope.\n" +
      "For a source map, leave `build.sourcemap` off for the client build.\n",
  );
  process.exit(1);
}

console.log(
  `[check-client-bundle] OK — scanned ${files.length} files, no server-only values found.`,
);
