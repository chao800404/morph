import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXPECTED_CI_CHECKS } from "./ci-required-checks.mjs";
import {
  findTestedRun,
  parseCommit,
  testedTreeArtifactName,
} from "./ci-tested-tree.mjs";
import { jobBlock, jobKeys, withoutComments } from "./ci-workflow.mjs";

const read = (/** @type {string} */ file) =>
  readFileSync(
    new URL(`../.github/workflows/${file}`, import.meta.url),
    "utf8",
  );
const ci = read("ci.yml");
const main = read("main.yml");

const TREE = "a".repeat(40);
const HEAD = "b".repeat(40);
const BASE = "c".repeat(40);

const green = () =>
  EXPECTED_CI_CHECKS.map((name) => ({ name, conclusion: "success" }));
const run = (over = {}) => ({
  event: "pull_request",
  path: ".github/workflows/ci.yml",
  head_sha: HEAD,
  status: "completed",
  conclusion: "success",
  ...over,
});
const artifact = (over = {}, from = {}) => ({
  name: testedTreeArtifactName(TREE),
  workflow_run: {
    id: 7,
    repository_id: 1,
    head_repository_id: 1,
    head_sha: HEAD,
    ...from,
  },
  ...over,
});

/** GitHub's answers, by the path asked for. */
function github({
  artifacts = [artifact()],
  theRun = run(),
  jobs = green(),
} = {}) {
  return async (/** @type {string} */ asked) => {
    const url = new URL(asked, "http://api/");
    if (url.pathname === "/actions/artifacts") {
      return {
        artifacts: artifacts.filter(
          (a) => a.name === url.searchParams.get("name"),
        ),
      };
    }
    if (url.pathname === "/actions/runs/7") return theRun;
    if (url.pathname === "/actions/runs/7/jobs") {
      const size = Number(url.searchParams.get("per_page"));
      const page = Number(url.searchParams.get("page"));
      return { jobs: jobs.slice((page - 1) * size, page * size) };
    }
    throw new Error(`unexpected request ${asked}`);
  };
}
const find = (answers = {}, over = {}) =>
  findTestedRun({
    tree: TREE,
    parents: [BASE, HEAD],
    get: github(answers),
    ...over,
  });

test("a green pull request run on exactly the merged files is proof", async () => {
  assert.equal(await find(), 7);
  // Matrix legs beyond one page of the API are read too.
  const padded = [
    ...Array.from({ length: 150 }, (_, i) => ({
      name: `other ${i}`,
      conclusion: "success",
    })),
    ...green(),
  ];
  assert.equal(await find({ jobs: padded }), 7);
});

test("anything short of that is not", async () => {
  /** @type {[string, any, any?][]} */
  const cases = [
    ["no record", { artifacts: [] }],
    ["files that differ", {}, { tree: "d".repeat(40) }],
    ["a head this commit did not merge", {}, { parents: [BASE] }],
    ["a fork's run", { artifacts: [artifact({}, { head_repository_id: 2 })] }],
    [
      "a record without its run",
      { artifacts: [artifact({ workflow_run: null })] },
    ],
    ["a push run", { theRun: run({ event: "push" }) }],
    ["another workflow", { theRun: run({ path: ".github/workflows/x.yml" }) }],
    ["a run of another head", { theRun: run({ head_sha: BASE }) }],
    [
      "an unfinished run",
      { theRun: run({ status: "in_progress", conclusion: null }) },
    ],
    ["a failed run", { theRun: run({ conclusion: "failure" }) }],
    ["a cancelled run", { theRun: run({ conclusion: "cancelled" }) }],
  ];
  for (const [what, answers, over] of cases) {
    assert.equal(await find(answers, over), null, what);
  }
});

test("every check a merge requires must have reported success, once", async () => {
  for (const name of EXPECTED_CI_CHECKS) {
    assert.equal(
      await find({ jobs: green().filter((j) => j.name !== name) }),
      null,
      name,
    );
    for (const conclusion of [
      "failure",
      "skipped",
      "cancelled",
      "neutral",
      null,
    ]) {
      const jobs = green().map((j) =>
        j.name === name ? { name, conclusion } : j,
      );
      assert.equal(await find({ jobs }), null, `${name}: ${conclusion}`);
    }
  }
  assert.equal(await find({ jobs: [...green(), green()[0]] }), null);
});

