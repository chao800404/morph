import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHECK_DEPENDENCIES,
  CONTAINER_STAGE3_CHECKS,
  SANDBOX_PRERENDER_SMOKE_CHECK,
  VALIDATE_CHECK,
  VALIDATION_CHECKS,
  VALIDATION_TEST_CHECK,
  VITEST_SHARD_CHECKS,
} from "./ci-required-checks.mjs";
import {
  VITEST_SHARD_COUNT,
  vitestReportAttempt,
} from "./check-vitest-shards.mjs";
import {
  jobBlock,
  jobCheckNames,
  jobKeys,
  withoutComments,
} from "./ci-workflow.mjs";
import {
  STEP_DEADLINE_ALLOWANCE_MS,
  STEP_DEADLINE_VAR,
} from "./e2e-step-deadline.mjs";

const workflow = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const jobs = ["validate-typecheck", "validate-test", "validate-build"];

/**
 * Stage 3's container jobs beyond editor-e2e-container (M1 1d): each runs its
 * targets in this order, one runner invocation and one network window per
 * target, as editor-e2e-container runs lifecycle and preview access.
 */
const ASTRO_TARGETS = [
  "astro-basis-ack.mjs",
  "astro-collections.mjs",
  "astro-design-release.mjs",
  "astro-hide.mjs",
  "astro-inspector-write.mjs",
  "astro-island-hmr.mjs",
  "astro-layout-inline.mjs",
  "astro-list-parity.mjs",
  "astro-preview-container.mjs",
  "astro-publish-acceptance.mjs",
  "astro-render-modes.mjs",
  "astro-static-output.mjs",
];

const STAGE3_JOBS = {
  "editor-e2e-container-publish": [
    {
      label: "B1 publish and rollback",
      id: "b1_publish_rollback",
      window: "b1-publish-rollback",
      spec: "b1-publish-rollback-acceptance.spec.ts",
      target: "b1-publish-rollback.mjs",
    },
    {
      label: "public navigation matrix",
      id: "navigation_matrix_public",
      window: "navigation-matrix-public",
      spec: "navigation-matrix-public.spec.ts",
      target: "navigation-matrix-public.mjs",
    },
    {
      label: "section visibility layout",
      id: "section_visibility_layout",
      window: "section-visibility-layout",
      spec: "section-visibility-layout.spec.ts",
      target: "section-visibility-layout.mjs",
    },
    {
      label: "native SSR publish",
      id: "native_ssr_publish",
      window: "native-ssr-publish",
      spec: "native-ssr-publish-acceptance.spec.ts",
      target: "native-ssr-publish-acceptance.mjs",
    },
    {
      label: "native publish",
      id: "native_publish",
      window: "native-publish",
      spec: "native-publish-acceptance.spec.ts",
      target: "native-publish-acceptance.mjs",
    },
  ],
  "editor-e2e-container-starter-publish": [
    {
      label: "Starter upgrade publish",
      id: "starter_upgrade_publish",
      window: "starter-upgrade-publish",
      spec: "starter-upgrade-publish-acceptance.spec.ts",
      target: "starter-upgrade-publish.mjs",
    },
    {
      label: "Starter 32 full Start",
      id: "starter_v32_full_start",
      window: "starter-v32-full-start",
      spec: "starter-v32-full-start-acceptance.spec.ts",
      target: "starter-v32-full-start.mjs",
    },
    {
      label: "native compat published",
      id: "native_compat_published",
      window: "native-compat-published",
      spec: "native-compat-published.spec.ts",
      target: "native-compat-published.mjs",
    },
  ],
  "editor-e2e-container-render-modes": [
    {
      label: "render modes hidden",
      id: "render_modes_hidden",
      window: "start-render-modes-hidden",
      spec: "start-render-modes-hidden.spec.ts",
      target: "start-render-modes-hidden.mjs",
    },
    {
      label: "render modes release",
      id: "render_modes_release",
      window: "start-render-modes-release",
      spec: "start-render-modes-release.spec.ts",
      target: "start-render-modes-release.mjs",
    },
  ],
  "editor-e2e-container-preview": [
    {
      label: "preview socket",
      id: "preview_socket",
      window: "preview-socket",
      spec: "preview-socket-acceptance.spec.ts",
      target: "preview-socket-acceptance.mjs",
    },
    {
      label: "Start content sync",
      id: "start_content_sync",
      window: "start-container-content-sync",
      spec: "start-container-content-sync.spec.ts",
      target: "start-container-content-sync.mjs",
    },
    {
      label: "Starter upgrade case E",
      id: "starter_upgrade_case_e",
      window: "starter-upgrade-case-e",
      spec: "starter-upgrade.spec.ts",
      target: "starter-upgrade-case-e.mjs",
      grep: "E\\. a toolchain pin an earlier Starter wrote",
    },
    {
      label: "two-tab start race",
      id: "preview_start_two_tab_race",
      window: "preview-start-two-tab-race",
      spec: "preview-start-two-tab-race.spec.ts",
      target: "preview-start-two-tab-race.mjs",
    },
    {
      label: "preview start failure diagnostics",
      id: "preview_start_failure_evidence",
      window: "preview-start-failure-diagnostics",
      spec: "preview-start-failure-diagnostics.spec.ts",
      target: "preview-start-failure-diagnostics.mjs",
    },
    {
      label: "native content dependency",
      id: "native_content_dependency",
      window: "native-content-dependency",
      spec: "native-content-dependency.spec.ts",
      target: "native-content-dependency.mjs",
    },
  ],
};

// The whole `pnpm test` command, narrowed to one shard. Reporters named on the
// command line replace Vitest's defaults, so both defaults are named again.
const SHARD_TEST_COMMAND = `pnpm test --shard=\${{ matrix.shard }}/${VITEST_SHARD_COUNT} --passWithNoTests --reporter=default --reporter=github-actions --reporter=json --outputFile.json=test-results/vitest-shard-\${{ matrix.shard }}.json`;

test("CI uses Node 24 actions and keeps the project runtime on Node 22", () => {
  const actions = new Set(Array.from(workflow.matchAll(/^ +uses: (\S+)/gm), (m) => m[1]));
  assert.deepEqual(actions, new Set([
    "actions/checkout@v5",
    "actions/setup-node@v5",
    "pnpm/action-setup@v5",
    "actions/cache@v5",
    "actions/upload-artifact@v6",
    "actions/download-artifact@v7",
  ]));
  const setups = workflow.match(/^ +uses: actions\/setup-node@v5$/gm) ?? [];
  const nodes = workflow.match(/^ +node-version: 22$/gm) ?? [];
  assert.equal(nodes.length, setups.length);
});

test("validation runs in parallel with the complete original commands", () => {
  const runners = [
    ["validate-typecheck", ["Validation typecheck"]],
    ["validate-test-shard", VITEST_SHARD_CHECKS],
    ["validate-build", ["Validation build"]],
  ];
  // `pnpm toolchain:start` first in each: typecheck, test and build all
  // generate the Theme types from the Start toolchain's own install.
  const commands = [
    [
      "pnpm toolchain:start",
      "pnpm typecheck",
      "pnpm check:e2e-assertions",
      "pnpm check:sql-timestamps",
    ],
    [
      "pnpm toolchain:start",
      "pnpm toolchain:astro",
      "node scripts/print-test-runner.mjs",
      SHARD_TEST_COMMAND,
    ],
    ["pnpm toolchain:start", "pnpm build"],
  ];
  for (const [index, [key, names]] of runners.entries()) {
    const block = withoutComments(jobBlock(workflow, key));
    assert.deepEqual(jobCheckNames(workflow, key), names);
    // The build alone waits, for the typecheck: see the runner count below.
    assert.deepEqual(
      [...block.matchAll(/^ {4}(?:needs|if):.*$/gm)].map((m) => m[0].trim()),
      key === "validate-build" ? ["needs: validate-typecheck"] : [],
      `${key} must not wait for anything else`,
    );
    assert.doesNotMatch(block, /^\s+(?:continue-on-error|if):/m);
    const actual = [...block.matchAll(/^ {8}run: (.+)$/gm)].map((m) => m[1]);
    assert.deepEqual(actual, [
      "pnpm install --frozen-lockfile",
      ...commands[index],
    ]);
    assert.match(block, /node-version: 22\n/);
    assert.match(block, /cache: pnpm\n/);
  }
  // Each shard keeps the budget the single job had; a shard is not given less.
  assert.match(
    jobBlock(workflow, "validate-test-shard"),
    /timeout-minutes: 45\n/,
  );
});

test("the Vitest shard matrix runs every planned shard once, without retries or fail-fast", () => {
  const block = withoutComments(jobBlock(workflow, "validate-test-shard"));
  const matrix = /^ {8}shard: \[([^\]]*)\]$/m.exec(block);
  assert.ok(matrix, "the shard job must declare its shard matrix");
  assert.deepEqual(
    matrix[1].split(",").map((value) => Number(value.trim())),
    Array.from({ length: VITEST_SHARD_COUNT }, (_, index) => index + 1),
  );
  // One shard's failure must not cancel the others: their results are the
  // evidence of what else is broken, and a cancelled shard is not a pass.
  assert.match(block, /^ {6}fail-fast: false$/m);
  assert.doesNotMatch(block, /retry|retries|continue-on-error|max-attempts/i);
  // `pnpm test` itself, not a second Vitest command: same script, same config.
  assert.equal(
    [...block.matchAll(/^ {8}run: pnpm test\b.*$/gm)].length,
    1,
    "exactly one test command per shard",
  );
  // Only the shard job runs Vitest with --shard, and only at this count.
  const elsewhere = withoutComments(
    workflow.replace(jobBlock(workflow, "validate-test-shard"), ""),
  );
  assert.doesNotMatch(elsewhere, /pnpm test --shard|vitest run --shard/);
  const upload = block.slice(
    block.indexOf("- name: Upload the shard's Vitest report"),
  );
  assert.match(upload, /uses: actions\/upload-artifact@v6\n/);
  assert.match(
    upload,
    /name: vitest-results-\$\{\{ matrix\.shard \}\}-attempt-\$\{\{ github\.run_attempt \}\}\n/,
  );
  assert.match(
    upload,
    /path: test-results\/vitest-shard-\$\{\{ matrix\.shard \}\}\.json\n/,
  );
  assert.match(upload, /if-no-files-found: error\n/);
  // The names the shard uploads are the names the guard reads.
  assert.deepEqual(
    vitestReportAttempt(
      "vitest-shard-artifacts/vitest-results-2-attempt-1/vitest-shard-2.json",
    ),
    { shard: 2, attempt: 1 },
  );
});

