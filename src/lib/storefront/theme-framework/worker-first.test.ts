import { expect, it } from "vitest";
import { isPagesRunWorkerFirstList, isWorkerFirstList, workerFirst } from "./worker-first";
it("dispatches only the selected directory, including encoded spellings", () => {
  const rules = ["/content/*"];
  expect(isWorkerFirstList(rules)).toBe(true);
  for (const path of ["/content/intro/welcome.webm", "/%63ontent/welcome.webm"])
    expect(workerFirst(rules, path)).toBe(true);
  for (const path of [
    "/content-other/file",
    "/assets/content/file",
    "/content",
  ])
    expect(workerFirst(rules, path)).toBe(false);
  for (const bad of [
    true,
    [],
    ["/*"],
    ["//a/*"],
    ["/../*"],
    ["/a/*/b"],
    ["!/x/*"],
    ["/a/%2f/*"],
  ])
    expect(isWorkerFirstList(bad)).toBe(false);
});

it("fails closed to Worker on double-encoded, separator-encoded, or traversal paths with Pages exclusions", () => {
  const pagesRules = ["/*", "!/_astro/*", "!/favicon.svg"];
  expect(isPagesRunWorkerFirstList(pagesRules)).toBe(true);
  expect(workerFirst(pagesRules, "/_astro/app.js")).toBe(false);
  expect(workerFirst(pagesRules, "/%255fastro/app.js")).toBe(true);
  expect(workerFirst(pagesRules, "/_astro/../admin/stats")).toBe(true);
  expect(workerFirst(pagesRules, "/_astro%2fapp.js")).toBe(true);
  expect(workerFirst(pagesRules, "/_astro\\app.js")).toBe(true);
});