test("the tree and parents come from the commit object", () => {
  const commit = `tree ${TREE}\nparent ${BASE}\nparent ${HEAD}\nauthor A <a@b> 1 +0000\n\ntree ${BASE}\nparent ${TREE}\n`;
  assert.deepEqual(parseCommit(commit), { tree: TREE, parents: [BASE, HEAD] });
  assert.throws(
    () => parseCommit("author A <a@b> 1 +0000\n\nx"),
    /names no tree/,
  );
});

test("a lookup that fails says the suite must run, and does not fail itself", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(500).end();
  });
  await new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(null)),
  );
  const { port } = /** @type {import("node:net").AddressInfo} */ (
    server.address()
  );
  const dir = mkdtempSync(path.join(tmpdir(), "ci-tested-tree-"));
  const output = path.join(dir, "output");
  try {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./ci-tested-tree.mjs", import.meta.url))],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          ...process.env,
          GITHUB_API_URL: `http://127.0.0.1:${port}`,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "o/r",
          GITHUB_TOKEN: "t",
        },
      },
    );
    let said = "";
    child.stdout.on("data", (chunk) => (said += chunk));
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0, said);
    assert.match(said, /::warning::The lookup failed, so the suite runs/);
    assert.equal(readFileSync(output, "utf8"), "proven=false\n");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main runs the whole of ci.yml unless the lookup said it is proven", () => {
  assert.deepEqual(jobKeys(main), ["tested-tree", "suite", "package-cache"]);
  assert.match(main, /^on:\n {2}push:\n {4}branches:\n {6}- main\n\n/m);
  const suite = withoutComments(jobBlock(main, "suite"));
  assert.match(suite, /^ {4}needs: tested-tree$/m);
  // `!cancelled()`: without it a failed lookup would skip the suite.
  assert.ok(
    suite.includes(
      "    if: ${{ !cancelled() && needs.tested-tree.outputs.proven != 'true' }}\n",
    ),
  );
  assert.match(suite, /^ {4}uses: \.\/\.github\/workflows\/ci\.yml$/m);
  const lookup = withoutComments(jobBlock(main, "tested-tree"));
  assert.ok(lookup.includes("proven: ${{ steps.lookup.outputs.proven }}\n"));
  assert.match(lookup, /^ {8}run: node scripts\/ci-tested-tree\.mjs$/m);
  assert.match(
    lookup,
    /^ {4}permissions:\n {6}contents: read\n {6}actions: read$/m,
  );
  assert.doesNotMatch(withoutComments(main), /continue-on-error|: write/);
});

test("a pull request cannot skip anything on the strength of an earlier run", () => {
  const text = withoutComments(ci);
  assert.match(text, /^on:\n {2}pull_request:\n {2}workflow_call:\n\n/m);
  // The only word of it here is the record a pull request run leaves.
  assert.doesNotMatch(text, /proven|ci-tested-tree\.mjs/);
  assert.doesNotMatch(text, /needs\.tested-tree/);
  for (const key of jobKeys(ci)) {
    const condition = /^ {4}if: (.+)$/m.exec(
      withoutComments(jobBlock(ci, key)),
    );
    if (condition) assert.equal(condition[1], "always()", key);
  }
});

test("a pull request run records the tree it checked out", () => {
  const job = withoutComments(jobBlock(ci, "architecture-guards"));
  const step = job.slice(
    job.indexOf("- name: Record which files this run tests"),
    job.indexOf("- name: Check LIKE is spelled in one module"),
  );
  assert.equal(
    [...step.matchAll(/if: github\.event_name == 'pull_request'\n/g)].length,
    2,
  );
  assert.ok(step.includes("tree=$(git rev-parse 'HEAD^{tree}')\n"));
  assert.ok(
    step.includes(
      `echo "name=${testedTreeArtifactName("$tree")}" >> "$GITHUB_OUTPUT"\n`,
    ),
  );
  assert.ok(step.includes("name: ${{ steps.tested-tree.outputs.name }}\n"));
  assert.match(step, /uses: actions\/upload-artifact@v6\n/);
  assert.match(step, /overwrite: true\n/);
});