test("Validation tests waits for every shard, refuses any other result, and checks executed coverage", () => {
  const block = withoutComments(jobBlock(workflow, "validate-test"));
  assert.deepEqual(jobCheckNames(workflow, "validate-test"), [
    VALIDATION_TEST_CHECK,
  ]);
  assert.ok(VALIDATION_CHECKS.includes(VALIDATION_TEST_CHECK));
  assert.match(block, /^ {4}needs: validate-test-shard$/m);
  assert.match(block, /^ {4}if: always\(\)$/m);
  assert.doesNotMatch(block, /continue-on-error|retry/i);
  assert.ok(
    block.includes(
      "VITEST_SHARD_RESULT: ${{ needs.validate-test-shard.result }}\n",
    ),
  );
  // The result gate is the first step, so nothing runs on a failed matrix.
  const first = /^ {6}- name: (.+)$/m.exec(block);
  assert.equal(first?.[1], "Require every shard to succeed");
  const gate = /^ {8}run: (test "\$VITEST_SHARD_RESULT" = success)$/m.exec(
    block,
  );
  assert.ok(gate, "the aggregate must execute a result gate");
  for (const outcome of ["success", "failure", "cancelled", "skipped", ""]) {
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", gate[1]], {
      encoding: "utf8",
      env: { ...process.env, VITEST_SHARD_RESULT: outcome },
    });
    assert.ifError(result.error);
    assert.equal(result.status === 0, outcome === "success", outcome);
  }
  const download = block.slice(
    block.indexOf("- name: Download all shard reports"),
  );
  assert.match(download, /uses: actions\/download-artifact@v7\n/);
  assert.match(download, /pattern: vitest-results-\*\n/);
  assert.match(download, /path: vitest-shard-artifacts\n/);
  assert.ok(
    block.includes(
      "node --test scripts/check-vitest-shards.test.mjs scripts/vitest-shard-sequencer.test.mjs\n          node scripts/check-vitest-shards.mjs vitest-shard-artifacts\n",
    ),
    "the aggregate must test the guard and then run it on the downloaded reports",
  );
  assert.ok(
    block.indexOf("- name: Require every shard to succeed") <
      block.indexOf("- name: Check every test file ran in exactly one shard"),
  );
  // ship waits for the aggregate while the shards are green but it is absent.
  assert.deepEqual(
    CHECK_DEPENDENCIES[VALIDATION_TEST_CHECK],
    VITEST_SHARD_CHECKS,
  );
});

test("the existing aggregate waits for all validation jobs and is always evaluated", () => {
  const block = withoutComments(jobBlock(workflow, "validate"));
  assert.deepEqual(jobCheckNames(workflow, "validate"), [VALIDATE_CHECK]);
  const needs = /^ {4}needs: \[([^\]]+)\]$/m.exec(block);
  assert.ok(needs, "the aggregate must name its dependencies");
  assert.deepEqual(
    needs[1].split(",").map((key) => key.trim()),
    jobs,
  );
  assert.match(block, /^ {4}if: always\(\)$/m);
  assert.match(block, /- name: Checkout\n\s+uses: actions\/checkout@v5\n/);
  assert.ok(
    block.indexOf("- name: Checkout") <
      block.indexOf("- name: Require all validation jobs to succeed"),
    "the aggregate must expose the same checkout evidence as its children",
  );
  assert.doesNotMatch(block, /continue-on-error:/);
  assert.deepEqual(CHECK_DEPENDENCIES[VALIDATE_CHECK], VALIDATION_CHECKS);
  for (const [index, result] of [
    "TYPECHECK_RESULT",
    "TEST_RESULT",
    "BUILD_RESULT",
  ].entries()) {
    assert.ok(block.includes(`${result}: \${{ needs.${jobs[index]}.result }}`));
  }
});

test("the workflow's actual shell gate rejects failures, cancellations, skips and absent results", () => {
  const block = withoutComments(jobBlock(workflow, "validate"));
  const run = /^ {8}run: \|\n((?: {10}[^\n]*\n?)+)/m.exec(block);
  assert.ok(run, "the aggregate must execute a result gate");
  const script = run[1].replace(/^ {10}/gm, "");
  const outcomes = ["success", "failure", "cancelled", "skipped", ""];
  for (const typecheck of outcomes)
    for (const tests of outcomes)
      for (const build of outcomes) {
        const results = [typecheck, tests, build];
        const result = spawnSync(
          "bash",
          ["-e", "-o", "pipefail", "-c", script],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              TYPECHECK_RESULT: typecheck,
              TEST_RESULT: tests,
              BUILD_RESULT: build,
            },
          },
        );
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        assert.equal(
          result.status === 0,
          results.every((v) => v === "success"),
          JSON.stringify(results),
        );
      }
});

test("architecture CI executes these workflow gate tests", () => {
  assert.match(
    withoutComments(jobBlock(workflow, "architecture-guards")),
    /^\s+node --test scripts\/ci-workflow\.test\.mjs scripts\/ci-tested-tree\.test\.mjs$/m,
  );
});

