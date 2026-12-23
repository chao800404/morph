import { describe, expect, it } from "vitest";

import { takeNewBuildNotes } from "./build-notes";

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
