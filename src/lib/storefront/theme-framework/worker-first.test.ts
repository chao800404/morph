import { expect, it } from "vitest";
import { isWorkerFirstList, workerFirst } from "./worker-first";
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