test("container acceptance targets are exactly wired or explicitly deferred", async () => {
  const container = withoutComments(jobBlock(workflow, "editor-e2e-container"));
  const targetNames = readdirSync(
    new URL("./container-acceptance-targets/", import.meta.url),
  )
    .filter((name) => name.endsWith(".mjs"))
    .sort();
  const targetsIn = (block) =>
    [
      ...block.matchAll(
        /scripts\/container-acceptance-targets\/([a-z0-9-]+\.mjs)/g,
      ),
    ].map((match) => match[1]);
  const wired = targetsIn(container);
  // Targets another job already checks in target mode. Each is pinned to its
  // own job, so moving or dropping one fails here rather than passing as
  // "covered".
  const wiredElsewhere = {
    "editor-e2e-container-astro": ASTRO_TARGETS,
    "editor-e2e-container-presentation-ack": ["presentation-ack-refresh.mjs"],
    ...Object.fromEntries(
      Object.entries(STAGE3_JOBS).map(([job, targets]) => [
        job,
        targets.map((t) => t.target),
      ]),
    ),
  };
  for (const [job, names] of Object.entries(wiredElsewhere)) {
    assert.deepEqual(targetsIn(withoutComments(jobBlock(workflow, job))), names);
  }
  const wiredOutsideContainer = Object.values(wiredElsewhere).flat();
  assert.deepEqual(
    targetsIn(withoutComments(workflow)).sort(),
    [...wired, ...wiredOutsideContainer].sort(),
    "every target the workflow checks must belong to a pinned job",
  );
  // A target module added without a CI step must be listed here, with the
  // change that will wire it. All six deferred by #396 are wired (M1 1d).
  /** @type {string[]} */
  const deferred = [
    "b1-route-publish-rollback.mjs",
    // A-1 verifies config edits in a local Start container. A-2 extends this
    // same target through publish and rollback for editor-e2e-container-publish.
    "native-official-acceptance.mjs",
    "preview-revocation-timeline.mjs",
    // M3 stage 1, the newsletter acceptance (#477): run locally on the
    // container transport; its CI step comes in a later change.
    "publish-hidden-page-section.mjs",
  ];

  assert.deepEqual(wired, ["preview-access-container.mjs"]);
  assert.deepEqual([...deferred].sort(), deferred);
  assert.equal(new Set(wired).size, wired.length, "wired targets must be unique");
  assert.equal(
    new Set(deferred).size,
    deferred.length,
    "deferred targets must be unique",
  );
  assert.equal(
    [...wired, ...wiredOutsideContainer].filter((name) => deferred.includes(name))
      .length,
    0,
    "wired and deferred targets must be disjoint",
  );
  assert.deepEqual(
    [...wired, ...wiredOutsideContainer, ...deferred].sort(),
    targetNames,
  );

  const requiredOrder = [
    "- name: Run M1 container lifecycle acceptance",
    "- name: Preserve lifecycle acceptance report",
    "- name: Require lifecycle container acceptance",
    "- name: Require lifecycle runner handover",
    "- name: Run preview access container acceptance",
    "- name: Preserve preview access acceptance report",
    "- name: Require exact preview access target",
    "- name: Require preview access runner handover",
    "- name: Record Stage 3 runner identities and handover results",
  ].map((name) => container.indexOf(name));
  assert.ok(requiredOrder.every((index) => index >= 0), "all sequential gates must exist");
  assert.ok(
    requiredOrder.every((index, position) =>
      position === 0 || requiredOrder[position - 1] < index,
    ),
    "preview access must start only after the lifecycle report and handover gates",
  );
  assert.match(
    container,
    /MORPH_E2E_HANDOVER_RECORD: \$\{\{ runner\.temp \}\}\/stage3\/lifecycle-handover\.json/,
  );
  assert.match(
    container,
    /MORPH_E2E_HANDOVER_RECORD: \$\{\{ runner\.temp \}\}\/stage3\/preview-access-handover\.json/,
  );
  // Task 38 item 2: the whole lifecycle test-results is kept, not only the
  // report (its sidecar logs and traces go when the next run starts).
  assert.match(
    container,
    /cp -R test-results\/\. "\$RUNNER_TEMP\/stage3\/lifecycle\/"/,
  );
  assert.match(container, /\$\{\{ runner\.temp \}\}\/stage3\//);

  const wiredFiles = [];
  for (const name of wired) {
    const { TARGET } = await import(
      new URL(`./container-acceptance-targets/${name}`, import.meta.url).href
    );
    wiredFiles.push(TARGET.file);
  }
  const invokedSpecs = [
    ...container.matchAll(
      /exec node scripts\/run-container-e2e-isolated\.mjs scripts\/run-editor-e2e\.mjs e2e\/([^\s]+)/g,
    ),
  ].map((match) => match[1]);
  assert.deepEqual(
    invokedSpecs.sort(),
    [
      "m1-container-lifecycle-acceptance.spec.ts",
      "preview-access-container.spec.ts",
    ].sort(),
    "both Stage 3 targets must use the same isolated runner launcher",
  );
  assert.match(container, /Require preview access runner handover/);
  assert.match(container, /Record Stage 3 runner identities and handover results/);
  assert.match(container, /LIFECYCLE_HANDOVER_OUTCOME/);
  assert.match(container, /PREVIEW_ACCESS_HANDOVER_OUTCOME/);
  assert.match(container, /sid=\$\{runner\.sid\}/);
  assert.match(container, /stage3\/preview-access\/preview-access-container\.json/);
  for (const file of wiredFiles) {
    assert.equal(
      invokedSpecs.filter((spec) => spec === file).length,
      1,
      `${file} must be run exactly once by the container job`,
    );
  }
});

test("every spec that skips off the container transport at file level is named by a container target module", async () => {
  // Every CI editor shard sets a transport, so such a spec skips on all of
  // them; only a container step runs it, and only a target module (wired
  // above, or deferred with its reason) says which. The lists of specs
  // without one, each with its reason, are in check-container-acceptance.mjs.
  const { findUncoveredContainerSpecs, readContainerCoverage } = await import(
    "./check-container-acceptance.mjs"
  );
  const coverage = await readContainerCoverage(
    fileURLToPath(new URL("..", import.meta.url)),
  );
  assert.ok(
    coverage.specs.some((s) => s.file === "native-ssr-publish-acceptance.spec.ts"),
    "the e2e specs were read",
  );
  const { uncovered, stale } = findUncoveredContainerSpecs(coverage);
  assert.deepEqual(
    uncovered,
    [],
    `container-only specs that no CI container step runs: ${uncovered.map((f) => `e2e/${f}`).join(", ")}`,
  );
  assert.deepEqual(stale, [], "container spec exemption lists are current");
});

/**
 * One step of a job block: from its `- name:` line to the next step's.
 * @param {string} job
 * @param {string} name
 */
function stepBlock(job, name) {
  const start = job.indexOf(`      - name: ${name}\n`);
  assert.ok(start >= 0, `step ${name} must exist`);
  const next = job.indexOf("\n      - name: ", start + 1);
  return next < 0 ? job.slice(start) : job.slice(start, next + 1);
}

test("Stage 3 checks a handover only after its run, against the run's lock, and keeps both runs' evidence", () => {
  const container = withoutComments(jobBlock(workflow, "editor-e2e-container"));
  const lockFile = (/** @type {string} */ block) =>
    /^ {10}MORPH_E2E_LOCK_FILE: (.+)$/m.exec(block)?.[1];

  for (const [runName, id, checkName] of [
    ["Run M1 container lifecycle acceptance", "lifecycle_run", "Require lifecycle runner handover"],
    ["Run preview access container acceptance", "preview_access_run", "Require preview access runner handover"],
  ]) {
    const run = stepBlock(container, runName);
    const check = stepBlock(container, checkName);
    assert.match(run, new RegExp(`^ {8}id: ${id}$`, "m"), runName);
    // A skipped run has no record; checking it only adds an ENOENT failure.
    assert.match(
      check,
      new RegExp(`^ {8}if: always\\(\\) && steps\\.${id}\\.outcome != 'skipped'$`, "m"),
      checkName,
    );
    assert.ok(lockFile(run), `${runName} must name its lock file`);
    assert.equal(lockFile(check), lockFile(run), `${checkName} must check the run's lock`);
  }

  const preserve = stepBlock(container, "Preserve lifecycle acceptance report");
  assert.match(preserve, /^ {8}if: always\(\)$/m);
  assert.match(preserve, /cp -R test-results\/\. "\$RUNNER_TEMP\/stage3\/lifecycle\/"/);

  // An unset step outcome is "", which `??` would print as is.
  const record = stepBlock(container, "Record Stage 3 runner identities and handover results");
  assert.doesNotMatch(record, /\?\? "not-run"/);
  assert.equal((record.match(/outcome \|\| "not-run"/g) ?? []).length, 2);

  // test-results stays the artifact's root, as on main; Stage 3 goes inside it.
  const keep = stepBlock(container, "Keep Stage 3 records with the results");
  assert.match(keep, /^ {8}if: always\(\)$/m);
  assert.match(keep, /cp -R "\$RUNNER_TEMP\/stage3\/\." test-results\/stage3\//);
  const upload = stepBlock(container, "Upload results and failure traces");
  assert.match(upload, /^ {10}path: test-results\/$/m);
  assert.doesNotMatch(upload, /runner\.temp/);
  assert.ok(container.indexOf(keep) < container.indexOf(upload));
  assert.ok(
    container.indexOf(
      stepBlock(
        container,
        "Require the run's container veths to have had no IPv6 link-local address",
      ),
    ) < container.indexOf(keep),
    "Stage 3 records are copied after the last step that writes test-results",
  );
});

test("Stage 3 probes the clock at each window marker and checks every window's veths after the monitor stops", () => {
  const container = withoutComments(jobBlock(workflow, "editor-e2e-container"));
  for (const [stepName, marker, always] of [
    ["Mark lifecycle container window start", "lifecycle-start", false],
    ["Mark lifecycle container window end", "lifecycle-end", true],
    ["Mark preview access container window start", "preview-access-start", false],
    ["Mark preview access container window end", "preview-access-end", true],
  ]) {
    const step = stepBlock(container, stepName);
    const mark = step.indexOf(`printf '{"name":"${marker}","utc":"%s"}\\n'`);
    const probe = step.indexOf(
      `node scripts/check-container-network-windows.mjs probe ${marker} "$RUNNER_TEMP/container-network"`,
    );
    assert.ok(mark >= 0, `${stepName} must write its marker`);
    assert.ok(probe > mark, `${stepName} must probe the clock right after its marker`);
    assert.equal(/^ {8}if: always\(\)$/m.test(step), always, stepName);
    assert.doesNotMatch(step, /continue-on-error|\|\| true/, stepName);
  }

  const name = "Require each container window's veths to have come and gone inside it";
  const check = stepBlock(container, name);
  assert.match(check, /^ {8}if: always\(\)$/m);
  assert.match(
    check,
    /^ {8}run: node scripts\/check-container-network-windows\.mjs check "\$RUNNER_TEMP\/container-network"$/m,
  );
  assert.doesNotMatch(check, /continue-on-error/);
  const at = (/** @type {string} */ step) => container.indexOf(`      - name: ${step}\n`);
  // After the link-local step has stopped the monitor, so the record is whole.
  assert.ok(
    at("Require the run's container veths to have had no IPv6 link-local address") < at(name) &&
      at(name) < at("Upload results and failure traces"),
  );
});

test("each Stage 3 job reports its own check, on the container runner, on the container runner", () => {
  assert.deepEqual(
    Object.keys(STAGE3_JOBS).flatMap((key) => jobCheckNames(workflow, key)),
    CONTAINER_STAGE3_CHECKS,
  );
  for (const key of Object.keys(STAGE3_JOBS)) {
    const block = withoutComments(jobBlock(workflow, key));
    assert.match(block, /^ {4}runs-on: ubuntu-24\.04$/m, key);
    // The job's limit is pinned by the E2E time budget test below.
    assert.doesNotMatch(block, /^ {4}(?:needs|if|strategy):/m, `${key} runs on its own`);
    assert.doesNotMatch(block, /continue-on-error/, key);
    // The same setup as the other container jobs: the steps up to the first
    // container window are presentation-ack's, word for word.
    const ack = withoutComments(
      jobBlock(workflow, "editor-e2e-container-presentation-ack"),
    );
    const setup = (/** @type {string} */ job, /** @type {string} */ until) =>
      job.slice(job.indexOf("    steps:\n"), job.indexOf(until));
    assert.equal(
      setup(block, "      - name: Mark "),
      setup(ack, "      - name: Run presentation-ack container acceptance"),
      `${key} sets up as the presentation-ack job does`,
    );
  }
});

test("each Stage 3 job runs each target once, isolated, then checks its exact titles and its handover before the next", async () => {
  for (const [key, targets] of Object.entries(STAGE3_JOBS)) {
    const job = withoutComments(jobBlock(workflow, key));
    const at = (/** @type {string} */ name) => job.indexOf(`      - name: ${name}\n`);
    const order = [];
    for (const t of targets) {
      const { TARGET } = await import(
        new URL(`./container-acceptance-targets/${t.target}`, import.meta.url).href
      );
      assert.equal(TARGET.file, t.spec, `${t.target} names its spec`);
      const report = `test-results/${t.window}.json`;
      const kept = `"$RUNNER_TEMP/stage3/${t.window}/${t.window}.json"`;
      const handover = `\${{ runner.temp }}/stage3/${t.window}-handover.json`;

      const run = stepBlock(job, `Run ${t.label} container acceptance`);
      assert.match(run, new RegExp(`^ {8}id: ${t.id}_run$`, "m"));
      assert.doesNotMatch(run, /^ {8}if:/m, `${key}: ${t.label} runs only after everything before it passed`);
      for (const line of [
        "MORPH_E2E_TRANSPORT: cloudflare-sandbox",
        "MORPH_E2E_PREVIEW_RUNTIME: start",
        "MORPH_THEME_PREVIEW_RUNTIME: start",
        `MORPH_E2E_REPORT_PATH: ${report}`,
        `MORPH_E2E_HANDOVER_RECORD: ${handover}`,
        'MORPH_E2E_LOCK: "1"',
        "MORPH_E2E_LOCK_FILE: /tmp/morph-editor-e2e.lock",
      ]) {
        assert.ok(run.includes(`\n          ${line}\n`), `${key}: ${t.label} sets ${line}`);
      }
      const command = /^ {8}run: (.+)$/m.exec(run)?.[1];
      assert.equal(
        command,
        `exec node scripts/run-container-e2e-isolated.mjs scripts/run-editor-e2e.mjs e2e/${t.spec}${
          t.grep ? ` --grep "${t.grep}"` : ""
        }`,
        `${key}: ${t.label} runs its spec alone, under the isolated launcher`,
      );

      const preserve = stepBlock(job, `Preserve ${t.label} acceptance report`);
      assert.match(preserve, /^ {8}if: always\(\)$/m);
      assert.ok(preserve.includes(`cp -R test-results/. "$RUNNER_TEMP/stage3/${t.window}/"`));

      // Target mode: each listed title once, passed, zero skip, zero retry,
      // and no unlisted test of the file.
      const check = stepBlock(job, `Require exact ${t.label} target`);
      assert.doesNotMatch(check, /^ {8}if:/m);
      assert.equal(
        /^ {8}run: (.+)$/m.exec(check)?.[1],
        `node scripts/check-container-acceptance.mjs ${kept} scripts/container-acceptance-targets/${t.target}`,
      );

      const gate = stepBlock(job, `Require ${t.label} runner handover`);
      assert.match(gate, new RegExp(`^ {8}id: ${t.id}_handover$`, "m"));
      assert.match(
        gate,
        new RegExp(`^ {8}if: always\\(\\) && steps\\.${t.id}_run\\.outcome != 'skipped'$`, "m"),
      );
      assert.match(gate, /^ {10}MORPH_E2E_LOCK_FILE: \/tmp\/morph-editor-e2e\.lock$/m);
      assert.equal(
        /^ {8}run: (.+)$/m.exec(gate)?.[1],
        `node scripts/check-container-run-handover.mjs "$RUNNER_TEMP/stage3/${t.window}-handover.json" e2e/${t.spec}`,
      );

      for (const [edge, always] of [
        ["start", false],
        ["end", true],
      ]) {
        const name = `Mark ${t.label} container window ${edge}`;
        const step = stepBlock(job, name);
        const mark = step.indexOf(`printf '{"name":"${t.window}-${edge}","utc":"%s"}\\n'`);
        const probe = step.indexOf(
          `node scripts/check-container-network-windows.mjs probe ${t.window}-${edge} "$RUNNER_TEMP/container-network"`,
        );
        assert.ok(mark >= 0 && probe > mark, `${key}: ${name} marks, then probes the clock`);
        assert.equal(/^ {8}if: always\(\)$/m.test(step), always, name);
      }

      order.push(
        `Mark ${t.label} container window start`,
        `Run ${t.label} container acceptance`,
        `Mark ${t.label} container window end`,
        `Preserve ${t.label} acceptance report`,
        `Require exact ${t.label} target`,
        `Require ${t.label} runner handover`,
      );
    }
    order.push(
      "Record Stage 3 runner identities and handover results",
      "Stop container diagnostics",
      "Require the run's container veths to have had no IPv6 link-local address",
      "Require each container window's veths to have come and gone inside it",
      "Keep Stage 3 records with the results",
      "Upload results and failure traces",
    );
    const positions = order.map(at);
    assert.ok(positions.every((p) => p >= 0), `${key}: every step exists`);
    assert.deepEqual([...positions].sort((a, b) => a - b), positions, `${key}: steps in order`);

    // Each spec once, and nothing else run under the launcher.
    const invoked = [
      ...job.matchAll(
        /exec node scripts\/run-container-e2e-isolated\.mjs scripts\/run-editor-e2e\.mjs e2e\/([^\s]+)/g,
      ),
    ].map((m) => m[1]);
    assert.deepEqual(invoked, targets.map((t) => t.spec), key);
    assert.doesNotMatch(job, /node scripts\/run-editor-e2e\.mjs/, `${key}: never outside the launcher`);

    const windows = stepBlock(job, "Require each container window's veths to have come and gone inside it");
    assert.match(windows, /^ {8}if: always\(\)$/m);
    assert.equal(
      /^ {8}run: (.+)$/m.exec(windows)?.[1],
      `node scripts/check-container-network-windows.mjs check "$RUNNER_TEMP/container-network" ${targets.map((t) => t.window).join(" ")}`,
    );
    const record = stepBlock(job, "Record Stage 3 runner identities and handover results");
    assert.match(record, /^ {8}if: always\(\)$/m);
    for (const t of targets) {
      assert.ok(
        record.includes(`${t.id.toUpperCase()}_HANDOVER_OUTCOME: \${{ steps.${t.id}_handover.outcome }}`),
        `${key}: records ${t.label}'s handover outcome`,
      );
    }
    assert.doesNotMatch(record, /\?\? "not-run"/);
    const keep = stepBlock(job, "Keep Stage 3 records with the results");
    assert.match(keep, /cp -R "\$RUNNER_TEMP\/stage3\/\." test-results\/stage3\//);
    const upload = stepBlock(job, "Upload results and failure traces");
    assert.match(upload, /^ {10}path: test-results\/$/m);
    assert.match(upload, new RegExp(`^ {10}name: ${key}-attempt-\\$\\{\\{ github\\.run_attempt \\}\\}$`, "m"));
    assert.match(upload, /^ {10}if-no-files-found: error$/m);
  }
});

test("every Stage 3 window is one the network check knows, and each job names its own in run order", async () => {
  const { KNOWN_WINDOWS } = await import("./check-container-network-windows.mjs");
  const named = Object.values(STAGE3_JOBS).flatMap((targets) => targets.map((t) => t.window));
  assert.deepEqual(
    [...named, "lifecycle", "preview-access"].sort(),
    [...KNOWN_WINDOWS].sort(),
    "every known window belongs to exactly one job's step",
  );
  assert.equal(new Set(named).size, named.length);
});

test("case E's step selects exactly case E of its spec", async () => {
  const { TARGET } = await import("./container-acceptance-targets/starter-upgrade-case-e.mjs");
  const [caseE] = STAGE3_JOBS["editor-e2e-container-preview"].filter((t) => t.grep);
  const source = readFileSync(new URL(`../e2e/${caseE.spec}`, import.meta.url), "utf8");
  const titles = [...source.matchAll(/^\s+test\(\s*"([^"]+)"/gm)].map((m) => m[1]);
  assert.ok(titles.length > 1, "the spec has more tests than case E");
  const grep = new RegExp(caseE.grep);
  const selected = titles.filter((title) => grep.test(title));
  assert.deepEqual(
    selected.map((title) => `Starter upgrade, reviewed by the author › ${title}`),
    TARGET.titles,
  );
});

/**
 * A hung E2E run used to reach its job's limit: GitHub then cancels the whole
 * job, and a cancelled job keeps a cut-off log and uploads nothing. Every step
 * that runs the E2E suite has a time limit of its own, so a hang ends that
 * step (which fails, so the job is red) while the always() upload can still
 * run. That only holds if the limits jointly fit inside the job's own: the
 * sum of the setup, the Chromium install's own limit (it may use all of it
 * and still pass), every E2E step's limit and a reserve for the steps after
 * them (the upload, the signal grace) must be the job's timeout-minutes. The
 * job's limit is that sum exactly, so it cannot drift looser or tighter
 * unnoticed. Nothing signals or kills anything in the workflow.
 */
const SETUP_MINUTES = 3; // measured: checkout to install, 1-2 min at most
const RESERVE_MINUTES = 5; // always() steps, the upload, cancellation grace
const E2E_JOBS = {
  "editor-e2e-local-preview": 34,
  "editor-e2e-full-start": 34,
  "editor-e2e-container": 33,
  "editor-e2e-container-astro": 63,
  "editor-e2e-container-presentation-ack": 33,
  "editor-e2e-container-publish": 69,
  "editor-e2e-container-starter-publish": 55,
  "editor-e2e-container-render-modes": 63,
  "editor-e2e-container-preview": 68,
};
/**
 * The two Docker-free shard jobs run in the pinned Playwright image and have
 * no Chromium install step, so their install allowance is replaced by an
 * image-setup allowance (container creation and image pull happen before the
 * first step and count against the job's limit).
 *
 * Measured on the first run in the image (CI run 46831443383, #537): container
 * initialisation, the image pull included, took 21-45 s across the nine
 * shards. The allowance is that maximum plus 50%, rounded up to whole minutes.
 */
const IMAGE_JOBS = ["editor-e2e-local-preview", "editor-e2e-full-start"];
const IMAGE_SETUP_MINUTES = 2; // measured max 45 s, plus 50%, rounded up
test("each E2E job's limit is its setup, Chromium install limit (or image setup allowance), E2E step limits and reserve, and the upload runs always", () => {
  const runsSuite = /(?:run-editor-e2e\.mjs|run-start-preview-shard\.mjs|pnpm test:e2e:local-preview)/;
  const limits = [];
  for (const [key, expected] of Object.entries(E2E_JOBS)) {
    const job = withoutComments(jobBlock(workflow, key));
    const steps = job.split("\n      - name: ").slice(1);
    const suiteSteps = steps.filter((step) =>
      runsSuite.test(/^ {8}run: (.+)$/m.exec(step)?.[1] ?? ""),
    );
    assert.ok(suiteSteps.length > 0, key + " runs the suite");
    const install = steps.find((step) => step.startsWith("Install Chromium for Playwright\n"));
    let installLimit;
    if (IMAGE_JOBS.includes(key)) {
      assert.equal(install, undefined, key + " runs in the Playwright image and installs nothing");
      installLimit = IMAGE_SETUP_MINUTES;
    } else {
      assert.ok(install, key + " installs Chromium");
      installLimit = Number(/^ {8}timeout-minutes: (\d+)$/m.exec(install)?.[1]);
      assert.equal(installLimit, 15, key + ": the install keeps its own limit");
    }
    let sum = 0;
    for (const step of suiteSteps) {
      const name = step.split("\n")[0];
      const minutes = Number(/^ {8}timeout-minutes: (\d+)$/m.exec(step)?.[1]);
      assert.ok(minutes > 0, key + ": " + name + " needs its own timeout-minutes");
      assert.doesNotMatch(step, /continue-on-error/, key + ": " + name);
      sum += minutes;
      limits.push(name);
    }
    const jobLimit = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(job)?.[1]);
    assert.equal(jobLimit, SETUP_MINUTES + installLimit + sum + RESERVE_MINUTES, key + ": the job's limit is its budget");
    assert.equal(jobLimit, expected, key + ": the budget changes only on purpose");
    // The evidence is uploaded whatever happened before it.
    const upload = steps.find((step) => /uses: actions\/upload-artifact@v6/.test(step));
    assert.ok(upload && /^ {8}if: always\(\)$/m.test(upload), key + ": the upload runs always");
  }
  // 2 shard/full Start steps + the Stage 3 jobs' 19 container runs + the Astro matrix step.
  assert.equal(limits.length, 2 + 19 + 1);
});

/**
 * In a job with `container:` a step's timeout-minutes signals the host's
 * `docker exec`, not the runner inside, so the step ran on to the job's limit
 * and its upload never ran (CI run 46852513861). Every suite step in such a job
 * sets the runner's own deadline, and the deadline plus everything the runner
 * may still do after it ends below the step's limit, with this much to spare
 * for the process to exit and `docker exec` to return.
 */
const STEP_DEADLINE_SPARE_MS = 30_000;
test("every containerized E2E step ends itself, reports kept, before its own limit", () => {
  const runsSuite = /(?:run-editor-e2e\.mjs|run-start-preview-shard\.mjs|pnpm test:e2e:local-preview)/;
  const containerJobs = jobKeys(workflow).filter((key) =>
    /^ {4}container:/m.test(withoutComments(jobBlock(workflow, key))),
  );
  let checked = 0;
  for (const key of containerJobs) {
    const steps = withoutComments(jobBlock(workflow, key)).split("\n      - name: ").slice(1);
    for (const step of steps) {
      if (!runsSuite.test(/^ {8}run: (.+)$/m.exec(step)?.[1] ?? "")) continue;
      const name = key + ": " + step.split("\n")[0];
      const limitMs = Number(/^ {8}timeout-minutes: (\d+)$/m.exec(step)?.[1]) * 60_000;
      assert.ok(limitMs > 0, name + " needs its own timeout-minutes");
      const deadline = new RegExp(`^ {10}${STEP_DEADLINE_VAR}: "?([0-9.]+)"?$`, "m").exec(step);
      assert.ok(deadline, name + " sets " + STEP_DEADLINE_VAR);
      const deadlineMs = Number(deadline[1]) * 60_000;
      assert.ok(deadlineMs > 0, name);
      assert.ok(
        deadlineMs + STEP_DEADLINE_ALLOWANCE_MS + STEP_DEADLINE_SPARE_MS <= limitMs,
        `${name}: a ${deadline[1]} min deadline, ${STEP_DEADLINE_ALLOWANCE_MS / 60_000} min after it and the spare must fit the step's ${limitMs / 60_000} min`,
      );
      // The deadline fails the step; the evidence still goes up.
      const upload = steps.find((other) => /uses: actions\/upload-artifact@v6/.test(other));
      assert.ok(upload && /^ {8}if: always\(\)$/m.test(upload), name + ": the upload runs always");
      checked += 1;
    }
  }
  // The client shards' step and the full Start shards' step.
  assert.deepEqual(containerJobs, IMAGE_JOBS);
  assert.equal(checked, IMAGE_JOBS.length);
});

test("every E2E run writes a progress line per test, beside the line and JSON reports", () => {
  const runner = readFileSync(new URL("./run-editor-e2e.mjs", import.meta.url), "utf8");
  assert.match(runner, /DEFAULT_REPORTERS = "line,json,\.\/scripts\/e2e-progress-reporter\.mjs"/);
  assert.ok(runner.includes("MORPH_E2E_PROGRESS_FILE: `${report}.progress.jsonl`"));
});

test("every job that installs Chromium first puts the primary Ubuntu archive ahead of the Azure mirror", () => {
  const installers = jobKeys(workflow).filter((key) =>
    withoutComments(jobBlock(workflow, key)).includes(
      "- name: Install Chromium for Playwright",
    ),
  );
  assert.ok(installers.length >= 2, "both E2E matrices install Chromium");
  for (const key of installers) {
    const block = withoutComments(jobBlock(workflow, key));
    const source = block.indexOf(
      "- name: Use the primary Ubuntu archive for apt",
    );
    assert.ok(source >= 0, `${key} must set the apt source`);
    assert.ok(
      source < block.indexOf("- name: Install Chromium for Playwright"),
      `${key} must set the apt source before installing`,
    );
    const step = block.slice(source, block.indexOf("\n      - name:", source));
    assert.ok(
      step.includes(
        "grep -qx 'URIs: mirror+file:/etc/apt/apt-mirrors.txt' /etc/apt/sources.list.d/ubuntu.sources || {",
      ),
      `${key} must refuse a runner whose sources skip the mirror list`,
    );
    assert.ok(
      step.includes(
        "printf '%s\\tpriority:%s\\n' https://archive.ubuntu.com/ubuntu/ 1 https://security.ubuntu.com/ubuntu/ 2",
      ),
      `${key} must list the primary archive first`,
    );
    assert.doesNotMatch(step, /azure/);
    assert.doesNotMatch(step, /continue-on-error/);
  }
});

test("every job that installs Chromium caches only its download, keyed by the exact Playwright version", () => {
  const installers = jobKeys(workflow).filter((key) =>
    withoutComments(jobBlock(workflow, key)).includes(
      "- name: Install Chromium for Playwright",
    ),
  );
  assert.ok(installers.length >= 2, "both E2E matrices install Chromium");
  for (const key of installers) {
    const block = withoutComments(jobBlock(workflow, key));
    const resolve = block.indexOf("- name: Resolve the Playwright browser cache key");
    const restore = block.indexOf("- name: Restore the Playwright browser download");
    const install = block.indexOf("- name: Install Chromium for Playwright");
    assert.ok(resolve >= 0 && resolve < restore, `${key} must resolve the key before restoring`);
    assert.ok(restore < install, `${key} must restore before installing`);
    assert.ok(
      block.indexOf("- name: Install dependencies") < resolve,
      `${key} must read the version after pnpm install`,
    );
    const keyStep = block.slice(resolve, restore);
    assert.ok(
      keyStep.includes("pnpm exec playwright --version"),
      `${key} must take the version from the installed Playwright`,
    );
    assert.ok(
      keyStep.includes("${RUNNER_OS}") && keyStep.includes("${version}"),
      `${key}'s key must carry the runner OS and the version`,
    );
    const restoreStep = block.slice(restore, block.indexOf("\n      - name:", restore));
    assert.ok(restoreStep.includes("uses: actions/cache@v5"));
    assert.ok(restoreStep.includes("path: ~/.cache/ms-playwright"));
    assert.ok(
      restoreStep.includes("key: ${{ steps.playwright.outputs.key }}"),
      `${key} must key the cache by the resolved key`,
    );
    // A different version must miss; a fallback key could restore an old browser.
    assert.doesNotMatch(restoreStep, /restore-keys/);
    assert.doesNotMatch(restoreStep, /continue-on-error/);
    // The install itself is untouched: still `--with-deps`, so a hit still gets its apt packages.
    const installStep = block.slice(install, block.indexOf("\n      - name:", install));
    assert.ok(installStep.includes("playwright install --with-deps chromium"));
    assert.doesNotMatch(installStep, /cache-hit/);
  }
});

test("the test job keeps Vitest's file timings without making them a condition of the run", () => {
  const block = withoutComments(jobBlock(workflow, "validate-test-shard"));
  const step = block.slice(
    block.indexOf("- name: Restore Vitest's file timings"),
    block.indexOf("- name: Record the runner"),
  );
  assert.match(step, /uses: actions\/cache@v5\n/);
  // Vitest's cache directory for the root config (VitestCache.resolveCacheDir).
  assert.match(step, /path: node_modules\/\.vite\/vitest\n/);
  // A new key per shard and attempt, so each successful shard saves its own
  // timings without racing the others, and prefixes to restore from: this
  // shard's latest first, then any earlier timings (they only order files).
  assert.match(
    step,
    /key: vitest-file-timings-\$\{\{ runner\.os \}\}-shard-\$\{\{ matrix\.shard \}\}-of-3-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}\n/,
  );
  assert.match(
    step,
    /restore-keys: \|\n {12}vitest-file-timings-\$\{\{ runner\.os \}\}-shard-\$\{\{ matrix\.shard \}\}-of-3-\n {12}vitest-file-timings-\$\{\{ runner\.os \}\}-\n/,
  );
  // Restored before the run reads it.
  assert.ok(
    block.indexOf("- name: Restore Vitest's file timings") <
      block.indexOf("- name: Test"),
  );
  assert.doesNotMatch(step, /fail-on-cache-miss|lookup-only/);
});

const LINK_LOCAL_STEP =
  "- name: Give new container interfaces no IPv6 link-local address";
const LINK_LOCAL_CHECK =
  "- name: Require the run's container veths to have had no IPv6 link-local address";

/** The `run: |` script of the step named `name` in `block`. */
function stepScript(block, name) {
  const start = block.indexOf(name);
  assert.ok(start >= 0, `missing step ${name}`);
  const end = block.indexOf("\n      - name:", start);
  const step = block.slice(start, end < 0 ? undefined : end);
  const run = /^ {8}run: \|\n((?: {10}[^\n]*\n?)+)/m.exec(step);
  assert.ok(run, `${name} must run a script`);
  return { step, script: run[1].replace(/^ {10}/gm, "") };
}

const CONTAINER_JOBS = [
  {
    key: "editor-e2e-container-astro",
    runStepName: "- name: Run Astro container acceptance",
  },
  {
    key: "editor-e2e-container",
    runStepName: "- name: Run M1 container lifecycle acceptance",
  },
  {
    key: "editor-e2e-container-presentation-ack",
    runStepName: "- name: Run presentation-ack container acceptance",
  },
  ...Object.entries(STAGE3_JOBS).map(([key, targets]) => ({
    key,
    runStepName: `- name: Run ${targets[0].label} container acceptance`,
  })),
];

test("the Stage 3 jobs' link-local steps are editor-e2e-container's, word for word", () => {
  // The behaviour tests below exercise editor-e2e-container's scripts; the
  // other Stage 3 jobs are held to the very same scripts.
  const container = withoutComments(jobBlock(workflow, "editor-e2e-container"));
  for (const key of Object.keys(STAGE3_JOBS)) {
    const block = withoutComments(jobBlock(workflow, key));
    for (const name of [LINK_LOCAL_STEP, LINK_LOCAL_CHECK]) {
      assert.equal(stepScript(block, name).script, stepScript(container, name).script, `${key}: ${name}`);
    }
  }
});

test("only the native-Docker container jobs give new interfaces no IPv6 link-local address, before any container exists", () => {
  const containerKeys = new Set(CONTAINER_JOBS.map((job) => job.key));
  for (const key of jobKeys(workflow)) {
    const block = withoutComments(jobBlock(workflow, key));
    if (containerKeys.has(key)) continue;
    assert.doesNotMatch(block, /addr_gen_mode|disable_ipv6/, key);
  }
  for (const { key, runStepName } of CONTAINER_JOBS) {
    const block = withoutComments(jobBlock(workflow, key));
    const { step, script } = stepScript(block, LINK_LOCAL_STEP);
    // New interfaces only: never `all`, which would change eth0, lo and docker0.
    assert.match(
      script,
      /^sudo sysctl -w net\.ipv6\.conf\.default\.addr_gen_mode=1$/m,
    );
    assert.doesNotMatch(step, /conf\.all\.|disable_ipv6/);
    // A setting that did not take stops the job.
    assert.match(
      script,
      /sysctl -n net\.ipv6\.conf\.default\.addr_gen_mode\)" != 1/,
    );
    assert.match(script, /exit 1/);
    assert.doesNotMatch(step, /continue-on-error|\|\| true/);
    const at = (name) => block.indexOf(name);
    assert.ok(
      at(LINK_LOCAL_STEP) < at("- name: Record container diagnostics") &&
        at(LINK_LOCAL_STEP) < at(runStepName),
      `${key}: set before the run creates any container`,
    );
    const check = stepScript(block, LINK_LOCAL_CHECK);
    assert.match(check.step, /^ {8}if: always\(\)$/m);
    assert.ok(
      at(runStepName) < at(LINK_LOCAL_CHECK) &&
        at(LINK_LOCAL_CHECK) < at("- name: Upload results and failure traces"),
      `${key}: checked after the run, and kept in the uploaded results`,
    );
  }
});

const MIRROR_STEP = "- name: Ask the Docker Hub mirror first";

test("every job that builds the Sandbox image asks the Docker Hub mirror first, before any container exists", () => {
  const builders = [
    ...CONTAINER_JOBS,
    {
      key: "sandbox-prerender-smoke",
      runStepName: "- name: Run the Sandbox prerender smoke",
    },
  ];
  const keys = new Set(builders.map((job) => job.key));
  for (const key of jobKeys(workflow)) {
    const block = withoutComments(jobBlock(workflow, key));
    if (!keys.has(key)) {
      assert.ok(!block.includes("ci-docker-hub-mirror"), key);
      continue;
    }
    const { runStepName } = builders.find((job) => job.key === key);
    const at = block.indexOf(MIRROR_STEP);
    assert.ok(at >= 0, `${key}: missing step`);
    const step = block.slice(at, block.indexOf("\n      - name:", at));
    assert.match(step, /^ {8}run: bash scripts\/ci-docker-hub-mirror\.sh$/m, key);
    assert.doesNotMatch(step, /continue-on-error|\|\| true|^ {8}if:/m, key);
    // It restarts Docker, which would take a running container with it.
    assert.ok(at < block.indexOf(runStepName), key);
    const linkLocal = block.indexOf(LINK_LOCAL_STEP);
    if (linkLocal >= 0) assert.ok(at < linkLocal, key);
  }
});

test("the Docker Hub mirror step keeps the runner's Docker settings, retries, and names the tools' proxy image at the mirror", () => {
  const script = readFileSync(
    fileURLToPath(new URL("./ci-docker-hub-mirror.sh", import.meta.url)),
    "utf8",
  );
  const base = `docker.io/cloudflare/sandbox:1@sha256:${"a".repeat(64)}`;
  const proxy = `cloudflare/proxy-everything:abc@sha256:${"b".repeat(64)}`;
  const took = '["https://mirror.gcr.io/"]';
  const run = ({
    config,
    mirrors = took,
    dockerfile = `# Base\nFROM ${base}\nRUN true\n`,
    tool = `var IMAGE = "${proxy}";\n`,
    // How many pulls of an image fail before one works.
    failures = {},
  } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-hub-mirror-"));
    const file = join(dir, "daemon.json");
    if (config !== undefined) writeFileSync(file, config);
    writeFileSync(join(dir, "Dockerfile.sandbox"), dockerfile);
    const plugin = join(dir, "node_modules/@cloudflare/vite-plugin/dist");
    mkdirSync(plugin, { recursive: true });
    writeFileSync(join(plugin, "index.mjs"), tool);
    writeFileSync(join(dir, "github-env"), "");
    for (const [kind, count] of Object.entries(failures))
      writeFileSync(join(dir, `fail-${kind}`), "x".repeat(count));
    mkdirSync(join(dir, "bin"));
    const stub = (name, body) => {
      writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(dir, "bin", name), 0o755);
    };
    stub("sudo", 'exec "$@"');
    stub("sleep", "exit 0");
    stub("systemctl", `echo "$*" >> "${dir}/systemctl"`);
    stub(
      "docker",
      [
        // Only a restarted Docker knows the new settings.
        `[ -f "${dir}/systemctl" ] || exit 1`,
        `if [ "$1" = info ]; then echo '${mirrors}'; exit 0; fi`,
        `echo "$*" >> "${dir}/pulls"`,
        'case "$*" in *proxy-everything*) kind=proxy ;; *) kind=base ;; esac',
        `left="$(cat "${dir}/fail-$kind" 2> /dev/null)"`,
        `[ -z "$left" ] && exit 0`,
        `printf %s "\${left#x}" > "${dir}/fail-$kind"`,
        "exit 1",
      ].join("\n"),
    );
    const result = spawnSync(
      "bash",
      ["-c", script.replace("/etc/docker/daemon.json", file)],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${join(dir, "bin")}:${process.env.PATH}`,
          GITHUB_ENV: join(dir, "github-env"),
        },
      },
    );
    assert.ifError(result.error);
    const read = (name) =>
      existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
    return {
      ...result,
      config: read("daemon.json"),
      systemctl: read("systemctl"),
      pulls: read("pulls").split("\n").filter(Boolean),
      githubEnv: read("github-env"),
    };
  };
  const named = `MINIFLARE_CONTAINER_EGRESS_IMAGE=mirror.gcr.io/${proxy}\n`;

  const fresh = run();
  assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
  assert.deepEqual(JSON.parse(fresh.config), {
    "registry-mirrors": ["https://mirror.gcr.io"],
  });
  assert.equal(fresh.systemctl, "restart docker\n");
  assert.deepEqual(fresh.pulls, [
    `pull --quiet ${base}`,
    `pull --quiet mirror.gcr.io/${proxy}`,
  ]);
  assert.equal(fresh.githubEnv, named);

  const kept = run({
    config: '{"exec-opts":["a=b"],"registry-mirrors":["https://other.test"]}',
  });
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(JSON.parse(kept.config), {
    "exec-opts": ["a=b"],
    "registry-mirrors": ["https://mirror.gcr.io", "https://other.test"],
  });

  const unread = run({ config: "{not json" });
  assert.notEqual(unread.status, 0);
  assert.equal(unread.config, "{not json");
  assert.equal(unread.systemctl, "");

  const ignored = run({ mirrors: "[]" });
  assert.notEqual(ignored.status, 0);
  assert.match(ignored.stdout, /::error::Docker did not come back/);

  // A pull that fails and then works is not a failure.
  const flaky = run({ failures: { base: 4, proxy: 2 } });
  assert.equal(flaky.status, 0, flaky.stdout + flaky.stderr);
  assert.equal(flaky.pulls.length, 8);
  assert.equal(flaky.githubEnv, named);

  const noBase = run({ failures: { base: 5 } });
  assert.notEqual(noBase.status, 0);
  assert.match(noBase.stdout, /::error::Could not get the Sandbox base image/);

  // Without the mirror's copy the tools keep their own name for it.
  const noProxy = run({ failures: { proxy: 5 } });
  assert.equal(noProxy.status, 0, noProxy.stdout + noProxy.stderr);
  assert.equal(noProxy.githubEnv, "");
  assert.match(noProxy.stdout, /::warning::The mirror does not have/);

  for (const [name, changed] of Object.entries({
    "a base image with no digest": { dockerfile: "FROM cloudflare/sandbox:1\n" },
    "a tool that names no proxy image": { tool: "\n" },
    "a tool that names two": {
      tool: `"${proxy}" "${proxy.replace("abc", "def")}"\n`,
    },
  })) {
    const result = run(changed);
    assert.notEqual(result.status, 0, name);
    assert.match(result.stdout, /::error::/, name);
  }
});

/**
 * Runs a step's script in a scratch directory, under `bash -e` (GitHub's
 * default) and `bash -e -o pipefail` (`shell: bash`), with stand-ins: `sudo`
 * runs its command; `ip monitor` stays alive and writes nothing; deleting a
 * probe link is reported into the monitor log only while the monitor is
 * `reporting`; `sysctl -n` answers `sysctlValue`. `monitor` is the recorded
 * monitor process: running, already exited, or never started.
 */
function spawnBashAsync(args, options) {
  return new Promise((resolve) => {
    const child = spawn("bash", args, options);
    let stdout = "";
    let stderr = "";
    let error;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      error = err;
    });
    child.on("close", (status, signal) => {
      resolve({ status, signal, stdout, stderr, error });
    });
  });
}

async function runStep(
  script,
  {
    log = "",
    monitor = "running",
    reporting = true,
    missFirstProbe = false,
    sysctlValue = "1",
    uploadBlocked = false,
  } = {},
) {
  return Promise.all(
    [["-e"], ["-e", "-o", "pipefail"]].map(async (flags) => {
      const dir = mkdtempSync(join(tmpdir(), "link-local-step-"));
      const network = join(dir, "container-network");
      mkdirSync(network, { recursive: true });
      writeFileSync(join(network, "ip-monitor.log"), log);
      mkdirSync(join(dir, "bin"));
      const stub = (name, body) => {
        writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(dir, "bin", name), 0o755);
      };
      stub("sudo", 'exec "$@"');
      stub(
        "ip",
        [
          'case "$*" in',
          "  *monitor*) exec sleep 60 ;;",
          `  "link del morphprobe"*) if [ -f "${dir}/miss-first" ]; then rm "${dir}/miss-first"; exit 0; fi; [ -f "${dir}/reporting" ] && echo "[2026-11-04T00:00:00.000000] Deleted 9: $3@NONE: <BROADCAST,MULTICAST> mtu 1500" >> "$RUNNER_TEMP/container-network/ip-monitor.log" ;;`,
          "esac",
          "exit 0",
        ].join("\n"),
      );
      stub("sysctl", `[ "$1" = -n ] && echo ${sysctlValue}\nexit 0`);
      if (missFirstProbe) writeFileSync(join(dir, "miss-first"), "");
      if (reporting) writeFileSync(join(dir, "reporting"), "");
      // A file where the upload directory should go: the copy cannot be made.
      if (uploadBlocked) writeFileSync(join(dir, "test-results"), "");
      let running = null;
      if (monitor === "running") {
        running = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
        writeFileSync(join(dir, "ip-monitor.pid"), String(running.pid));
      } else if (monitor === "exited") {
        writeFileSync(
          join(dir, "ip-monitor.pid"),
          String(spawnSync("true").pid),
        );
      }
      let result;
      try {
        result = await spawnBashAsync([...flags, "-c", script], {
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${join(dir, "bin")}:${process.env.PATH}`,
            RUNNER_TEMP: dir,
          },
        });
      } finally {
        for (const pid of [
          running?.pid,
          Number(
            readFileSync(join(dir, "ip-monitor.pid"), {
              flag: "a+",
              encoding: "utf8",
            }),
          ),
        ]) {
          try {
            if (pid) process.kill(pid);
          } catch {}
        }
      }
      assert.ifError(result.error);
      const uploaded = join(
        dir,
        "test-results/container-network/ip-monitor.log",
      );
      return {
        shell: `bash ${flags.join(" ")}`,
        ...result,
        recorded: readFileSync(join(network, "ip-monitor.log"), "utf8"),
        uploaded:
          !uploadBlocked && existsSync(uploaded)
            ? readFileSync(uploaded, "utf8")
            : null,
      };
    }),
  );
}

