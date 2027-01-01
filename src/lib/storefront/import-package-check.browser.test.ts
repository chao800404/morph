// @vitest-environment node
import { resolve } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";
import { startDependencyFixtureFiles } from "./compiler/theme-dependency-install.test-support";

it("answers in a browser, where Node's own modules are not there", async () => {
  const built = await build({
    configFile: false,
    logLevel: "silent",
    resolve: { alias: { "@": resolve("src") } },
    build: {
      write: false,
      minify: false,
      lib: {
        entry: resolve("src/lib/storefront/import-package-check.ts"),
        formats: ["es"],
        fileName: "check",
      },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const output = Array.isArray(built) ? built[0]! : built;
  if (!("output" in output)) throw Error("Vite is watching");
  const { code } = output.output[0];
  expect(code).not.toMatch(/^import /m);

  const { importPackageRefusal } = await import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
  const files = startDependencyFixtureFiles().map((file) => ({
    path: file.path,
    content: file.content,
    size: file.content.length,
  }));
  await expect(
    importPackageRefusal(files, "tanstack-start", true),
  ).resolves.toBeNull();
}, 60_000);
