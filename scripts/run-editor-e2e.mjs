// @ts-check
/**
 * One editor end-to-end run against the loopback preview sidecar.
 *
 * The run needs five things standing in the right order — a disposable
 * database, its migrations, a seeded account and product, the sidecar, and a
 * dev server pointed at all of it — and every one of them was a way to get a
 * green run that meant nothing. A dev server started without
 * `CLOUDFLARE_ENV=local_preview_e2e` reads a different D1 binding and reports
 * "User not found" for an account that is certainly there. One started without
 * `MORPH_E2E_STATE_DIR` reads the developer's own store. A relative
 * `--persist-to` splits the migrations and the server across two directories.
 * Each of those cost a debugging session before it cost a test failure, so the
 * sequence lives here rather than in a paragraph someone retypes.
 *
 * Usage:
 *   node scripts/run-editor-e2e.mjs [-- <extra playwright args>]
 *   MORPH_E2E_ASTRO_PARSER=1 node scripts/run-editor-e2e.mjs ...
 *     also runs the `.astro` parser Worker behind Core's ASTRO_PARSER binding
 *     (see `WITH_ASTRO_PARSER`)
 *   MORPH_E2E_SIDECAR_SWAP_FROM=/abs/old/checkout node scripts/run-editor-e2e.mjs -- e2e/x.spec.ts
 *     starts the old checkout's sidecar and lets the spec ask for it to be
 *     replaced by this checkout's, once (see `SIDECAR_SWAP_FROM`)
 *
 * Reads `.env.e2e` for E2E_EMAIL, E2E_PASSWORD and E2E_EDITOR_PATH, and
 * `.dev.vars.local_preview_e2e` for the sidecar origin and token. Neither is
 * printed. The state directory is created fresh and removed on the way out,
 * whether the run passed, failed, or was interrupted.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  queryLifecycleD1,
  verifyPublishedArtifact,
} from "./verify-published-artifact.mjs";
import {
  CLIENT_LANE_SEEDS_FILE,
  CLIENT_LANE_STARTER_VERSION,
  CLIENT_LANE_THEMES_FILE,
  CLIENT_LANE_USES_FILE,
  CLIENT_LANE_VERDICT_SUFFIX,
  allocateSharedClientLaneTheme,
  clientLaneRegisteredThemeIds,
  clientLaneSuiteEnv,
  clientLaneVerdict,
  isClientLaneRun,
  readFixtureFileDigests,
  requiredClientLaneRefusal,
} from "./e2e-client-lane-guard.mjs";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { editorShardArguments } from "./editor-e2e-shards.mjs";
import {
  RECORD_PREVIEW_RUNTIME_VAR,
  WORKER_PREVIEW_RUNTIME_FOR_SPECS_VAR,
  previewRuntimeRefusal,
  readRecordedPreviewRuntime,
  readSpecPreviewRuntime,
  readWorkerPreviewRuntime,
  recordModeSelectionRefusal,
} from "./e2e-preview-runtime-guard.mjs";
import { createSidecarRecorder } from "./sidecar-observe-record.mjs";
import {
  DEFAULT_LOCK_FILE,
  createMachineLock,
  flockAvailable,
} from "./e2e-machine-lock.mjs";
import {
  ownProcessGroupId,
  ownProcessSessionId,
  writeHandoverRecord,
} from "./container-run-handover.mjs";
import {
  INTERRUPT_GRACE_MS,
  armStepDeadline,
  readStepDeadlineMs,
} from "./e2e-step-deadline.mjs";

/** Whether an exit has already been chosen. See `exitAfterFlush` below. */
let exiting = false;
/** The code that exit chose; the step deadline's last resort keeps it. */
let chosenExitCode = null;
const RUNNER_STARTED_AT_UTC = new Date().toISOString();

/**
 * Exits once stdout and stderr have reached the pipe.
 *
 * `process.exit` does not drain a pipe, and in CI both streams are pipes, so a
 * line written immediately before it can be dropped. A zero-length write's
 * callback resolves only after everything queued ahead of it has been flushed.
 *
 * Measured on both streams rather than assumed symmetric: 512 KB plus a marker
 * followed by a bare exit loses the marker on stdout *and* on stderr, and the
 * barrier keeps it on both.
 *
 * Used by every exit, including the transport refusal below, where nothing is
 * queued yet and a bare exit kept its line in five runs out of five. Depending on
 * that would ask each future reader to work out whether anything is in the buffer
 * at their exit — which is the local reasoning this replaces. One `await` costs
 * nothing, and a barrier at one exit is a barrier nobody remembers at the next.
 *
 * The first caller wins and the rest are dropped. Four exits reach here carrying
 * two different codes, so without that rule the code a run exits with is decided
 * by timing: a signal arriving during the flush below — the one place in this
 * file that deliberately waits — would replace the 0 a finished run had already
 * chosen with a 130, and a green run would report itself as interrupted. That
 * window is not hypothetical; it arrived with the barrier above, which is the
 * commit that gave these four exits a shared wait they did not have when each
 * called `process.exit` directly. There is no precedence to derive from the call
 * sites either, so the requirement is only that one of them is settled in
 * advance rather than by whoever writes last.
 *
 * Declared here so all four exits read top-down; hoisting would allow it either
 * way, but a call seven hundred lines above its definition reads like a mistake.
 */
async function exitAfterFlush(code) {
  // A later caller returns without exiting, deliberately: the earlier one is
  // already on its way out and calls `process.exit` itself.
  if (exiting) return;
  exiting = true;
  chosenExitCode = code;
  await Promise.all([
    new Promise((resolve) => process.stdout.write("", () => resolve())),
    new Promise((resolve) => process.stderr.write("", () => resolve())),
  ]);
  process.exit(code);
}

/**
 * Which preview transport this run exercises.
 *
 * `local-sidecar` is the default and the one CI uses: no container, so the
 * suite runs anywhere. `cloudflare-sandbox` runs the same suite against a real
 * Docker container through `CloudflareSandboxVitePreviewServer`, which is the
 * half of the system no test otherwise touches — types, unit tests and config
 * parity cover it, and none of those start a container.
 *
 * The difference is entirely which Wrangler environment serves it.
 * `containers` and `durable_objects` are declared at the top level and are not
 * inherited, so `local_preview_e2e` cannot reach a container and the default
 * environment cannot avoid one. Everything else here follows from that, down to
 * whether a sidecar is started at all.
 *
 * Either way the transport is asserted rather than assumed: the run tells the
 * precondition spec which one to expect, and a fallback fails the run instead
 * of passing quietly under the wrong one.
 */
const TRANSPORT = process.env.MORPH_E2E_TRANSPORT ?? "local-sidecar";
if (TRANSPORT !== "local-sidecar" && TRANSPORT !== "cloudflare-sandbox") {
  console.error(
    `[e2e] MORPH_E2E_TRANSPORT must be "local-sidecar" or "cloudflare-sandbox", not "${TRANSPORT}".`,
  );
  await exitAfterFlush(1);
}
const USES_SIDECAR = TRANSPORT === "local-sidecar";
/** Empty means Wrangler's default environment, the one that has containers. */
const WRANGLER_ENV = USES_SIDECAR ? "local_preview_e2e" : "";
const DEV_PORT = Number(process.env.MORPH_E2E_PORT ?? 3000);
const DEV_ORIGIN = `http://localhost:${DEV_PORT}`;

/**
 * Whether this run also starts the `.astro` parser Workers
 * (packages/astro-parser-worker), one per @astrojs/compiler-rs version, each
 * behind its own Core binding (`ASTRO_PARSER_0_6_0` for 0.6.0): Core reads a
 * Theme only with the parser of its own toolchain's compiler.
 *
 * `local_preview_e2e` declares those bindings (the container transport runs
 * the default environment, which declares no services; there
 * `vite.config.ts` adds them to the run's resolved config through
 * `e2eWorkerConfig`, keyed on this same variable, so the top level that
 * deploys never gains them).
 * The Vite dev server does not
 * run the Worker it names: the binding resolves through Wrangler's dev
 * registry, finds no session and answers HTTP 503, which the client reports
 * as `binding-failed`. Measured both ways (handoff/2026-11-02/
 * m2-pra-binding-check): Core alone refuses, Core beside `wrangler dev` of the
 * parser confirms.
 *
 * Opt-in, `MORPH_E2E_ASTRO_PARSER=1`, rather than every sidecar run: no spec
 * the suite runs today calls the parser, and without it Core refuses the parse
 * fail-closed, so a default run has nothing to gain from a third process and
 * one more way to fail before the first test. A run that needs the parser
 * says so, and then gets it or does not start: the runner waits until every
 * parser is registered and answering, and then until Core itself confirms a
 * parse through every binding, before the suite starts.
 *
 * Both processes share a dev registry of this run's own, in the state
 * directory, so neither can find, or be found by, another session's Workers.
 * A run without the parser leaves the registry as it was.
 */
const ASTRO_PARSER_SETTING = process.env.MORPH_E2E_ASTRO_PARSER ?? "";
if (!["", "0", "1"].includes(ASTRO_PARSER_SETTING)) {
  console.error(
    `[e2e] MORPH_E2E_ASTRO_PARSER must be "1", "0" or unset, not "${ASTRO_PARSER_SETTING}".`,
  );
  await exitAfterFlush(1);
}
const WITH_ASTRO_PARSER = ASTRO_PARSER_SETTING === "1";
/**
 * The first parser's port, clear of 3000 (`pnpm dev`) and the 3417/3418 the
 * E2E dev server uses; the next version's parser takes the next port.
 */
const ASTRO_PARSER_PORT = Number(
  process.env.MORPH_E2E_ASTRO_PARSER_PORT ?? 3419,
);
/** Explicit, so it cannot meet another `wrangler dev`'s default 9229; one up per version too. */
const ASTRO_PARSER_INSPECTOR_PORT = Number(
  process.env.MORPH_E2E_ASTRO_PARSER_INSPECTOR_PORT ?? 9319,
);
/** From this script, not the working directory: tests run the runner elsewhere. */
const ASTRO_PARSER_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "packages",
  "astro-parser-worker",
);
/**
 * One per version, from the package's own configs
 * (`wrangler.compiler-<version>.jsonc`), each Worker named as contract.ts
 * names it (`astroParserWorkerName`, also its file name in the dev
 * registry). Read only by a run that asks for the parser
 * (`WITH_ASTRO_PARSER`), once.
 */
let astroParsersRead = null;
async function astroParsers() {
  if (astroParsersRead) return astroParsersRead;
  const { astroParserWorkerName } = await import(
    pathToFileURL(path.join(ASTRO_PARSER_DIR, "src", "contract.ts")).href
  );
  astroParsersRead = readdirSync(ASTRO_PARSER_DIR)
    .flatMap((name) => {
      const version = /^wrangler\.compiler-(\d+\.\d+\.\d+)\.jsonc$/.exec(name)?.[1];
      return version ? [version] : [];
    })
    .sort((a, b) => {
      const pa = a.split(".").map(Number);
      const pb = b.split(".").map(Number);
      return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
    })
    .map((version, index) => ({
      version,
      config: path.join(ASTRO_PARSER_DIR, `wrangler.compiler-${version}.jsonc`),
      worker: astroParserWorkerName(version),
      port: ASTRO_PARSER_PORT + index,
      inspectorPort: ASTRO_PARSER_INSPECTOR_PORT + index,
    }));
  return astroParsersRead;
}
/** Core's DEV-only hook (src/server/dev/astro-parser-binding-check.ts). */
const ASTRO_PARSER_CHECK_PATH = "/_morph/e2e/astro-parser-binding-check";
/** How long a `binding-failed` from Core is waited out after the parser is up. */
const ASTRO_PARSER_BINDING_GRACE_MS = 15_000;
const SIDECAR_ENV_FILE = ".dev.vars.local_preview_e2e";
/**
 * Sidecar swap mode: an absolute path to another checkout whose sidecar this
 * run starts first, for a spec that has to watch an open preview survive the
 * service behind it being replaced by this checkout's.
 *
 * The swap goes through this runner rather than around it, so the new sidecar
 * is started, tracked by the machine lock, recorded and torn down like every
 * other child. The spec asks by writing `sidecar-swap.request` in the state
 * directory, carrying this run's id and nonce (handed only to this run's
 * Playwright) and a request id of its own; the answer is
 * `sidecar-swap.<request id>.done` or `.failed`, carrying the run id back.
 * One swap per run. A request from another run, for anything but the swap, a
 * second one, or one whose answer is already there, is refused, and a refusal
 * fails the run. The swap has a time limit; the old sidecar's group is empty,
 * its process has exited and its port is free before the new one starts. A
 * swap-mode run in which the suite never asked fails too: an unexercised swap
 * is not a pass.
 *
 * Narrow on purpose: the local-sidecar transport, named spec files and no
 * shard, so CI's runs and their minimum-count floor never meet it; CI never
 * sets it. Unset or empty, nothing here changes.
 */