function assertOutcome(results, name, passes, reason) {
  for (const result of results) {
    const said = `${name} (${result.shell}): ${result.stdout}${result.stderr}`;
    assert.equal(result.status === 0, passes, said);
    // A failure comes from the step's own check, never from a pipeline.
    if (!passes) assert.match(result.stdout, reason ?? /::error::/, said);
  }
}

// Lines as `ip -ts -o monitor link address` printed them for a Docker-named
// veth (handoff/2026-11-04/pr363-netchange-experiment/monitor-mode*.log).
const VETH_UP =
  "[2026-11-04T11:32:07.732267] 3: veth3f9a2c1@eth0x: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP group default \    link/ether 4e:0c:26:f5:74:57 brd ff:ff:ff:ff:ff:ff\n";
const VETH_LINK_LOCAL =
  "[2026-11-04T11:32:09.390780] 3: veth3f9a2c1    inet6 fe80::4c0c:26ff:fef5:7457/64 scope link \       valid_lft forever preferred_lft forever\n" +
  "[2026-11-04T11:32:10.735627] Deleted 3: veth3f9a2c1    inet6 fe80::4c0c:26ff:fef5:7457/64 scope link \       valid_lft forever preferred_lft forever\n";
const HOST_LINK_LOCAL =
  "[2026-11-04T11:32:09.358850] 2: eth0    inet6 fe80::5008:3cff:fe8b:cb81/64 scope link \       valid_lft forever preferred_lft forever\n";
