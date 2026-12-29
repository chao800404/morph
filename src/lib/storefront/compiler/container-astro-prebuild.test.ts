import { expect, it, vi } from "vitest";
import { runContainerAstroPrebuild } from "./container-astro-prebuild";

it("validates every path before launch and stops after an unsuccessful generator", async () => {
  const exec = vi.fn(async () => ({ success: false }));
  const run = (path: string) => runContainerAstroPrebuild({ exec }, "/workspace", ["scripts/a.js", path], () => 2000);
  expect(await run("scripts/x.js;echo x")).toBe(false);
  expect(exec).not.toHaveBeenCalled();
  expect(await run("scripts/b.mjs")).toBe(false);
  expect(exec).toHaveBeenCalledTimes(1);
});
