import { expect, it } from "vitest";

import { themeRevisionMessage } from "./theme-revision-message";

it.each([
  [["src/a/home.tsx"], [], "Edited home.tsx"],
  [["src/home.tsx", "src/home.css"], [], "Edited home.tsx and home.css"],
  [["a.ts", "b.ts", "c.ts"], [], "Edited a.ts and 2 more files"],
  [[], ["src/old.ts"], "Deleted old.ts"],
  [["a.ts"], ["b.ts"], "Edited a.ts. Deleted b.ts"],
  [[], [], "Saved changes"],
])("names a change of %j and %j", (saved, deleted, message) => {
  expect(themeRevisionMessage(saved, deleted)).toBe(message);
});