const INCOMPLETE = /::error::Container interface evidence is incomplete/;

test("no container is made before the interface monitor is shown to be receiving", async () => {
  const block = withoutComments(jobBlock(workflow, "editor-e2e-container"));
  const { script } = stepScript(block, LINK_LOCAL_STEP);
  const [reported, missedFirst, silent, unset] = await Promise.all([
    runStep(script, { monitor: "none" }),
    runStep(script, { monitor: "none", missFirstProbe: true }),
    runStep(script, { monitor: "none", reporting: false }),
    runStep(script, { monitor: "none", sysctlValue: "0" }),
  ]);
  assertOutcome(reported, "a monitor reporting the probe", true);
  assertOutcome(
    missedFirst,
    "a monitor subscribing just after the first probe",
    true,
  );
  assertOutcome(
    silent,
    "a monitor that never reports the probe",
    false,
    /::error::The interface monitor did not report a probe link/,
  );
  assertOutcome(
    unset,
    "a setting that did not take",
    false,
    /::error::net\.ipv6\.conf\.default\.addr_gen_mode did not take/,
  );
});

test("the link-local check fails a veth that got an address, a run that saw no veth, and an incomplete record", async () => {
  const block = withoutComments(jobBlock(workflow, "editor-e2e-container"));
  const { script } = stepScript(block, LINK_LOCAL_CHECK);
  const cases = [
    ["a veth with no address", { log: VETH_UP }, true],
    [
      "a veth with no address beside a host interface's",
      { log: VETH_UP + HOST_LINK_LOCAL },
      true,
    ],
    [
      "a veth that got a link-local address",
      { log: VETH_UP + VETH_LINK_LOCAL },
      false,
    ],
    ["no veth at all", { log: HOST_LINK_LOCAL }, false],
    // The veth was recorded, then the monitor died: what came after is unknown.
    [
      "a monitor that exited after recording a veth",
      { log: VETH_UP, monitor: "exited" },
      false,
      INCOMPLETE,
    ],
    [
      "a monitor still running but no longer reporting",
      { log: VETH_UP, reporting: false },
      false,
      INCOMPLETE,
    ],
    [
      "a monitor that hit a receive error",
      {
        log:
          VETH_UP + "netlink receive error No buffer space available (105)\n",
      },
      false,
      INCOMPLETE,
    ],
    [
      "a monitor that was never started",
      { log: VETH_UP, monitor: "none" },
      false,
      INCOMPLETE,
    ],
  ];
  const allResults = await Promise.all(
    cases.map(([, setup]) => runStep(script, setup)),
  );
  for (let i = 0; i < cases.length; i += 1) {
    const [name, , passes, reason] = cases[i];
    const results = allResults[i];
    assertOutcome(results, name, passes, reason);
    for (const result of results) {
      // The monitor stopped before the copy: byte for byte what it wrote.
      assert.equal(
        result.uploaded,
        result.recorded,
        `${name} (${result.shell}): the record must be copied for the upload`,
      );
    }
  }
});

