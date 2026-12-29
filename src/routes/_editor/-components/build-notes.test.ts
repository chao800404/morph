import { describe, expect, it } from "vitest";

import { incompleteBuildNotes, takeNewBuildNotes } from "./build-notes";

const messages = (diagnostics: unknown, shown = new Set<string>()) =>
  takeNewBuildNotes(diagnostics, shown).map(({ message }) => message);

describe("the notes of a successful build", () => {
  it("returns each note once per session", () => {
    const shown = new Set<string>();
    const first = { warnings: [{ code: "A", message: "one" }] };
    expect(messages(first, shown)).toEqual(["one"]);
    expect(messages(first, shown)).toEqual([]);
    expect(
      messages({ warnings: [{ message: "one" }, { message: "two" }] }, shown),
    ).toEqual(["two"]);
  });

  it("repeats, until dismissed, that steps of the build script were not run", () => {
    const shown = new Set<string>();
    const build = {
      warnings: [
        { code: "NATIVE_BUILD_STEPS_NOT_RUN", message: "not run" },
        { code: "A", message: "one" },
      ],
    };
    expect(takeNewBuildNotes(build, shown)).toEqual([
      { key: "not run", message: "not run", incomplete: true },
      { key: "one", message: "one", incomplete: false },
    ]);
    expect(messages(build, shown)).toEqual(["not run"]);
    expect(incompleteBuildNotes(build)).toEqual(["not run"]);
    expect(incompleteBuildNotes({ warnings: [{ code: "A", message: "one" }] })).toEqual([]);
    expect(incompleteBuildNotes(null)).toEqual([]);
  });

  it("leaves the notes that ask nothing of the author to the build log", () => {
    expect(
      messages({
        warnings: [
          { code: "NATIVE_PACKAGE_MANAGER_CONFIG_IGNORED", message: ".npmrc" },
          { code: "NATIVE_ENV_EXAMPLE_IGNORED", message: ".env.example" },
          { code: "NATIVE_ROUTE_SERVED_BY_MORPH", message: "route" },
        ],
      }),
    ).toEqual(["route"]);
  });

  it("has nothing to say about a build without readable warnings", () => {
    for (const diagnostics of [
      null,
      undefined,
      "text",
      {},
      { warnings: "one" },
      { warnings: [null, "one", {}, { message: "" }, { message: 3 }] },
    ]) {
      expect(messages(diagnostics)).toEqual([]);
    }
  });
});
