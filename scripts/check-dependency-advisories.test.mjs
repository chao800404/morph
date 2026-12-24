import assert from "node:assert/strict";
import { test } from "node:test";
import {
  judgeAdvisories,
  readNpmAudit,
  readPnpmAudit,
} from "./check-dependency-advisories.mjs";

const advisory = {
  place: "app",
  advisory: "GHSA-aaaa-bbbb-cccc",
  package: "left",
  severity: "high",
  title: "Bad",
  fixed: ">=2",
};
const accepted = {
  advisory: advisory.advisory,
  package: "left",
  reviewBy: "2026-12-31",
  reason: "not reached",
};
const judge = (found, list, today = "2026-12-25") =>
  judgeAdvisories({ found, accepted: list, today });

test("an unjudged high or critical advisory fails, a lower one does not", () => {
  assert.equal(judge([advisory], []).length, 1);
  assert.equal(judge([{ ...advisory, severity: "critical" }], []).length, 1);
  assert.deepEqual(judge([{ ...advisory, severity: "moderate" }], []), []);
});

test("an accepted one passes until its day, for its own package only", () => {
  assert.deepEqual(judge([advisory], [accepted]), []);
  assert.deepEqual(judge([advisory], [accepted], "2026-12-31"), []);
  assert.match(judge([advisory], [accepted], "2027-01-01")[0], /look again/);
  assert.equal(
    judge([{ ...advisory, package: "right" }, advisory], [accepted]).length,
    1,
  );
});

test("an entry nothing needs any more is named", () => {
  assert.match(judge([], [accepted])[0], /no longer found/);
});

test("both tools' reports are read the same way", () => {
  assert.deepEqual(
    readPnpmAudit({
      advisories: {
        1: {
          github_advisory_id: advisory.advisory,
          module_name: "left",
          severity: "high",
          title: "Bad",
          patched_versions: ">=2",
        },
      },
    }),
    [
      {
        advisory: advisory.advisory,
        package: "left",
        severity: "high",
        title: "Bad",
        fixed: ">=2",
      },
    ],
  );
  assert.deepEqual(
    readNpmAudit({
      vulnerabilities: {
        user: { via: ["left"] },
        left: {
          via: [
            {
              name: "left",
              severity: "high",
              title: "Bad",
              range: "<2",
              url: `https://github.com/advisories/${advisory.advisory}`,
            },
          ],
        },
      },
    }).map((entry) => [entry.advisory, entry.package, entry.severity]),
    [[advisory.advisory, "left", "high"]],
  );
});