test("a record that cannot be kept fails a passing check, and leaves a failing check's error as it was", async () => {
  const block = withoutComments(jobBlock(workflow, "editor-e2e-container"));
  const { script } = stepScript(block, LINK_LOCAL_CHECK);
  const NOT_KEPT = /::error::The container interface record could not be kept/;
  const [passingResults, failingResults] = await Promise.all([
    runStep(script, { log: VETH_UP, uploadBlocked: true }),
    runStep(script, { log: VETH_UP + VETH_LINK_LOCAL, uploadBlocked: true }),
  ]);
  for (const result of passingResults) {
    const said = `${result.shell}: ${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1, said);
    assert.match(result.stdout, NOT_KEPT, said);
  }
  for (const result of failingResults) {
    const said = `${result.shell}: ${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1, said);
    assert.match(
      result.stdout,
      /::error::A container veth got an IPv6 link-local address/,
      said,
    );
    assert.match(result.stdout, NOT_KEPT, said);
  }
});

test("the interface record lives outside test-results/, which Playwright empties when the run starts", () => {
  const block = withoutComments(jobBlock(workflow, "editor-e2e-container"));
  for (const name of [LINK_LOCAL_STEP, LINK_LOCAL_CHECK]) {
    const { script } = stepScript(block, name);
    assert.match(script, /^dir="\$RUNNER_TEMP\/container-network"$/m, name);
    assert.doesNotMatch(script, /^dir=test-results/m, name);
  }
});