const SIDECAR_SWAP_FROM = process.env.MORPH_E2E_SIDECAR_SWAP_FROM ?? "";
const SIDECAR_SWAP = SIDECAR_SWAP_FROM !== "";
/** From the request being taken until the new sidecar answers. */
const SIDECAR_SWAP_TIMEOUT_SETTING =
  process.env.MORPH_E2E_SIDECAR_SWAP_TIMEOUT_MS ?? "60000";
// Swap mode off: whatever swap setting the shell still holds is removed
// before any child inherits this environment, so the suite (which reads
// `MORPH_E2E_SIDECAR_SWAP`) sees a run with no swap at all.
if (!SIDECAR_SWAP) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("MORPH_E2E_SIDECAR_SWAP")) delete process.env[key];
  }
}
const SIDECAR_SWAP_MAX_TIMEOUT_MS = 600_000;
const SIDECAR_SWAP_POLL_MS = 200;
const SIDECAR_SWAP_REQUEST = "sidecar-swap.request";
/** Where the setup project stores the signed-in browser state. */
const STORAGE_STATE = "e2e/.auth/user.json";
const READY_TIMEOUT_MS = 120_000;
/**
 * On the container transport the dev server builds the sandbox image before it
 * answers: 25-44 s on most CI machines, and once more than 88 s, which used up
 * the ordinary limit before the server had started.
 */
const CONTAINER_READY_TIMEOUT_MS = 300_000;
/**
 * How long a stopped child gets to actually stop, per signal.
 *
 * `kill` returns as soon as the signal is delivered, so every teardown that
 * trusts it is a teardown that reports success before it has any. The budget is
 * generous because it is only spent when something is already wrong: a Vite dev
 * server that has been asked to stop stops in well under a second, and the wait
 * exists for the case where it does not. Two of these can elapse, since SIGKILL
 * gets the same grace after SIGTERM has run out.
 */
const STOP_TIMEOUT_MS = 10_000;
/**
 * How often a stopping child's group is asked whether it is empty.
 *
 * There is no event for "this process group has no members left", so the only
 * way to know is to ask, and this is the interval between asks. It is spent only
 * while something is still there to wait for: a dev server that stops when asked
 * is measured at 1-2 ms, so a normal teardown does not reach the first poll.
 */
const GROUP_POLL_MS = 50;
/**
 * Fewest tests a whole run may execute before the result is treated as a
 * mistake rather than a pass.
 *
 * Every editor spec skips itself when `E2E_EDITOR_PATH` is unset, which is the
 * documented behaviour and the right one for a developer who has not set the
 * suite up. It also means one bad variable turns the job green with nothing
 * run, and "27 passed" and "0 passed" arrive through the same exit code. This
 * is the same refusal the build guard makes: a vacuum is not a pass.
 *
 * Only applied to a full run. Asking for one spec is a deliberate narrowing,
 * and a floor that failed it would make the script useless for the debugging
 * it exists to support.
 */
const MIN_TESTS_RUN = Number(process.env.MORPH_E2E_MIN_TESTS ?? 20);

/**
 * Where the publish spec leaves what the runner needs to verify it.
 *
 * A named file rather than "the newest build directory". Newest is an implicit
 * signal: a second theme, or an artifact left by the previous run, and the
 * verification silently points at the wrong thing while still passing. This file
 * says which release, which theme and which marker, so the handoff can be
 * checked rather than inferred.
 */
const HANDOFF_FILE = "publish-handoff.json";
/**
 * The port the reconstructed Theme Worker is served on.
 *
 * Taken from `MORPH_LOCAL_THEME_ORIGIN` so the two cannot drift: that is the
 * origin the Worker forwards storefront traffic to in local topology, and
 * serving the artifact anywhere else would be testing a port nothing uses.
 */
const THEME_WORKER_PORT = 8799;

/**
 * This run's own container names, for the container transport.
 *
 * The dev server gets a worker name of this run's own (`morph-e2e-<id>`).
 * miniflare keys a Durable Object namespace `<worker>-<class>` and workerd
 * names a container after it, so every container this run's dev server starts
 * is called `workerd-morph-e2e-<id>-<class>-<object id>`, its proxy likewise.
 * A container with this prefix is this run's and no one else's: a developer's
 * own `pnpm dev` is `workerd-morph-…`, and another run has an id of its own.
 *
 * It replaces a before/after `docker ps` difference, which named whatever
 * appeared during the run — another session's sandbox included — and so could
 * only report, never safely remove.
 */
let containerWorkerName = null;
let containerPrefix = null;

/** Children to stop, newest first, however the run ends. */
const started = [];
/**
 * `storefront.theme.build.timings` lines, as the dev server emits them.
 *
 * Which build plane ran is not persisted anywhere — no migration defines an
 * `isolation` column — so the only place it is observable is this line, which
 * `theme-build.service.ts` emits with the runner's isolation, its duration and
 * the artifact stage measured separately. That is also the sample the container
 * build's cost has to be read from, so one capture answers both questions.
 */
const buildTimings = [];
/**
 * The reporters of a run that names none: the console line, the JSON report
 * (written only when the run ends) and the progress reporter, which appends a
 * line per test boundary to `<report>.progress.jsonl` as it happens. A run
 * stopped before it ends (a step's time limit in CI) leaves the progress file
 * and no JSON report; the progress reporter prints nothing and sets no status.
 */
const DEFAULT_REPORTERS = "line,json,./scripts/e2e-progress-reporter.mjs";
let stateDir = null;
/**
 * This run's own sidecar workspaces, under `.morph-previews/` (gitignored) and
 * removed by the teardown. The sidecar's default is `.morph-previews/` itself,
 * which outlives a run while the database does not: the fixed seed ids give
 * every run the same preview id, so a run met the content snapshot an earlier
 * run left there, under a ticket its fresh database had not reached yet, and
 * every content sync it sent was refused as superseded by that older content.
 * Inside the checkout rather than the temporary directory, because a Theme
 * workspace resolves packages from the directories above it.
 */
let previewWorkspaces = null;
/**
 * The old sidecar's workspaces in swap mode: a root of this run's own under
 * the old checkout's `.morph-previews/`, removed by the teardown like the one
 * above. A sidecar's toolchain is its own checkout's: it links every
 * workspace it serves to the toolchain installed under that checkout
 * (sandbox/toolchains/), so the old sidecar cannot share this checkout's
 * root. Null outside swap mode.
 */
let oldPreviewWorkspaces = null;
/**
 * The machine's one E2E slot (`e2e-machine-lock.mjs`), held from before the
 * port check until teardown is done, so the next run starts on a machine this
 * one has left.
 * @type {ReturnType<typeof createMachineLock> | null}
 */
let machineLock = null;

function log(message) {
  console.log(`[e2e] ${message}`);
}

function parseLateDependencyReoptimization(line) {
  // The startup message is intentionally not one of these two event forms.
  const optimized = /new dependencies optimized:\s*(.*?)\s*$/i.exec(line);
  const reloading = /optimized dependencies changed\.\s*reloading/i.test(line);
  if (!optimized && !reloading) return null;

  const environment = /\((client|ssr)\)/i.exec(line)?.[1]?.toLowerCase() ?? null;
  const dependencies = optimized
    ? optimized[1]
        .split(",")
        .map((dependency) => dependency.trim())
        .filter(Boolean)
    : null;

  return {
    environment,
    dependencies,
    kind: optimized
      ? "dependencies-optimized"
      : "optimized-dependencies-reloading",
  };
}

/**
 * Whether something already listens on a port.
 *
 * Checked before anything starts, because the failure it prevents is the
 * expensive one: a developer's own `pnpm dev` on 3000 would accept the run's
 * requests and answer them from their real database, and the suite would sign
 * in, edit a theme and pass. A busy port has to stop the run, not redirect it.
 */
function portInUse(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(true));
    probe.once("listening", () => probe.close(() => resolve(false)));
    probe.listen(port, "127.0.0.1");
  });
}

/**
 * Whether something listens on `port` at any address the sidecar origin's
 * host names, for the swap's handover: `localhost` is both 127.0.0.1 and
 * ::1, and a listener left on either still answers the origin. An address
 * this machine does not have cannot be listened on, so it is not held.
 */
async function portHeldOn(hostname, port) {
  const addresses =
    hostname === "localhost" ? ["127.0.0.1", "::1"] : [hostname.replace(/^\[|\]$/g, "")];
  for (const address of addresses) {
    const held = await new Promise((resolve) => {
      const probe = createServer();
      probe.once("error", (error) =>
        resolve(
          !["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(
            /** @type {NodeJS.ErrnoException} */ (error).code ?? "",
          ),
        ),
      );
      probe.once("listening", () => probe.close(() => resolve(false)));
      probe.listen(port, address);
    });
    if (held) return true;
  }
  return false;
}

/**
 * `env` is a plain set of additions, matching `start` below. It was once an
 * options bag whose `env` key was merged, and calling it with the additions
 * directly put them where `spawnSync` ignored them: the run stayed green while
 * `E2E_EXPECT_PREVIEW_TRANSPORT` never reached Playwright, so the transport
 * precondition skipped itself and proved nothing. The two functions take the
 * same shape now so that cannot be got wrong in one of them.
 */
function run(command, args, env = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited with ${result.status}`,
    );
  }
}

/**
 * `run`, for a command that runs while `start` has children piping output here.
 *
 * `spawnSync` holds this process's event loop until the command exits, so the
 * `data` handlers `start` attaches cannot run in the meantime. Nothing drains the
 * dev server's stdout and the socket fills. Node would queue further writes in
 * memory, but this dev server's stdout is blocking: it spawns the container
 * build with inherited stdio, libuv clears O_NONBLOCK on a child's fds 0-2, and
 * that flag lives on the open file description both processes share. So the
 * dev server stops inside a `console.log`, and with it Vite, the Worker and the
 * preview proxy. Measured on a real run: the dev server's
 * main thread blocked in `sock_alloc_send_pskb` with 131 KB queued, 174
 * connections waiting to be accepted on its port, and every request from the
 * suite hanging — including Vite's own `/@vite/client`.
 *
 * Same contract as `run` otherwise: inherited stdio, the same env shape, and the
 * same error for a non-zero exit. Spawned detached and listed in `started`, so a
 * signal that tears the run down stops this group too instead of leaving a suite
 * running against a stopped dev server — which `spawnSync` never had to handle,
 * because the signal handler could not run until the suite had ended.
 */
async function runWhileServing(name, command, args, env = {}) {
  const child = spawn(command, args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
    detached: true,
  });
  machineLock?.track(child.pid);
  const result = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code));
    // A command that could not be started at all has no `exit`. `spawnSync`
    // reports it as a null status, and so does this.
    child.once("error", () => resolve(null));
  });
  const entry = { name, child, exited: result };
  started.unshift(entry);
  const status = await result;
  // Gone once it has exited, so a finished run does not "stop" it again and
  // print a line about a process that ended minutes ago.
  const index = started.indexOf(entry);
  if (index >= 0) started.splice(index, 1);
  if (status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${status}`);
  }
}