test("the six client shards must be the client lane, and the acceptance job checks every shard's client lane verdict", () => {
  const shards = withoutComments(jobBlock(workflow, "editor-e2e-local-preview"));
  const run = /- name: Editor end-to-end\n {8}env:\n((?: {10}.*\n)+) {8}run: (.*)\n/.exec(shards);
  assert.ok(run, "the shard job runs the editor end-to-end step");
  assert.match(run[1], /^ {10}MORPH_E2E_REQUIRE_CLIENT_LANE: "1"$/m);
  assert.doesNotMatch(run[1], /MORPH_E2E_PREVIEW_RUNTIME|MORPH_E2E_RECORD_PREVIEW_RUNTIME|MORPH_E2E_TRANSPORT/);
  assert.match(run[1], /^ {10}MORPH_E2E_REPORT_PATH: test-results\/shard-\$\{\{ matrix\.shard \}\}\.json$/m);
  assert.equal(run[2], "exec node scripts/run-editor-e2e.mjs --shard=${{ matrix.shard }}/6");
  assert.doesNotMatch(shards, /MORPH_E2E_PREVIEW_RUNTIME/);

  const acceptance = withoutComments(jobBlock(workflow, "editor-e2e-acceptance"));
  const download = acceptance.indexOf("pattern: editor-e2e-results-*\n");
  const check = acceptance.indexOf(
    "- name: Check every shard ran the client lane on Starter 31\n        run: node scripts/e2e-client-lane-guard.mjs client-lane-verdicts shard-artifacts\n",
  );
  assert.ok(download >= 0, "the acceptance job downloads every shard's results");
  assert.ok(check > download, "the acceptance job checks the client lane verdicts after downloading them");
});

test("every job that generates the Theme types or runs a Theme installs the Start toolchain right after the app's dependencies", () => {
  // `pnpm typecheck`, `test`, `build` and `dev` all run the Theme type
  // generator, which reads the Start toolchain's own install, and every
  // local Live Preview and Theme build links a workspace to it. A job that
  // skipped this step would fail at the generator on a clean runner.
  const uses = jobKeys(workflow).filter((key) => {
    const block = withoutComments(jobBlock(workflow, key));
    return /pnpm (?:typecheck|build|test )|run-editor-e2e\.mjs|run-start-preview-shard\.mjs/.test(
      block,
    );
  });
  assert.deepEqual(uses.sort(), [
    "editor-e2e-container",
    "editor-e2e-container-astro",
    "editor-e2e-container-presentation-ack",
    "editor-e2e-container-preview",
    "editor-e2e-container-publish",
    "editor-e2e-container-render-modes",
    "editor-e2e-container-starter-publish",
    "editor-e2e-full-start",
    "editor-e2e-local-preview",
    "validate-build",
    "validate-test-shard",
    "validate-typecheck",
  ]);
  for (const key of jobKeys(workflow)) {
    const block = withoutComments(jobBlock(workflow, key));
    const steps = [...block.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
    const at = steps.indexOf("Install the Start Theme toolchain");
    if (!uses.includes(key)) {
      assert.equal(at, -1, `${key} does not need the Start toolchain`);
      continue;
    }
    assert.equal(
      steps[at - 1],
      "Install dependencies",
      `${key} installs the Start toolchain right after pnpm install`,
    );
    assert.match(
      stepBlock(block, "Install the Start Theme toolchain"),
      /^ {8}run: pnpm toolchain:start$/m,
      key,
    );
  }
  // The script installs the image's lockfile, and no package's install
  // script runs (sandbox-install-isolation.test.ts pins the same for every
  // install Morph makes).
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(
    pkg.scripts["toolchain:start"],
    "npm ci --ignore-scripts --prefix sandbox/toolchains/tanstack-start-1.170 --no-audit --no-fund --include=optional && node scripts/check-start-binding.mjs",
  );
});

test("the Sandbox prerender smoke is its own job: the repository's launcher, a 15 minute timeout, and none of the container E2E setup", () => {
  assert.deepEqual(jobCheckNames(workflow, "sandbox-prerender-smoke"), [
    SANDBOX_PRERENDER_SMOKE_CHECK,
  ]);
  const block = withoutComments(jobBlock(workflow, "sandbox-prerender-smoke"));
  assert.match(block, /^ {4}runs-on: ubuntu-24\.04$/m);
  assert.match(block, /^ {4}timeout-minutes: 15$/m);
  const steps = [...block.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(steps, [
    "Checkout",
    "Setup pnpm",
    "Setup Node.js",
    "Install dependencies",
    "Ask the Docker Hub mirror first",
    "Run the Sandbox prerender smoke",
  ]);
  const start = block.indexOf("- name: Run the Sandbox prerender smoke");
  const step = block.slice(start);
  assert.match(step, /^ {8}run: pnpm test:sandbox-prerender$/m);
  // Its two inner timeouts leave room for checkout, install and the image's
  // first build inside the job's 15 minutes.
  const seconds = (name) =>
    Number(new RegExp(name + ": \"([0-9]+)\"").exec(step)?.[1]);
  assert.ok(seconds("MORPH_SANDBOX_SMOKE_BUILD_S") + seconds("MORPH_SANDBOX_SMOKE_TEST_S") <= 13 * 60);
  // Nothing of the container E2E jobs' setup, no continue-on-error, and the
  // launcher is the very script the package runs.
  assert.doesNotMatch(block, /playwright|continue-on-error|run-container-e2e|addr_gen_mode/);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["test:sandbox-prerender"], "node scripts/sandbox-prerender-smoke.mjs");
});

test("every Chromium install reads only the runner's signed Ubuntu sources, security included, and only for that step", () => {
  const installers = jobKeys(workflow).filter((key) =>
    withoutComments(jobBlock(workflow, key)).includes(
      "- name: Install Chromium for Playwright",
    ),
  );
  // The seven container jobs: the only jobs that still install Chromium on the
  // host. The two Docker-free shard jobs run in the Playwright image.
  assert.deepEqual(
    [...installers].sort(),
    [
      "editor-e2e-container",
      "editor-e2e-container-astro",
      "editor-e2e-container-presentation-ack",
      "editor-e2e-container-preview",
      "editor-e2e-container-publish",
      "editor-e2e-container-render-modes",
      "editor-e2e-container-starter-publish",
    ],
    "every job that installs Chromium on the host",
  );
  const steps = installers.map((key) => {
    const block = withoutComments(jobBlock(workflow, key));
    const install = block.indexOf("- name: Install Chromium for Playwright");
    return { key, step: block.slice(install, block.indexOf("\n      - name:", install)) };
  });
  for (const { key, step } of steps) {
    const scope = step.indexOf("sudo tee /etc/apt/apt.conf.d/81-ci-ubuntu-sources-only");
    const install = step.indexOf("playwright install --with-deps chromium");
    assert.ok(scope > 0 && scope < install, `${key} must scope apt before installing`);
    // The scope: no main list, and a parts directory holding only ubuntu.sources.
    assert.ok(step.includes(`'Dir::Etc::SourceList "/dev/null";' 'Dir::Etc::SourceParts "/etc/apt/ci-ubuntu-sources.d";'`), key);
    assert.ok(step.includes('sudo install -m 0644 "$ubuntu_sources" /etc/apt/ci-ubuntu-sources.d/ubuntu.sources'), key);
    assert.ok(step.includes("ubuntu_sources=/etc/apt/sources.list.d/ubuntu.sources"), key);
    // Refused, not narrowed, unless every stanza is signed by the Ubuntu
    // archive keyring and a security suite is among them.
    assert.ok(step.includes("grep -cx 'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg'"), key);
    assert.ok(step.includes("grep -Eq '^Suites:.* [a-z]+-security( |$)'"), key);
    // Removed again on the way out, whatever the install did.
    assert.ok(step.indexOf("trap 'sudo rm -f /etc/apt/apt.conf.d/81-ci-ubuntu-sources-only' EXIT") < scope, key);
    // The retry rule, the timeouts and the install itself are unchanged.
    assert.ok(step.includes("setsid timeout --kill-after=15s 240 pnpm exec playwright install --with-deps chromium"), key);
    assert.ok(step.includes(`printf '%s\\n' 'Acquire::Retries "3";'`), key);
    assert.match(step, /timeout-minutes: 15\n/);
  }
  // One installation, the same in every job.
  assert.equal(new Set(steps.map(({ step }) => step)).size, 1);
});

/**
 * The Docker-free E2E shard jobs run in the official Playwright image instead
 * of installing Chromium through apt. The image's browsers are the build its
 * own tag names, so the tag must be the exact Playwright version the lockfile
 * installs; a Playwright upgrade without an image bump must fail here.
 */
const PLAYWRIGHT_IMAGE_JOBS = ["editor-e2e-local-preview", "editor-e2e-full-start"];
const PLAYWRIGHT_IMAGE = /^ {4}container:\n {6}image: (mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-noble)\n {6}options: --init --ipc=host\n/m;

function lockedPlaywrightVersions() {
  const lock = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
  const versions = {
    // The lockfile lists a package in both `packages:` and `snapshots:`.
    core: [...new Set([...lock.matchAll(/^ {2}playwright-core@(\d+\.\d+\.\d+):$/gm)].map((m) => m[1]))],
    test: [...new Set([...lock.matchAll(/^ {2}'@playwright\/test@(\d+\.\d+\.\d+)':$/gm)].map((m) => m[1]))],
  };
  return versions;
}

test("Docker-free E2E jobs run in the Playwright image whose tag matches the lockfile", () => {
  const { core, test: playwrightTest } = lockedPlaywrightVersions();
  assert.equal(core.length, 1, "the lockfile pins one playwright-core");
  assert.equal(playwrightTest.length, 1, "the lockfile pins one @playwright/test");
  assert.equal(core[0], playwrightTest[0], "playwright-core and @playwright/test agree");
  const locked = core[0];
  for (const key of PLAYWRIGHT_IMAGE_JOBS) {
    const block = withoutComments(jobBlock(workflow, key));
    const image = PLAYWRIGHT_IMAGE.exec(block);
    assert.ok(image, `${key} runs in the Playwright image with --init --ipc=host`);
    assert.equal(image[2], locked, `${key}: the image tag must equal the lockfile's Playwright version`);
  }
  // Every Playwright image tag anywhere in the workflow is the locked one.
  // Any reference, whatever its tag form (`v1.2.3-noble`, `latest`, a digest).
  const tags = [...withoutComments(workflow).matchAll(/mcr\.microsoft\.com\/playwright([:@][^\s"']*)?/g)];
  assert.ok(tags.length >= PLAYWRIGHT_IMAGE_JOBS.length);
  for (const [, tag] of tags) {
    assert.equal(tag, `:v${locked}-noble`, "a Playwright image tag that differs from the lockfile");
  }
  // Only the two shard jobs move: the acceptance and Docker jobs do not.
  const inImage = jobKeys(workflow).filter((key) =>
    withoutComments(jobBlock(workflow, key)).includes("mcr.microsoft.com/playwright:"),
  );
  assert.deepEqual(inImage, PLAYWRIGHT_IMAGE_JOBS);
});

test("no job in the Playwright image runs `playwright install` or apt", () => {
  const inImage = jobKeys(workflow).filter((key) =>
    withoutComments(jobBlock(workflow, key)).includes("mcr.microsoft.com/playwright:"),
  );
  assert.deepEqual(inImage, PLAYWRIGHT_IMAGE_JOBS);
  for (const key of inImage) {
    const block = withoutComments(jobBlock(workflow, key));
    assert.doesNotMatch(block, /playwright install/, `${key} must not install browsers`);
    assert.doesNotMatch(block, /\bapt(?:-get|-cache)?\b|\bdpkg\b|apt-mirrors|\bsudo\b/, `${key} must not use apt or sudo`);
    assert.doesNotMatch(block, /Install Chromium for Playwright|actions\/cache@/, `${key}`);
    assert.doesNotMatch(block, /ms-playwright/, `${key} must not restore or cache browsers`);
  }
});

test("Astro container matrix runs every exact target with its own report and handover", async () => {
  const job = withoutComments(jobBlock(workflow, "editor-e2e-container-astro"));
  const shards = ASTRO_TARGETS.map((file) => file.slice(0, -4));
  assert.deepEqual(
    jobCheckNames(workflow, "editor-e2e-container-astro"),
    shards.map((shard) => "Editor E2E container " + shard),
  );
  assert.match(job, /^    needs: validate-typecheck$/m);
  assert.match(job, /^      fail-fast: false$/m);
  assert.doesNotMatch(job, /continue-on-error|--grep|--retries/);
  assert.ok(job.includes("run: pnpm toolchain:astro"));
  assert.ok(job.includes("MORPH_ASTRO_THEMES=1"));
  for (const flag of [
    "MORPH_ASTRO_THEMES",
    "MORPH_E2E_ASTRO_PARSER",
    "MORPH_E2E_LOCK",
  ]) {
    assert.ok(job.includes(flag + ': "1"'));
  }
  let count = 0;
  for (const file of ASTRO_TARGETS) {
    const { TARGET } = await import("./container-acceptance-targets/" + file);
    count += TARGET.titles.length;
    assert.ok(
      job.includes(
        [
          "          - astro: " + file.slice(0, -4),
          "            spec: e2e/" + TARGET.file,
          "            target: scripts/container-acceptance-targets/" + file,
        ].join("\n"),
      ),
      file,
    );
  }
  assert.equal(count, 43);
  const steps = [
    'exec node scripts/run-container-e2e-isolated.mjs scripts/run-editor-e2e.mjs "${{ matrix.spec }}"',
    'node scripts/check-container-acceptance.mjs test-results/astro.json "${{ matrix.target }}"',
    'node scripts/check-container-run-handover.mjs "$RUNNER_TEMP/astro-handover.json" "${{ matrix.spec }}"',
  ];
  let previous = -1;
  for (const step of steps) {
    const at = job.indexOf(step);
    assert.ok(at > previous, step);
    previous = at;
  }
});

test("the jobs that start at once fit the 20 runners, and only short ones wait", () => {
  const needs = (key) =>
    /^ {4}needs: (.+)$/m.exec(withoutComments(jobBlock(workflow, key)))?.[1];
  const first = jobKeys(workflow).filter((key) => needs(key) === undefined);
  const started = first.reduce(
    (sum, key) => sum + jobCheckNames(workflow, key).length,
    0,
  );
  // One more, and a 20 minute job could be the one left waiting for a runner.
  assert.ok(started <= 20, `${started} jobs start at once`);
  // A cap of its own would keep a job waiting beside idle runners.
  assert.doesNotMatch(withoutComments(workflow), /max-parallel/);
  const waiting = jobKeys(workflow).filter(
    (key) => needs(key) === "validate-typecheck",
  );
  assert.deepEqual(waiting, [
    "validate-build",
    "editor-e2e-container-presentation-ack",
    "editor-e2e-container-astro",
    "sandbox-prerender-smoke",
  ]);
  // ship waits for them while the typecheck is green and they are absent.
  for (const key of waiting)
    for (const name of jobCheckNames(workflow, key))
      assert.deepEqual(CHECK_DEPENDENCIES[name], ["Validation typecheck"]);
});

test("Start report aggregation skips automatic pnpm caching without pnpm installed", () => {
  const block = withoutComments(jobBlock(workflow, "editor-e2e-full-start-acceptance"));
  assert.match(block, /uses: actions\/setup-node@v5\s+with:\s+node-version: 22\s+package-manager-cache: false/);
});