/** `cwd` is for the sidecar swap only; every other child inherits this one's. */
function start(name, command, args, env, onLine, cwd) {
  const child = spawn(command, args, {
    ...(cwd === undefined ? {} : { cwd }),
    // Piped only when someone is reading. A dev server's output is what a
    // developer watches when a run goes wrong, so it is echoed either way; the
    // pipe exists because one line of it is evidence this run has to assert on.
    stdio: ["ignore", onLine ? "pipe" : "inherit", onLine ? "pipe" : "inherit"],
    env: { ...process.env, ...env },
    // Its own process group, so `cleanUp` can signal the whole tree and not just
    // its root. What holds the port is never this process: the dev server runs
    // behind a shell and `npx`, and what keeps it alive is its grandchildren.
    // Signalling only the root reaches a shell that is already waiting on
    // someone else, which is how a run that passed in 3.6 minutes came to leave
    // seven orphans for the CI runner to terminate by hand.
    //
    // The cost is that this process no longer receives a Ctrl-C aimed at the
    // terminal's foreground group. That is already handled: the handler at the
    // bottom of this file catches the signal itself and stops the groups
    // explicitly, which is the same path a normal run takes.
    detached: true,
  });
  // Should this runner die without tearing down, the lock's holder stops
  // this group before letting the next run in.
  machineLock?.track(child.pid);
  if (onLine) {
    for (const [streamName, stream] of [
      ["stdout", child.stdout],
      ["stderr", child.stderr],
    ]) {
      let pending = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        process.stdout.write(chunk);
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        // The last element is whatever arrived without a newline yet; holding it
        // back is what keeps a JSON line from being parsed in halves.
        pending = lines.pop() ?? "";
        for (const line of lines) onLine(line, streamName);
      });
      // A last line without a newline is still a line: a process that dies
      // mid-write leaves exactly that.
      stream.on("end", () => {
        if (pending) onLine(pending, streamName);
        pending = "";
      });
    }
  }
  // Resolved when the process is actually gone. `kill` reports that a signal was
  // sent, not that it was obeyed, so this is the only thing that can tell
  // `cleanUp` the wait is over — and the only way "stopped" can be logged after
  // the process it names has stopped.
  //
  // `exit` rather than `close`, deliberately: `close` waits for every stdio
  // stream to end, and a stream held open by a grandchild is the very case this
  // is here to survive. Waiting on it would turn a successful stop into a
  // timeout.
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      if (!child.stopping && code !== 0) {
        console.error(`[e2e] ${name} exited early (code ${code}, ${signal}).`);
      }
      resolve();
    });
  });
  started.unshift({ name, child, exited });
  return child;
}

async function waitForOk(url, label, timeoutMs = READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      // Any answer proves the process is serving. The sidecar has no health
      // route and replies 404, which is as good a sign of life as a 200.
      if (response.status > 0) return;
    } catch {
      /* Not listening yet. */
    }
    if (Date.now() > deadline) {
      throw new Error(`${label} did not answer within ${timeoutMs}ms.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** This run's container ids, or null when Docker cannot be asked. */
function ownContainers() {
  const result = spawnSync(
    "docker",
    ["ps", "-aq", "--filter", `name=^${containerPrefix}`],
    { encoding: "utf8" },
  );
  if (result.status !== 0 || typeof result.stdout !== "string") return null;
  return result.stdout.split(/\s+/).filter(Boolean);
}

/**
 * Removes this run's containers, after its dev server has stopped, and says
 * whether Docker then reports none left.
 *
 * Every container run used to leave a `…-proxy` container behind: workerd's
 * containers outlive the dev server that started them. Ten accumulated in one
 * session, after which the load average reached 57 and every run stalled in
 * `openEditor` at "preview frame". They were only reported, because the old
 * before/after difference could not tell whose they were. The name prefix can,
 * so they are removed — this run's, and nothing else.
 *
 * False when Docker cannot be asked or they will not go: teardown then leaves
 * the slot to the lock's guardian, which keeps it until they are gone, rather
 * than letting the next run in beside them.
 */
async function removeOwnContainers() {
  if (!containerPrefix) return true;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const ids = ownContainers();
    if (ids === null) break;
    if (ids.length === 0) {
      log(
        attempt === 0
          ? `this run left no containers (${containerPrefix}*)`
          : `removed this run's containers (${containerPrefix}*)`,
      );
      return true;
    }
    spawnSync("docker", ["rm", "-f", ...ids], { encoding: "utf8" });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  log(
    `could not confirm this run's containers (${containerPrefix}*) are gone`,
  );
  return false;
}

/**
 * Signals a child's whole process group, which is the only handle on the tree.
 *
 * Negative pid addresses the group rather than the process, and it is why
 * `start` spawns detached. The direct child is a shell or `npx` that has handed
 * off to the real server, so it can be gone while the port is still held; the
 * group is what survives.
 *
 * Throwing here is not an option: this runs on the failure path too, and a
 * teardown that throws replaces the error it was called to clean up after with
 * one of its own. A group with nothing left in it is the ordinary case for the
 * sweep below, not an anomaly.
 */
function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    /* Already gone. */
  }
}

/**
 * Whether anything is left in the child's group.
 *
 * Signal 0 performs the existence and permission checks and delivers nothing, so
 * this asks the question instead of assuming the answer. `ESRCH` is the only
 * reply that means empty; anything else — including a permission error — is
 * treated as "still there", because the cost of the two mistakes is not
 * symmetric: one extra SIGKILL to a group that has nothing in it is caught and
 * ignored, and one missed process holds the port for the next run.
 */
function groupAlive(child) {
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

/**
 * Waits for the child's group to empty, and says whether it did.
 *
 * Polled rather than awaited, because "this process group has no members left"
 * is not an event anything reports. Signal 0 is the only way to ask, and the
 * interval only elapses while something is still there to wait for.
 */
async function groupEmpties(child, ms) {
  const deadline = Date.now() + ms;
  while (groupAlive(child) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
  }
  return !groupAlive(child);
}

/**
 * Stops one child and everything it started, and does not return until the group
 * is empty.
 *
 * The wait is on the group rather than on the process, because those are
 * different claims and only the second one means the port is free. `sh` and
 * `npx` sit between this script and the dev server, and the dev server starts
 * `workerd` and `esbuild`; any of them can outlive the process this script
 * spawned. The old version logged `stopped ${name}` on the line after `kill`
 * returned, which is the line the CI log contradicts: the suite passed, the job
 * sat until its own thirty-minute timeout, and the runner then terminated
 * `sh`, two `node`s, two `esbuild`s and `workerd` by hand.
 */
async function stop({ name, child, exited }) {
  child.stopping = true;
  signalGroup(child, "SIGTERM");
  // The child's own exit is the fast path: it is event-driven, so the ordinary
  // case — a dev server that stops when asked — costs no polling at all.
  await settlesWithin(exited, STOP_TIMEOUT_MS);
  // What it does not establish is that the group is empty, which is the part
  // that matters and the part with no event to listen for.
  if (await groupEmpties(child, STOP_TIMEOUT_MS)) {
    log(`stopped ${name}`);
    return true;
  }
  signalGroup(child, "SIGKILL");
  // Waited for too, and not because SIGKILL can fail — it cannot be caught or
  // ignored. Delivery is not teardown. Measured against a leaf that ignored
  // SIGTERM, the group took a further 12 ms to run down, and the listening
  // socket is released somewhere inside that. Returning at the signal would hand
  // whatever runs next a port this run had already killed.
  if (await groupEmpties(child, STOP_TIMEOUT_MS)) {
    log(`stopped ${name} (SIGKILL after ${STOP_TIMEOUT_MS} ms)`);
    return true;
  }
  log(`could not stop ${name}; something may still be running`);
  return false;
}

/** Resolves `true` if `promise` settles within `ms`, `false` if it does not. */
function settlesWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void promise.then(() => {
      // Cleared rather than left to fire: a pending timer is a live handle, and
      // a live handle is what makes a finished run fail to end.
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** The one teardown, once it has started. See `cleanUp`. */
let teardown = null;
// A signal may start teardown before the suite's finally block runs.
let sidecarSwap = null;

/** Files the teardown copies out of the state directory before removing it. */
const keptAfterTeardown = [];

/** A dev server line kept in `preview-start.log` (see where it is written). */
const PREVIEW_START_RECORD_LINE =
  /"scope":"storefront\.preview\.start"|\[preview-observe\] (?:start|fail-closed|failure-diagnostics) \{/;

/**
 * Stops everything this run started, once, however the run ends.
 *
 * Memoised rather than guarded by a boolean, and the difference is the point: a
 * boolean would make the second caller *skip* the teardown and carry on as
 * though it had happened, while sharing the promise makes it *wait* for the
 * teardown the first caller began. A double Ctrl-C arrives here twice — both
 * signals are handled by the same callback and nothing serialises them — and
 * that is the case this is for.
 *
 * What it replaces was not a leak. Two concurrent calls each ran `stop` for
 * every child, which measured as each `stopped <name>` line printed twice for a
 * single process, plus a second round of container bookkeeping. The outcome was
 * still correct — both invocations do the same idempotent work, and the first to
 * finish implies the group is already empty — so the cost was duplicated work
 * and duplicated evidence, not a surviving process. `stopped` is the line this
 * whole file exists to make trustworthy, so printing it twice for one child is
 * not cosmetic.
 */
function cleanUp() {
  teardown ??= runTeardown();
  return teardown;
}

async function runTeardown() {
  const handoverPath = process.env.MORPH_E2E_HANDOVER_RECORD
    ? path.resolve(process.env.MORPH_E2E_HANDOVER_RECORD)
    : null;
  const runArgs = process.argv.slice(2).filter((arg) => arg !== "--");
  const spec =
    runArgs.find((arg) => arg.endsWith(".spec.ts")) ??
    (runArgs.join(" ") || "(full suite)");
  const stateDirAtTeardown = stateDir;
  const childIdentities = started.map(({ name, child }) => ({
    name,
    pid: child.pid ?? null,
    // Every child is spawned detached, making its pid the process-group id.
    pgid: child.pid ?? null,
  }));
  const lockPath = process.env.MORPH_E2E_LOCK_FILE ?? DEFAULT_LOCK_FILE;
  const lockWasAcquired = machineLock !== null;
  const invocationId = randomUUID();
  const runnerIdentity = {
    pid: process.pid,
    pgid: ownProcessGroupId(),
    sid: ownProcessSessionId(),
    startedAtUtc: RUNNER_STARTED_AT_UTC,
  };
  const stopResults = new Map();
  let stoppedAll = false;
  let containersAttempted = false;
  let containersGone = false;
  let stateDirRemoved = false;
  let lockReleaseCompleted = false;
  let identityRecordedBeforeTeardown = false;
  let cleanupError = null;
  let recordWriteError = null;

  const makeRecord = (phase) => ({
    schemaVersion: 1,
    invocationId,
    spec,
    phase,
    identityRecordedBeforeTeardown,
    runner: runnerIdentity,
    children: childIdentities.map((child) => ({
      ...child,
      stopped: stopResults.get(child.pid) === true,
    })),
    stateDir: {
      path: stateDirAtTeardown,
      removed: stateDirRemoved,
    },
    containers: {
      prefix: containerPrefix,
      cleanupAttempted: containersAttempted,
      gone: containersGone,
    },
    machineLock: {
      path: lockPath,
      acquired: lockWasAcquired,
      releaseCompleted: lockReleaseCompleted,
    },
    writtenAtUtc: new Date().toISOString(),
  });

  const writeRecord = async (phase) => {
    if (!handoverPath) return true;
    try {
      await writeHandoverRecord(handoverPath, makeRecord(phase));
      return true;
    } catch (error) {
      recordWriteError = error;
      log(
        `could not write container handover record: ${error instanceof Error ? error.message : error}`,
      );
      return false;
    }
  };

  if (handoverPath) {
    identityRecordedBeforeTeardown = true;
    identityRecordedBeforeTeardown = await writeRecord("identity-recorded");
  }
  try {
    // Signalled together and awaited together. The children are independent, so
    // stopping them in sequence would make each one wait out the others' budgets.
    const stops = await Promise.allSettled(
      started.map(async (entry) => ({
        pid: entry.child.pid ?? null,
        stopped: await stop(entry),
      })),
    );
    stoppedAll = stops.every(
      (result) =>
        result.status === "fulfilled" && result.value.stopped === true,
    );
    for (const result of stops) {
      if (result.status === "fulfilled") {
        stopResults.set(result.value.pid, result.value.stopped);
      }
    }
    // The swap can still be writing a refusal after the old process exits.
    // Drain that writer before removing its state directory.
    await sidecarSwap?.close();
    started.length = 0;

    // After the children are gone, so a container a stopping dev server was about
    // to release is not counted as leaked.
    containersAttempted = containerPrefix !== null;
    containersGone = await removeOwnContainers();

    // After the children are gone, so the sidecar's exit is in its record, and
    // before the state directory goes with the originals.
    for (const { from, to } of keptAfterTeardown.splice(0)) {
      try {
        await mkdir(path.dirname(to), { recursive: true });
        await copyFile(from, to);
        log(`kept ${to}`);
      } catch (error) {
        log(`could not keep ${to}: ${error instanceof Error ? error.message : error}`);
      }
    }

    // Only once every child has stopped, so nothing is still writing in it; and
    // only this run's directory: anything else in `.morph-previews/` is not this
    // run's. A directory that could not be removed is reported and left, and the
    // rest of the teardown still runs. In swap mode the old checkout's root is
    // treated the same way.
    for (const workspaces of [previewWorkspaces, oldPreviewWorkspaces]) {
      if (!workspaces) continue;
      if (!stoppedAll) {
        log(`kept ${workspaces}: a process this run started may still be using it`);
      } else {
        try {
          await rm(workspaces, { recursive: true, force: true });
          log(`removed ${workspaces}`);
        } catch (error) {
          log(
            `could not remove ${workspaces}: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
    }
    previewWorkspaces = null;
    oldPreviewWorkspaces = null;
    if (stateDirAtTeardown) {
      await rm(stateDirAtTeardown, { recursive: true, force: true });
      stateDirRemoved = true;
      log(`removed ${stateDirAtTeardown}`);
      stateDir = null;
    }
  } catch (error) {
    cleanupError = error;
    log(
      `container run teardown failed: ${error instanceof Error ? error.message : error}`,
    );
  } finally {
    // Last: the slot is free only after this run has left the machine. If any
    // process group or container may remain, let the existing guardian retain it.
    if (machineLock) {
      try {
        const handOver = !containersGone || !stoppedAll;
        await machineLock.release({ handOver });
        lockReleaseCompleted = !handOver;
        log(
          handOver
            ? "left the machine's E2E slot to the lock's guardian, which keeps it until this run's resources are gone"
            : "released the machine's E2E slot",
        );
        machineLock = null;
      } catch (error) {
        cleanupError ??= error;
        log(
          `could not release the machine's E2E slot: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    const complete =
      identityRecordedBeforeTeardown &&
      runnerIdentity.pgid !== null &&
      runnerIdentity.sid !== null &&
      runnerIdentity.pid === runnerIdentity.pgid &&
      runnerIdentity.pid === runnerIdentity.sid &&
      childIdentities.every((child) => Number.isSafeInteger(child.pid) && child.pid > 1) &&
      stoppedAll &&
      containersGone &&
      stateDirRemoved &&
      lockWasAcquired &&
      lockReleaseCompleted &&
      !cleanupError;
    if (handoverPath) {
      const wroteFinalRecord = await writeRecord(
        complete ? "teardown-complete" : "teardown-incomplete",
      );
      if (!wroteFinalRecord) recordWriteError ??= new Error("final handover record write failed");
    }
  }

  if (cleanupError) throw cleanupError;
  const handoverComplete =
    identityRecordedBeforeTeardown &&
    runnerIdentity.pgid !== null &&
    runnerIdentity.sid !== null &&
    runnerIdentity.pid === runnerIdentity.pgid &&
    runnerIdentity.pid === runnerIdentity.sid &&
    childIdentities.every((child) => Number.isSafeInteger(child.pid) && child.pid > 1) &&
    stoppedAll &&
    containersGone &&
    stateDirRemoved &&
    lockWasAcquired &&
    lockReleaseCompleted &&
    recordWriteError === null;
  return { handoverComplete };
}

/**
 * How many tests actually executed, as distinct from how many were collected.
 *
 * Counted from Playwright's own JSON report rather than from its console
 * output, which is a rendering and changes with the reporter.
 */
async function testsRun(reportPath) {
  let report;
  try {
    report = JSON.parse(await readFile(reportPath, "utf8"));
  } catch {
    throw new Error(
      `UNREADABLE_REPORT: Playwright wrote no JSON report at ${reportPath}, so the number of tests that ran cannot be checked.`,
    );
  }
  let ran = 0;
  const visit = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        for (const result of test.results ?? []) {
          if (result.status && result.status !== "skipped") ran += 1;
        }
      }
    }
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const suite of report.suites ?? []) visit(suite);
  return ran;
}

/**
 * The subset of dotenv the pre-flight needs: `KEY=value`, `export KEY=value`,
 * comments and blanks skipped, surrounding quotes dropped.
 *
 * Deliberately not `process.loadEnvFile`, which would put a credential into
 * this process to find out whether it is there.
 */
function parseEnvFile(contents) {
  const values = {};
  for (const line of contents.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(
      line,
    );
    if (!match) continue;
    const [, key, rawValue] = match;
    values[key] = rawValue
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2")
      .trim();
  }
  return values;
}

/**
 * The part of publishing that the browser cannot see.
 *
 * Runs only when the publish spec left a handoff, so a filtered run that never
 * published is not failed for not having published. What it establishes, and
 * what it deliberately does not:
 *
 * - The pointer moved. Read straight from D1, not inferred from the artifact
 *   rendering — the CAS on `active_release_id` is a fact worth asserting on its
 *   own rather than as a by-product of a successful fetch.
 * - The artifact is whole. Every file the build's own manifest declares is
 *   present, the right length and hashes to the recorded digest.
 * - The artifact runs, and what it renders contains this run's marker.
 *
 * - That activation *caused* a Worker to serve it is NOT established here, and
 *   cannot be locally: activation sends nothing in this topology. The artifact is
 *   started by this harness, which is the operator's step standing in for a
 *   deployment. Only the credentialed deployer exercises that edge.
 */
/**
 * The uploaded image, as the served storefront answers for it: the status,
 * the type it is sent as, and every byte.
 */
async function verifyServedImage(origin, image) {
  const response = await fetch(`${origin}${image.urlPath}`, {
    redirect: "manual",
  });
  if (response.status !== 200) {
    throw new Error(
      `IMAGE_NOT_SERVED: ${image.urlPath} answered ${response.status}.`,
    );
  }
  const contentType = (response.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== image.mimeType) {
    throw new Error(
      `IMAGE_WRONG_TYPE: ${image.urlPath} is served as "${contentType}", uploaded as ${image.mimeType}.`,
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (bytes.byteLength !== image.sizeBytes || digest !== image.sha256) {
    throw new Error(
      `IMAGE_BYTES_CHANGED: ${image.urlPath} served ${bytes.byteLength} bytes hashing to ${digest}; the upload was ${image.sizeBytes} bytes hashing to ${image.sha256}.`,
    );
  }
  log(
    `the published image is served intact: ${image.urlPath}, ${contentType}, ${bytes.byteLength} bytes`,
  );
}

async function verifyPublishedRelease() {
  const handoffPath = path.join(stateDir, HANDOFF_FILE);
  if (!existsSync(handoffPath)) {
    log("no publish handoff — skipping artifact verification");
    return;
  }

  log("verifying the published release against D1 and R2");
  const verified = await verifyPublishedArtifact({
    handoffPath,
    persistTo: stateDir,
    outDir: path.join(stateDir, "artifact"),
  });
  log(
    `release ${verified.releaseId} → build ${verified.buildId}, ${verified.fileCount} artifact files intact`,
  );

  // Which plane compiled it. Asserted from the build service's own timings line
  // because no column records it, and asserted at all because a local build
  // reported as a container one would answer the container's cost question with
  // the wrong number.
  const timing = buildTimings.at(-1);
  if (!timing) {
    throw new Error(
      "NO_BUILD_TIMINGS: the dev server never emitted a storefront.theme.build.timings line, so which plane ran and what it cost are both unknown — while a release was published from a build that must have run.",
    );
  }
  if (timing.runner?.isolation !== "sandbox-container") {
    throw new Error(
      `WRONG_BUILD_PLANE: the build ran on "${timing.runner?.isolation}". A publish slice that compiles in-process proves nothing about the container.`,
    );
  }
  log(
    `container build: runner ${timing.runner.durationMs}ms, artifact stage ${timing.artifactMs}ms, total ${timing.totalMs}ms`,
  );

  // Guarded like the dev server's port, and for the same reason. Something else
  // on 8799 would either refuse the start with a message about wrangler, or —
  // worse — answer the fetch below, and an unrelated process serving a page
  // without the marker reads as "the artifact does not render this run's edit".
  if (await portInUse(THEME_WORKER_PORT)) {
    throw new Error(
      `THEME_WORKER_PORT_IN_USE: something already listens on ${THEME_WORKER_PORT}, which is where MORPH_LOCAL_THEME_ORIGIN points. Stop it: a reply from the wrong process would be read as a failure of the published artifact.`,
    );
  }

  log(`serving the reconstructed artifact on ${THEME_WORKER_PORT}`);
  start("theme worker", "npx", [
    "wrangler",
    "dev",
    "--config",
    verified.workerConfig,
    "--port",
    String(THEME_WORKER_PORT),
    "--ip",
    "127.0.0.1",
  ]);
  const origin = `http://127.0.0.1:${THEME_WORKER_PORT}`;
  await waitForOk(origin, "the reconstructed theme worker");

  const response = await fetch(origin, { redirect: "follow" });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `ARTIFACT_DID_NOT_SERVE: ${origin} answered ${response.status}. The published artifact is intact but does not run.`,
    );
  }
  if (body.trim().length === 0) {
    throw new Error(
      `ARTIFACT_SERVED_NOTHING: ${origin} answered ${response.status} with an empty body.`,
    );
  }
  log(
    `the published artifact runs: ${response.status}, ${body.length} bytes from revision ${verified.sourceRevisionId}`,
  );

  if (!verified.image) {
    throw new Error(
      "NO_IMAGE_IN_HANDOFF: the spec published without uploading its image, so nothing here says a binary file reached the storefront.",
    );
  }
  await verifyServedImage(origin, verified.image);
}

/**
 * Starts the `.astro` parser with `wrangler dev` in a dev registry of this
 * run's own, and returns once it is registered there and answering. Returns
 * the environment the dev server needs to find it. See `WITH_ASTRO_PARSER`.
 *
 * Listed in `started` like every other child, so the one teardown stops it on
 * success, failure and signals; the registry goes with the state directory.
 * Its output is echoed and written to `astro-parser.log`, copied beside the
 * report the way the sidecar's record is.
 */
async function startAstroParser(report) {
  const registry = path.join(stateDir, "dev-registry");
  await mkdir(registry, { recursive: true });
  const registryEnv = {
    WRANGLER_REGISTRY_PATH: registry,
    MINIFLARE_REGISTRY_PATH: registry,
  };
  const parserLog = path.join(stateDir, "astro-parser.log");
  await writeFile(parserLog, "");
  if (process.env.MORPH_E2E_REPORT_PATH) {
    keptAfterTeardown.push({
      from: parserLog,
      to: `${report}.astro-parser.log`,
    });
  }
  const parsersToRun = await astroParsers();
  if (parsersToRun.length === 0) {
    throw new Error(
      `ASTRO_PARSER_NOT_FOUND: ${ASTRO_PARSER_DIR} has no wrangler.compiler-<version>.jsonc.`,
    );
  }
  const running = parsersToRun.map((parser) => {
    const args = [
      "wrangler",
      "dev",
      "--config",
      parser.config,
      "--port",
      String(parser.port),
      "--ip",
      "127.0.0.1",
      "--inspector-port",
      String(parser.inspectorPort),
      // One directory per parser: two `wrangler dev` started together on one
      // persist directory lock each other's SQLite (SQLITE_BUSY, one exits).
      // The parsers keep no state; the registry stays shared.
      "--persist-to",
      path.join(stateDir, `astro-parser-${parser.version}`),
      "--show-interactive-dev-session=false",
    ];
    log(
      `starting the .astro parser for compiler-rs ${parser.version} on ${parser.port}, dev registry ${registry}`,
    );
    return {
      ...parser,
      child: start(
        `astro parser ${parser.version}`,
        "npx",
        args,
        registryEnv,
        (line, stream) =>
          appendFileSync(parserLog, `[${parser.version} ${stream}] ${line}\n`),
      ),
    };
  });
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (const parser of running) {
    const origin = `http://127.0.0.1:${parser.port}`;
    for (;;) {
      if (parser.child.exitCode !== null || parser.child.signalCode !== null) {
        throw new Error(
          `ASTRO_PARSER_EXITED: the .astro parser for compiler-rs ${parser.version} exited before it was ready (code ${parser.child.exitCode}, signal ${parser.child.signalCode}). Its output is above.`,
        );
      }
      if (existsSync(path.join(registry, parser.worker))) {
        const answered = await fetch(origin, { redirect: "manual" }).then(
          (response) => response.status > 0,
          () => false,
        );
        if (answered) break;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `ASTRO_PARSER_NOT_READY: the .astro parser for compiler-rs ${parser.version} was not registered and answering within ${READY_TIMEOUT_MS}ms.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    log(
      `.astro parser ready on ${origin}, registered as ${parser.worker} (compiler-rs ${parser.version})`,
    );
  }
  return registryEnv;
}

/**
 * Asks Core, through its DEV-only hook, to parse a fixed source over each of
 * its real parser bindings, and refuses the run unless every answer is
 * confirmed, from its own compiler.
 * That the parser answers on its own port says nothing about whether Core
 * reaches it; this is the check that does. The answer is kept beside the
 * report.
 */
async function confirmAstroParserBinding(report) {
  const url = `${DEV_ORIGIN}${ASTRO_PARSER_CHECK_PATH}`;
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let graceUntil = 0;
  for (;;) {
    let status = 0;
    let body = "";
    try {
      const response = await fetch(url, { redirect: "manual" });
      status = response.status;
      body = await response.text();
    } catch {
      /* Not answering yet. */
    }
    if (status === 200) {
      const parsers = JSON.parse(body).parsers ?? [];
      const byVersion = new Map(parsers.map((entry) => [entry.compiler, entry]));
      const pending = (await astroParsers()).map(({ version }) => ({
        version,
        entry: byVersion.get(version),
      })).filter(({ entry }) => entry?.outcome?.status !== "confirmed");
      if (pending.length === 0) {
        await writeFile(`${report}.astro-parser-check.json`, body);
        for (const { compiler, bindingName, outcome } of parsers) {
          log(
            `Core confirmed a parse through ${bindingName} (compiler ${outcome.result?.compiler}, expected ${compiler})`,
          );
        }
        return;
      }
      // Only a binding Core could not reach yet is waited out, and briefly:
      // the parsers are up, so anything else is the answer.
      graceUntil ||= Date.now() + ASTRO_PARSER_BINDING_GRACE_MS;
      const first = pending[0];
      const outcome = first.entry?.outcome;
      if (
        !first.entry ||
        pending.some(({ entry }) => entry?.outcome?.code !== "binding-failed") ||
        Date.now() > graceUntil
      ) {
        throw new Error(
          first.entry
            ? `ASTRO_PARSER_UNREACHABLE: Core's ${ASTRO_PARSER_CHECK_PATH} answered for compiler-rs ${first.version} ${outcome?.status} ${outcome?.code} (${outcome?.reason}): ${outcome?.detail}`
            : `ASTRO_PARSER_UNREACHABLE: Core's ${ASTRO_PARSER_CHECK_PATH} has no parser for compiler-rs ${first.version}.`,
        );
      }
    } else if (status > 0 && status < 500) {
      throw new Error(
        `ASTRO_PARSER_CHECK_REFUSED: Core's ${ASTRO_PARSER_CHECK_PATH} answered HTTP ${status}; a 404 means this dev server binds no .astro parser.`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `ASTRO_PARSER_UNREACHABLE: Core's ${ASTRO_PARSER_CHECK_PATH} gave no answer within ${READY_TIMEOUT_MS}ms (last HTTP ${status}).`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

/**
 * A sidecar's record files, kept beside the report. `tag` is "" for the first
 * sidecar, which keeps the names it always had, and "-2" for the one a swap
 * starts.
 */
function sidecarRecord(report, tag, secrets) {
  // Written in the state directory while the run lasts, because Playwright
  // empties its output directory when it starts, and that is where the
  // report usually is. The teardown copies both beside the report, so CI
  // uploads them with it, pass or fail.
  const logFile = path.join(stateDir, `sidecar${tag}.log`);
  const processFile = path.join(stateDir, `sidecar${tag}-process.json`);
  // Only when the report lives outside the state directory: a copy into it
  // would be removed with it.
  if (process.env.MORPH_E2E_REPORT_PATH) {
    keptAfterTeardown.push(
      { from: logFile, to: `${report}.sidecar${tag}.log` },
      { from: processFile, to: `${report}.sidecar${tag}-process.json` },
    );
  }
  return createSidecarRecorder({ logFile, processFile, secrets });
}

/**
 * Starts a sidecar through `start`, like every other child. `cwd` is set only
 * by the swap; it also makes the env file path absolute, so a sidecar started
 * in another checkout reads this checkout's origin and token.
 */
function launchSidecar(recorder, name, cwd, workspaces = previewWorkspaces) {
  const sidecar = start(
    name,
    "node",
    [
      `--env-file-if-exists=${cwd === undefined ? SIDECAR_ENV_FILE : path.resolve(SIDECAR_ENV_FILE)}`,
      "scripts/theme-preview-sidecar.mjs",
    ],
    {
      MORPH_LOCAL_PREVIEW_SIDECAR_OBSERVE: "1",
      MORPH_LOCAL_PREVIEW_WORKSPACES_ROOT: workspaces,
    },
    (line, stream) => recorder.line(line, stream),
    cwd,
  );
  recorder.started(sidecar.pid);
  sidecar.on("exit", (code, signal) => {
    recorder.exited(code, signal, sidecar.stopping);
    log(
      `${name} pid ${sidecar.pid} exited (code ${code}, signal ${signal}${
        sidecar.stopping ? ", stopped by this runner" : ", not stopped by this runner"
      })`,
    );
  });
  return sidecar;
}

/**
 * Checks a swap-mode run before anything is started or waited for, and returns
 * what the swap needs. See `SIDECAR_SWAP_FROM`.
 */
async function checkSidecarSwap(extra) {
  /** @type {(reason: string, detail: string) => never} */
  const refuse = (reason, detail) => {
    throw new Error(`SIDECAR_SWAP_REFUSED: ${reason}: ${detail}`);
  };
  if (!USES_SIDECAR) {
    refuse("TRANSPORT", `the swap replaces the local sidecar, and this run's transport is ${TRANSPORT}.`);
  }
  if (extra.some((argument) => argument.startsWith("--shard"))) {
    refuse("SHARD", "a shard is a CI suite with a minimum-count floor; name the spec files instead.");
  }
  if (!extra.some((argument) => /\.spec\.ts(?::\d+)*$/.test(argument))) {
    refuse("NO_SPEC", "name the spec files that ask for the swap; a whole suite is never run in swap mode.");
  }
  if (
    !/^[1-9]\d*$/.test(SIDECAR_SWAP_TIMEOUT_SETTING) ||
    Number(SIDECAR_SWAP_TIMEOUT_SETTING) > SIDECAR_SWAP_MAX_TIMEOUT_MS
  ) {
    refuse(
      "TIMEOUT_SETTING",
      `MORPH_E2E_SIDECAR_SWAP_TIMEOUT_MS must be a whole number of milliseconds from 1 to ${SIDECAR_SWAP_MAX_TIMEOUT_MS}, not "${SIDECAR_SWAP_TIMEOUT_SETTING}".`,
    );
  }
  if (!path.isAbsolute(SIDECAR_SWAP_FROM)) {
    refuse("NOT_ABSOLUTE", `MORPH_E2E_SIDECAR_SWAP_FROM must be an absolute path, not "${SIDECAR_SWAP_FROM}".`);
  }
  let from = "";
  try {
    from = await realpath(SIDECAR_SWAP_FROM);
    if (!(await lstat(from)).isDirectory()) throw new Error("not a directory");
  } catch {
    refuse("NOT_A_DIRECTORY", `${SIDECAR_SWAP_FROM} is not a directory.`);
  }
  if (from === (await realpath(process.cwd()))) {
    refuse("SAME_CHECKOUT", `${SIDECAR_SWAP_FROM} is this checkout; the old sidecar has to come from another one.`);
  }
  if (!existsSync(path.join(from, "scripts", "theme-preview-sidecar.mjs"))) {
    refuse("NO_SIDECAR", `${from} has no scripts/theme-preview-sidecar.mjs.`);
  }
  const modules = await lstat(path.join(from, "node_modules")).catch(() => null);
  if (modules?.isSymbolicLink()) {
    refuse("NODE_MODULES_SYMLINK", `${from}/node_modules is a symlink; the old checkout needs an install of its own.`);
  }
  if (!modules?.isDirectory()) {
    refuse("NODE_MODULES_MISSING", `${from} has no node_modules directory.`);
  }
  // Each sidecar lays out workspaces under its own checkout and a Theme
  // workspace resolves packages from the directories above it, so the same
  // Theme is served by the same packages before and after the swap only if
  // the two checkouts install the same ones.
  for (const file of ["package.json", "pnpm-lock.yaml"]) {
    const [ours, theirs] = await Promise.all(
      [file, path.join(from, file)].map((name) => readFile(name).catch(() => null)),
    );
    if (!ours || !theirs || !ours.equals(theirs)) {
      refuse("MANIFEST_DIFFERS", `${file} is missing or differs between ${from} and this checkout.`);
    }
  }
  const origin = existsSync(SIDECAR_ENV_FILE)
    ? parseEnvFile(await readFile(SIDECAR_ENV_FILE, "utf8"))
        .MORPH_LOCAL_THEME_PREVIEW_ORIGIN ?? ""
    : "";
  let url = null;
  try {
    url = new URL(origin);
  } catch {
    /* Refused below. */
  }
  if (
    !url ||
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.port === ""
  ) {
    refuse(
      "ORIGIN",
      `${SIDECAR_ENV_FILE} must set MORPH_LOCAL_THEME_PREVIEW_ORIGIN to a loopback http origin with a port, so the handover can be checked on it.`,
    );
  }
  return {
    from,
    origin: url.origin,
    hostname: url.hostname,
    port: Number(url.port),
    timeoutMs: Number(SIDECAR_SWAP_TIMEOUT_SETTING),
  };
}

/**
 * Serves the one sidecar swap a swap-mode run may ask for, while the suite
 * runs. See `SIDECAR_SWAP_FROM`.
 *
 * `close` stops taking requests and waits for one in progress, which is
 * bounded by the time limit; it never throws, so a failing suite's own error
 * is the one the run ends on. `verify` then fails a run whose swap failed or
 * never happened.
 */
function openSidecarSwap({ swap, report, secrets, oldSidecar }) {
  const runId = randomUUID();
  const nonce = randomUUID();
  const failures = [];
  let current = oldSidecar;
  let swapStarted = false;
  let swapped = false;
  let closed = false;
  let taken = 0;
  let inflight = null;
  const file = (name) => path.join(stateDir ?? "", name);
  const cancelled = () => closed || teardown !== null;

  async function answer(requestId, kind, body) {
    if (!stateDir || teardown !== null) return;
    const name = `sidecar-swap.${requestId}.${kind}`;
    try {
      // Whole or not at all: the spec never reads half an answer.
      await writeFile(file(`${name}.tmp`), `${JSON.stringify({ runId, requestId, ...body })}\n`);
      await rename(file(`${name}.tmp`), file(name));
    } catch (error) {
      log(`could not answer sidecar swap ${requestId}: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Records a refusal or failure; answers it when the request can be addressed. */
  async function refuse(requestId, reason, detail = "", { answerable = true } = {}) {
    failures.push(`${requestId ?? "(no request id)"} ${reason}${detail ? ` (${detail})` : ""}`);
    console.error(
      `[e2e] sidecar swap failed: ${requestId ?? "(no request id)"} ${reason}${detail ? `: ${detail}` : ""}`,
    );
    if (requestId && answerable) await answer(requestId, "failed", { reason, detail });
  }

  async function performSwap(requestId) {
    const deadline = Date.now() + swap.timeoutMs;
    const remaining = () => Math.max(0, deadline - Date.now());
    const oldEntry = started.find((entry) => entry.child === current);
    if (!oldEntry) return refuse(requestId, "CANCELLED", "the old sidecar is no longer this run's to stop");
    const oldPid = oldEntry.child.pid;
    log(`sidecar swap ${requestId}: stopping the old sidecar (pid ${oldPid}, ${swap.from})`);
    // The runner's own stop: the whole group, SIGKILL after the grace, and
    // true only once the group is empty.
    let stopped = false;
    const stopping = stop(oldEntry).then((ok) => {
      stopped = ok;
    });
    if (!(await settlesWithin(stopping, remaining()))) {
      return refuse(requestId, "TIMEOUT", "the old sidecar had not stopped");
    }
    if (!stopped) return refuse(requestId, "OLD_SIDECAR_DID_NOT_STOP");
    if (!(await settlesWithin(oldEntry.exited, remaining()))) {
      return refuse(requestId, "TIMEOUT", "the old sidecar's exit was not reported");
    }
    const stoppedAt = Date.now();
    // Only now that it is gone: until here, a teardown still stops it.
    const index = started.indexOf(oldEntry);
    if (index >= 0) started.splice(index, 1);
    if (await portHeldOn(swap.hostname, swap.port)) {
      return refuse(requestId, "PORT_NOT_RELEASED", `something still listens on ${swap.hostname}:${swap.port}`);
    }
    const portFreeAt = Date.now();
    // Checked and started in one synchronous step, so a teardown that has
    // begun can never miss a sidecar started after it took its list.
    if (cancelled()) return refuse(requestId, "CANCELLED", "the run is ending");
    if (remaining() === 0) return refuse(requestId, "TIMEOUT", "no time left to start the new sidecar");
    const recorder = sidecarRecord(report, "-2", secrets);
    const child = launchSidecar(recorder, "sidecar-2", process.cwd());
    current = child;
    log(`sidecar swap ${requestId}: started the new sidecar (pid ${child.pid}, ${process.cwd()})`);
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return refuse(requestId, "NEW_SIDECAR_EXITED", `code ${child.exitCode}, signal ${child.signalCode}`);
      }
      // Ready only once the new sidecar has said itself that it listens (the
      // line its record notes) and the origin answers while it is still
      // running: an answer alone could come from something else.
      const answered =
        recorder.record.listeningAt !== null &&
        (await fetch(swap.origin, {
          redirect: "manual",
          signal: AbortSignal.timeout(Math.max(1, Math.min(1_000, remaining()))),
        }).then(
          (response) => response.status > 0,
          () => false,
        )) &&
        child.exitCode === null &&
        child.signalCode === null;
      if (answered) break;
      if (remaining() === 0) return refuse(requestId, "TIMEOUT", "the new sidecar did not say it listens and answer");
      if (cancelled()) return refuse(requestId, "CANCELLED", "the run is ending");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const readyAt = Date.now();
    swapped = true;
    await answer(requestId, "done", {
      oldPid,
      newPid: child.pid,
      oldCwd: swap.from,
      newCwd: process.cwd(),
      stoppedAt,
      portFreeAt,
      readyAt,
    });
    log(`sidecar swap ${requestId} done: pid ${oldPid} stopped, pid ${child.pid} answering on ${swap.origin}`);
  }

  async function handle(takenPath) {
    let request = null;
    try {
      request = JSON.parse(await readFile(takenPath, "utf8"));
    } catch {
      /* Refused below. */
    }
    const requestId =
      typeof request?.requestId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(request.requestId)
        ? request.requestId
        : null;
    if (!requestId) return refuse(null, "MALFORMED", "a request needs a requestId of letters, digits, - and _");
    if (
      existsSync(file(`sidecar-swap.${requestId}.done`)) ||
      existsSync(file(`sidecar-swap.${requestId}.failed`))
    ) {
      // Not this run's answer, and not overwritten either: the spec may
      // already have read it.
      return refuse(requestId, "RESULT_PREEXISTS", "an answer this runner did not write is already there", {
        answerable: false,
      });
    }
    const keys = Object.keys(request).sort().join(",");
    if (keys !== "action,nonce,requestId,runId" || request.action !== "swap-sidecar") {
      return refuse(requestId, "OUT_OF_SCOPE", "the only request is { action: \"swap-sidecar\", runId, nonce, requestId }");
    }
    if (request.runId !== runId || request.nonce !== nonce) {
      return refuse(requestId, "RUN_MISMATCH", "the request is not from this run");
    }
    if (swapStarted) return refuse(requestId, "DUPLICATE", "one swap per run");
    swapStarted = true;
    return performSwap(requestId);
  }

  async function poll() {
    if (cancelled() || !stateDir) return;
    const requestPath = file(SIDECAR_SWAP_REQUEST);
    if (!existsSync(requestPath)) return;
    // Renamed before it is read, so each request is taken exactly once.
    const takenPath = file(`${SIDECAR_SWAP_REQUEST}.taken-${taken + 1}`);
    try {
      await rename(requestPath, takenPath);
    } catch {
      return;
    }
    taken += 1;
    await handle(takenPath);
  }

  const timer = setInterval(() => {
    if (inflight) return;
    inflight = poll()
      .catch((error) =>
        refuse(null, "INTERNAL", error instanceof Error ? error.message : String(error)),
      )
      .finally(() => {
        inflight = null;
      });
  }, SIDECAR_SWAP_POLL_MS);
  timer.unref();
  log(`sidecar swap mode: run ${runId}, old sidecar from ${swap.from}, time limit ${swap.timeoutMs} ms`);

  return {
    suiteEnv: {
      MORPH_E2E_SIDECAR_SWAP: "1",
      MORPH_E2E_RUN_ID: runId,
      MORPH_E2E_SIDECAR_SWAP_NONCE: nonce,
      MORPH_E2E_SIDECAR_SWAP_TIMEOUT_MS: String(swap.timeoutMs),
    },
    async close() {
      if (closed) return inflight;
      closed = true;
      clearInterval(timer);
      await inflight;
      if (stateDir && existsSync(file(SIDECAR_SWAP_REQUEST))) {
        await refuse(null, "UNTAKEN_REQUEST", "a request arrived after the suite ended");
      }
    },
    verify() {
      if (failures.length > 0) {
        throw new Error(`SIDECAR_SWAP_FAILED: ${failures.join("; ")}`);
      }
      if (!swapped) {
        throw new Error(
          "SIDECAR_SWAP_NOT_REQUESTED: the run was started in swap mode and the suite never asked for the swap, so nothing here exercised it.",
        );
      }
    },
  };
}

/**
 * After the suite on the client lane: reads every Theme the lane seeded (the
 * slots, the shared slot, each throwaway) again, and every Theme the run
 * previewed (its preview tickets), keeps the verdict beside the report
 * whatever it says (with the evidence itself, so the acceptance job checks
 * it again instead of trusting `ok`), and refuses the run unless it passes.
 *
 * @param {ReturnType<typeof readFixtureFileDigests>} expected
 * @param {string | undefined} workerValue
 * @param {string} report
 * @param {string} sharedText the shared slot's allocation, as the specs got it
 */
async function verifyClientLane(expected, workerValue, report, sharedText) {
  const read = async (/** @type {string} */ name) => {
    const file = path.join(stateDir, name);
    return existsSync(file) ? await readFile(file, "utf8") : undefined;
  };
  const themesText = await read(CLIENT_LANE_THEMES_FILE);
  const usesText = await read(CLIENT_LANE_USES_FILE);
  const seedsText = await read(CLIENT_LANE_SEEDS_FILE);
  const afterSuite = clientLaneRegisteredThemeIds(themesText, seedsText).map(
    (themeId) => {
      const rows = queryLifecycleD1(
        stateDir,
        `SELECT storefront_id, preview_runtime, deleted_at,
                json_extract(metadata, '$.starterTemplateVersion') AS starter_version
         FROM storefront_themes WHERE id = ?1`,
        themeId,
      );
      return {
        themeId,
        rows: rows.length,
        storefrontId: rows[0]?.storefront_id ?? null,
        previewRuntime: rows[0]?.preview_runtime ?? null,
        starterTemplateVersion: rows[0]?.starter_version ?? null,
        deletedAt: rows[0]?.deleted_at ?? null,
      };
    },
  );
  // Every preview start takes a ticket for its Theme, so these are the
  // Themes the run previewed, however a spec reached them. Unreadable (no
  // database at all) is left undefined, which the verdict refuses.
  /** @type {{ storefrontId: unknown, themeId: unknown }[] | undefined} */
  let previewed;
  try {
    previewed = queryLifecycleD1(
      stateDir,
      `SELECT DISTINCT storefront_id, theme_id
       FROM storefront_theme_preview_content_tickets
       ORDER BY storefront_id, theme_id`,
    ).map((row) => ({ storefrontId: row.storefront_id, themeId: row.theme_id }));
  } catch (error) {
    log(
      `client lane: the run's preview tickets could not be read: ${error instanceof Error ? error.message : error}`,
    );
    previewed = undefined;
  }
  const verdict = clientLaneVerdict({
    themesText,
    usesText,
    seedsText,
    sharedText,
    afterSuite,
    previewed,
    workerValue,
    expected,
  });
  await writeFile(
    `${report}${CLIENT_LANE_VERDICT_SUFFIX}`,
    `${JSON.stringify(verdict, null, 2)}\n`,
    "utf8",
  );
  if (!verdict.ok) throw new Error(verdict.refusal ?? "CLIENT_LANE_UNVERIFIED");
  const used = (usesText ?? "").split("\n").filter((line) => line.trim()).length;
  log(
    `client lane verified: ${afterSuite.length} Starter ${CLIENT_LANE_STARTER_VERSION} Themes seeded (slots, the shared slot and throwaways), all still recording no runtime and served the client-only preview; ${previewed?.length ?? 0} Theme(s) previewed, every one of them seeded; ${used} slot use(s) by specs`,
  );
}

async function main() {
  const passed = process.argv.slice(2);
  const extra = passed[0] === "--" ? passed.slice(1) : passed;
  const selection = editorShardArguments(extra);
  // Before anything is started or waited for. See `SIDECAR_SWAP_FROM`.
  const swap = SIDECAR_SWAP ? await checkSidecarSwap(extra) : null;
  if (USES_SIDECAR && !existsSync(SIDECAR_ENV_FILE)) {
    throw new Error(
      `MISSING_SIDECAR_ENV: ${SIDECAR_ENV_FILE} holds MORPH_LOCAL_THEME_PREVIEW_ORIGIN and MORPH_LOCAL_THEME_PREVIEW_TOKEN, which the Worker and the sidecar must agree on.`,
    );
  }
  if (!existsSync(".env.e2e")) {
    throw new Error(
      "MISSING_E2E_ENV: .env.e2e holds E2E_EMAIL, E2E_PASSWORD and E2E_EDITOR_PATH. It is gitignored; create it before running.",
    );
  }
  // Playwright loads this file itself; the seed is a separate process that
  // needs the same two values, and it has to hash the very password the suite
  // will sign in with.
  process.loadEnvFile(".env.e2e");
  // Inherited, this would quietly send a container run to a named environment
  // that has no containers — and the transport precondition would then fail
  // for a reason that looks nothing like its cause.
  if (!USES_SIDECAR && process.env.CLOUDFLARE_ENV) {
    throw new Error(
      `CLOUDFLARE_ENV_SET: the container transport needs Wrangler's default environment, but CLOUDFLARE_ENV is "${process.env.CLOUDFLARE_ENV}" in this shell. Unset it and run again.`,
    );
  }
  // Refused on the condition the deployer actually tests, not on a flag.
  //
  // `createServerThemeWorkerDeployer` picks the operator-managed deployer — the
  // one that uploads nothing — only when `MORPH_LOCAL_THEME_ORIGIN` is set AND
  // both Cloudflare credentials are absent AND the environment is not
  // production. Let a token reach the Worker's env and it falls through to
  // `SandboxWranglerThemeWorkerDeployer`, which runs wrangler and deploys for
  // real. Publishing is atomic here — `publishTemplate` moves
  // `active_release_id` before anything is sent to the Worker — so there is no
  // half-step to stop at once that has happened.
  //
  // So the credentials are what gates this run, and they are checked where they
  // would arrive from: the shell, and the `.dev.vars` files Wrangler loads into
  // the Worker's bindings. `E2E_ALLOW_PUBLISH` gated the old spec and could not
  // have caught this: the flag is read in the test process, and the deployer
  // choice is made in the Worker from values the flag knows nothing about.
  const credentialSources = [
    ["the shell", { ...process.env }],
    ...(await Promise.all(
      [".dev.vars", ".dev.vars.local", `.dev.vars.${WRANGLER_ENV}`]
        .filter((file) => file !== ".dev.vars." && existsSync(file))
        .map(async (file) => [
          file,
          parseEnvFile(await readFile(file, "utf8")),
        ]),
    )),
  ];
  const credentialsFound = credentialSources.flatMap(([source, values]) =>
    ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]
      .filter((key) => (values[key] ?? "").trim() !== "")
      .map((key) => `${key} in ${source}`),
  );
  if (credentialsFound.length > 0) {
    throw new Error(
      `CLOUDFLARE_CREDENTIALS_PRESENT: ${credentialsFound.join(", ")}. This run publishes, and publishing is atomic — the pointer moves and the release is deployed by whichever deployer the Worker composes. With a credential in scope that is the real one, which uploads to Cloudflare. Remove it from the environment this run loads, or run the suite without the publish slice.`,
    );
  }

  // The Worker and the specs read the Live Preview runtime from two different
  // settings; a run where they disagree is evidence for neither runtime. The
  // credentials above are checked across every file that might hold one, which
  // is the safe reading for a secret; the runtime is read the way Wrangler
  // actually builds the Worker's bindings, because the question here is what
  // the Worker will serve. See `e2e-preview-runtime-guard.mjs`.
  const workerRuntime = await readWorkerPreviewRuntime({
    cloudflareEnv: WRANGLER_ENV,
  });
  const specRuntime = readSpecPreviewRuntime(process.env);
  // Record mode (`MORPH_E2E_RECORD_PREVIEW_RUNTIME`, never in CI): the run's
  // Themes record a runtime the Worker serves ahead of its default. Accepted
  // here only for spec files whose every previewed Theme goes through the
  // record helper, which then verifies each Theme's stored record and resolved
  // runtime before its preview is read; see `RECORD_MODE_SPECS`.
  const recordRuntime = readRecordedPreviewRuntime(process.env);
  const runtimeRefusal =
    previewRuntimeRefusal(workerRuntime, specRuntime, recordRuntime) ??
    (recordRuntime ? recordModeSelectionRefusal(extra) : null) ??
    requiredClientLaneRefusal(
      process.env,
      specRuntime,
      recordRuntime,
      USES_SIDECAR,
    );
  if (runtimeRefusal) throw new Error(runtimeRefusal);
  // The client lane (the six editor shards): its migrated specs open
  // dedicated Starter 31 Themes, seeded by auth.setup before any editor opens
  // (scripts/e2e-client-lane-guard.mjs). Read before anything starts, so a
  // checkout without the fixture is refused rather than run unchecked.
  //
  // On the lane `E2E_EDITOR_PATH` is not the storefront's own default Theme,
  // which from Starter 32 records the full Start preview: the shared slot is
  // a Theme of its own, its ids allocated here, before Playwright loads any
  // spec (several read the path at module scope), and seeded by auth.setup
  // before the transport check opens it.
  const clientLane = isClientLaneRun(specRuntime, recordRuntime, USES_SIDECAR)
    ? {
        expected: readFixtureFileDigests(),
        shared: allocateSharedClientLaneTheme(
          process.env.E2E_EDITOR_PATH,
          randomUUID,
        ),
      }
    : null;
  if (clientLane) {
    log(
      `client lane: dedicated Starter ${CLIENT_LANE_STARTER_VERSION} Themes, the shared one (E2E_EDITOR_PATH ${clientLane.shared.editorPath}) and every throwaway are seeded before use and must still record no runtime after the suite`,
    );
  }
  if (recordRuntime) {
    process.env[WORKER_PREVIEW_RUNTIME_FOR_SPECS_VAR] = workerRuntime.value ?? "";
    log(
      `record mode: Themes record "${recordRuntime.value}" and specs expect "${specRuntime.runtime}", accepted over the Worker's ${workerRuntime.runtime} default only because ${RECORD_PREVIEW_RUNTIME_VAR} is declared; each Theme's stored record and resolved runtime are verified before its preview is read`,
    );
  }
  const shellWorkerRuntime = process.env.MORPH_THEME_PREVIEW_RUNTIME;
  if (
    shellWorkerRuntime !== undefined &&
    shellWorkerRuntime !== workerRuntime.value
  ) {
    log(
      `note: MORPH_THEME_PREVIEW_RUNTIME="${shellWorkerRuntime}" in the shell does not reach the Worker: Wrangler passes the shell on only when no .dev.vars file exists and CLOUDFLARE_INCLUDE_PROCESS_ENV is set`,
    );
  }
  log(
    `preview runtime ${workerRuntime.runtime}: Worker ${workerRuntime.value === undefined ? "default" : `"${workerRuntime.value}"`} (${workerRuntime.source}), specs ${specRuntime.value === undefined ? "default" : `"${specRuntime.value}"`}`,
  );

  // After every check that needs nothing shared, so a run that is refused
  // anyway does not wait for a slot first; before the port check, which would
  // otherwise refuse a run because the one ahead of it is still using it.
  if (process.env.MORPH_E2E_LOCK === "0") {
    log("machine lock off (MORPH_E2E_LOCK=0): this run may overlap another");
  } else if (!flockAvailable()) {
    log("machine lock unavailable (no flock on this system): this run may overlap another");
  } else {
    machineLock = createMachineLock({
      lockFile: process.env.MORPH_E2E_LOCK_FILE ?? DEFAULT_LOCK_FILE,
      log,
      args: process.argv.slice(2).join(" ") || "(full suite)",
    });
    await machineLock.acquire();
    log("holding the machine's E2E slot");
  }

  if (await portInUse(DEV_PORT)) {
    throw new Error(
      `PORT_IN_USE: something already listens on ${DEV_PORT}. Stop it first, or set MORPH_E2E_PORT to run beside it — a run that attached to a developer's own dev server would exercise their database and still pass.`,
    );
  }
  if (WITH_ASTRO_PARSER) {
    const parsersToRun = await astroParsers();
    for (const port of parsersToRun.flatMap((parser) => [
      parser.port,
      parser.inspectorPort,
    ])) {
      if (await portInUse(port)) {
        throw new Error(
          `ASTRO_PARSER_PORT_IN_USE: something already listens on ${port}. Stop it, or set MORPH_E2E_ASTRO_PARSER_PORT and MORPH_E2E_ASTRO_PARSER_INSPECTOR_PORT to the first of ${parsersToRun.length} free ports each.`,
        );
      }
    }
  }

  stateDir = await mkdtemp(path.join(tmpdir(), "morph-e2e-"));
  log(`state directory ${stateDir}`);
  log(`transport ${TRANSPORT}`);

  // A stored session is worth nothing to this run and can cost it the suite.
  // The setup project reuses one to avoid the sign-in rate limit, which is the
  // right trade against a database that has been there a while — but this
  // database is minutes old and so is its rate limiter, so there is nothing to
  // conserve. Worse, Better Auth caches a session in the cookie itself for five
  // minutes (`cookieCache`), so a cookie from a run that just finished
  // authenticates without a database lookup even though the new database holds
  // no session at all. The check passes, the suite starts, and the cache
  // expires partway through — which is the failure that first looked like the
  // editor losing its session at test five.
  await rm(STORAGE_STATE, { force: true });

  log("applying migrations");
  run("npx", [
    "wrangler",
    "d1",
    "migrations",
    "apply",
    "DATABASE",
    "--local",
    ...(WRANGLER_ENV ? ["--env", WRANGLER_ENV] : []),
    "--persist-to",
    stateDir,
  ]);

  log("seeding the account and one published product");
  // A fresh actor gives each Sandbox run its own preview DO identity.
  if (!USES_SIDECAR) process.env.MORPH_E2E_USER_ID = randomUUID();
  run("node", [
    "scripts/seed-e2e.mjs",
    "--persist-to",
    stateDir,
    "--env",
    WRANGLER_ENV,
  ]);
  // `--env ""` is deliberate above: the seed reads an empty value as "the
  // default environment" and drops the flag, which is not something `--env`
  // can express to Wrangler directly.

  // Before the sidecar starts: its record is kept beside the report.
  const report = process.env.MORPH_E2E_REPORT_PATH
    ? path.resolve(process.env.MORPH_E2E_REPORT_PATH)
    : path.join(stateDir, "playwright-report.json");
  await mkdir(path.dirname(report), { recursive: true });

  /** The sidecar a swap replaces; null without one. */
  let firstSidecar = null;
  const sidecarSecrets = [];
  if (USES_SIDECAR) {
    log("starting the preview sidecar");
    sidecarSecrets.push(
      parseEnvFile(await readFile(SIDECAR_ENV_FILE, "utf8"))
        .MORPH_LOCAL_THEME_PREVIEW_TOKEN,
      process.env.E2E_PASSWORD,
    );
    const sidecarRecorder = sidecarRecord(report, "", sidecarSecrets);
    await mkdir(".morph-previews", { recursive: true });
    previewWorkspaces = await mkdtemp(path.resolve(".morph-previews", "e2e-run-"));
    log(`sidecar workspaces in ${previewWorkspaces}`);
    if (swap) {
      // Otherwise the handover check below could be answered by whatever
      // already held the port.
      if (await portHeldOn(swap.hostname, swap.port)) {
        throw new Error(
          `SIDECAR_SWAP_PORT_IN_USE: something already listens on ${swap.hostname}:${swap.port}, the sidecar origin's port. Stop it first.`,
        );
      }
      // Its own root under its own checkout. See `oldPreviewWorkspaces`.
      await mkdir(path.join(swap.from, ".morph-previews"), { recursive: true });
      oldPreviewWorkspaces = await mkdtemp(
        path.join(swap.from, ".morph-previews", "e2e-run-"),
      );
      log(`old sidecar workspaces in ${oldPreviewWorkspaces}`);
      log(`starting the old sidecar from ${swap.from}`);
    }
    firstSidecar = launchSidecar(
      sidecarRecorder,
      "sidecar",
      swap?.from,
      swap ? oldPreviewWorkspaces : previewWorkspaces,
    );
    if (swap) await waitForOk(swap.origin, "the old sidecar");
  } else {
    // Nothing to start: the Worker reaches a container through its own binding,
    // and Docker has to be running for that binding to resolve.
    log("no sidecar — the preview comes from a container");
  }

  // Before anything can start a container: every one this run's dev server
  // starts carries this prefix (see `containerPrefix`).
  if (!USES_SIDECAR) {
    containerWorkerName = `morph-e2e-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    containerPrefix = `workerd-${containerWorkerName}-`;
    machineLock?.trackContainers(containerPrefix);
    log(`this run's containers are named ${containerPrefix}*`);
  }

  // Before the dev server, which reads the registry as it starts.
  const astroParserEnv = WITH_ASTRO_PARSER
    ? await startAstroParser(report)
    : {};

  const lateDependencyReoptimizations = [];
  let suiteStarted = false;

  // The dev server's Live Preview start record: the `storefront.preview.start`
  // failure lines and the `[preview-observe]` start, fail-closed and
  // failure-diagnostics lines. Echoed as before; also kept in the state
  // directory, where a container spec reads the failure a start answered
  // with (its answer carries only a reference), and beside the report so CI
  // uploads it. Nothing else of the dev server's output is kept.
  const previewStartLog = path.join(stateDir, "preview-start.log");
  await writeFile(previewStartLog, "");
  if (process.env.MORPH_E2E_REPORT_PATH) {
    keptAfterTeardown.push({
      from: previewStartLog,
      to: `${report}.preview-start.log`,
    });
  }

  log(`starting the dev server on ${DEV_PORT}`);
  start(
    "dev server",
    "npx",
    ["vite", "dev", "--port", String(DEV_PORT), "--host", "127.0.0.1"],
    {
      // Unset, not empty: an empty `CLOUDFLARE_ENV` is still a named environment
      // as far as the plugin is concerned.
      ...(WRANGLER_ENV ? { CLOUDFLARE_ENV: WRANGLER_ENV } : {}),
      MORPH_E2E_STATE_DIR: stateDir,
      ...(containerWorkerName
        ? { MORPH_E2E_WORKER_NAME: containerWorkerName }
        : {}),
      ...astroParserEnv,
    },
    (line) => {
      if (PREVIEW_START_RECORD_LINE.test(line)) {
        try {
          appendFileSync(previewStartLog, `${line}\n`);
        } catch {
          // Evidence only: a line not kept must not stop the output being read.
        }
      }
      if (suiteStarted) {
        const event = parseLateDependencyReoptimization(line);
        if (event) {
          const recorded = {
            timestamp: new Date().toISOString(),
            ...event,
            // The CLI selection names the requested suite, not the active test:
            // Playwright may run setup and transport specs first. This runner
            // has no reliable live-test signal, so do not guess.
            spec: "unknown",
          };
          lateDependencyReoptimizations.push(recorded);
          log(`late-reoptimize ${JSON.stringify(recorded)}`);
        }
      }
      if (!line.includes("storefront.theme.build.timings")) return;
      // The line is JSON inside whatever the dev server wraps around it, so the
      // object is taken from the first brace rather than by parsing the line.
      const start = line.indexOf("{");
      if (start < 0) return;
      try {
        buildTimings.push(JSON.parse(line.slice(start)));
      } catch {
        /* A line split across chunks by something other than a newline. */
      }
    },
  );
  await waitForOk(
    DEV_ORIGIN,
    "the dev server",
    USES_SIDECAR ? READY_TIMEOUT_MS : CONTAINER_READY_TIMEOUT_MS,
  );
  log("dev server ready");
  if (WITH_ASTRO_PARSER) await confirmAstroParserBinding(report);

  // A leading `--` is dropped rather than forwarded. The usage above offers it,
  // and Playwright reads it as end-of-options — so `-- e2e/editor.spec.ts -g x`
  // silently ran the whole suite instead of one test, with the filter accepted
  // and ignored. Both spellings work now.
  // Playwright owns its JSON schema and contents. Keep these runner diagnostics
  // in a sibling artifact instead of modifying Playwright's report in place.
  const lateReoptimizationReport = `${report}.late-dependency-reoptimizations.json`;
  const reporting = extra.some((argument) => argument.startsWith("--reporter"))
    ? []
    : [`--reporter=${DEFAULT_REPORTERS}`];
  log(`running playwright${extra.length ? ` (${extra.join(" ")})` : ""}`);
  const suite = ["playwright", "test", "--project=editor"];
  suite.push(...reporting, ...selection);
  // This existing log is the runner's boundary: dependency messages from Vite
  // before Playwright is launched are startup work and are not late events.
  suiteStarted = true;
  sidecarSwap = swap
    ? openSidecarSwap({
        swap,
        report,
        secrets: sidecarSecrets,
        oldSidecar: firstSidecar,
      })
    : null;
  try {
    await runWhileServing("playwright", "npx", suite, {
      ...(sidecarSwap ? sidecarSwap.suiteEnv : {}),
      ...(clientLane ? clientLaneSuiteEnv(stateDir, clientLane.shared) : {}),
      // Asserted as a precondition, so a run that silently fell back to the
      // container transport fails instead of passing for the wrong reason.
      E2E_EXPECT_PREVIEW_TRANSPORT: TRANSPORT,
      MORPH_E2E_STATE_DIR: stateDir,
      PLAYWRIGHT_JSON_OUTPUT_NAME: report,
      MORPH_E2E_PROGRESS_FILE: `${report}.progress.jsonl`,
      MORPH_E2E_HANDOFF: path.join(stateDir, HANDOFF_FILE),
      // Without this the port guard's own escape hatch does not work: the script
      // would move the dev server to `MORPH_E2E_PORT` and leave the suite calling
      // the default origin, which is whatever is already listening on 3000 — the
      // developer's own server, which is the thing the guard exists to avoid.
      E2E_BASE_URL: DEV_ORIGIN,
    });
  } finally {
    suiteStarted = false;
    // Never throws: a failing suite's own error is the one the run ends on.
    await sidecarSwap?.close();
    try {
      await writeFile(
        lateReoptimizationReport,
        `${JSON.stringify(
          { lateDependencyReoptimizations },
          null,
          2,
        )}\n`,
        "utf8",
      );
    } catch (error) {
      // Recording is observational. A diagnostics artifact failure must not
      // change the Playwright result or this runner's exit status.
      console.error(
        `[e2e] could not write late dependency report: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  sidecarSwap?.verify();

  if (clientLane) {
    await verifyClientLane(
      clientLane.expected,
      workerRuntime.value,
      report,
      JSON.stringify(clientLane.shared),
    );
  }

  await verifyPublishedRelease();

  // A shard is still a suite, not a focused diagnostic run. Passing --shard
  // must not disable the protection against an all-skipped green job.
  const shard =
    extra.length === 1 && /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(extra[0]);
  if ((extra.length === 0 || shard) && reporting.length > 0) {
    const ran = await testsRun(report);
    const minimum = shard
      ? Math.max(3, Math.ceil(MIN_TESTS_RUN / Number(shard[2])))
      : MIN_TESTS_RUN;
    if (ran < minimum) {
      throw new Error(
        `TOO_FEW_TESTS_RAN: ${ran} test(s) executed, expected at least ${minimum}. Playwright reported success, but a suite that skipped itself passes the same way one that ran does. Check that .env.e2e still carries E2E_EDITOR_PATH, E2E_EMAIL and E2E_PASSWORD.`,
      );
    }
    log(`${ran} tests executed`);
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    void cleanUp().then(
      () => exitAfterFlush(130),
      (error) => {
        console.error(
          `[e2e] teardown after signal failed: ${error instanceof Error ? error.message : error}`,
        );
        return exitAfterFlush(130);
      },
    );
  });
}

// Set only where the platform's own step limit cannot signal this process: a
// job with `container:` (see scripts/e2e-step-deadline.mjs). Read before
// `main`, so a value that is set but unusable fails the run at once.
const stepDeadlineMs = readStepDeadlineMs(process.env);
if (stepDeadlineMs !== null) {
  armStepDeadline({
    // From this process's start, which is the step's within a node boot.
    afterMs: Math.max(0, stepDeadlineMs - process.uptime() * 1000),
    log,
    // Ctrl-C's interrupt, to the suite's whole group: Playwright stops its
    // workers, its reporters finish and the JSON report is written. Nothing is
    // signalled when the suite is not running; the hang is elsewhere then.
    interrupt: async () => {
      const suite = started.find(({ name }) => name === "playwright");
      if (!suite) return;
      signalGroup(suite.child, "SIGINT");
      await groupEmpties(suite.child, INTERRUPT_GRACE_MS);
    },
    // The same teardown and exit a failed run takes. When the interrupted
    // suite already sent `main` there, both wait on the one teardown and the
    // first exit wins.
    finish: async () => {
      await cleanUp().catch((error) => {
        console.error(
          `[e2e] teardown after the step deadline failed: ${error instanceof Error ? error.message : error}`,
        );
      });
      await exitAfterFlush(1);
    },
    // The teardown itself hung: kill what is left and end, without waiting.
    force: () => {
      for (const { child } of started) signalGroup(child, "SIGKILL");
      process.exit(chosenExitCode ?? 1);
    },
  });
}

main()
  .then(async () => {
    const teardownResult = await cleanUp();
    if (
      process.env.MORPH_E2E_HANDOVER_RECORD &&
      !teardownResult.handoverComplete
    ) {
      throw new Error(
        "E2E_RUNNER_HANDOVER_INCOMPLETE: this run cannot authorize a following container invocation.",
      );
    }
    log("passed");
    // Success used to fall off the end of the event loop and wait for the last
    // handle to close. That is how a green run became a thirty-minute job: the
    // suite passed in 3.6 minutes, the last handle was an orphaned dev server,
    // and nothing ended the process until the job's own `timeout-minutes` did.
    // Failure already exits explicitly, one branch below; success does now too.
    //
    // Through the barrier, for the line above.
    await exitAfterFlush(0);
  })
  .catch(async (error) => {
    console.error(`[e2e] ${error instanceof Error ? error.message : error}`);
    await cleanUp().catch((cleanupError) => {
      console.error(
        `[e2e] teardown failed: ${cleanupError instanceof Error ? cleanupError.message : cleanupError}`,
      );
    });
    // The same barrier, and the exit where a dropped line costs most: this is the
    // only one that says what went wrong. `await cleanUp()` above gave it time to
    // drain by accident rather than by design — a normal teardown returns in 1 ms.
    await exitAfterFlush(1);
  });
