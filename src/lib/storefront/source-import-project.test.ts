import { expect, it } from "vitest";
import { checkImportProject } from "./source-import";

const check = (files: Record<string, string>) =>
  checkImportProject(
    Object.entries(files).map(([path, text]) => ({
      path,
      read: async () => new TextEncoder().encode(text),
    })),
  );
const uses = (...names: string[]) =>
  JSON.stringify({
    dependencies: Object.fromEntries(names.map((name) => [name, "1.0.0"])),
  });

it("takes an Astro and a TanStack Start site, in a folder or not", async () => {
  await check({ "package.json": uses("astro"), "astro.config.mjs": "" });
  await check({
    "shop/package.json": uses("astro"),
    "shop/astro.config.ts": "",
    "__MACOSX/shop/._package.json": "",
  });
  await check({
    "shop/package.json": uses(
      "@tanstack/react-start",
      "@tanstack/react-router",
    ),
    "shop/src/router.tsx": "",
    "shop/src/routes/__root.tsx": "",
  });
});

it.each([
  [{ "a/package.json": uses("next") }, "another framework: Next.js"],
  [{ "package.json": uses("nuxt") }, "another framework: Nuxt"],
  [{ "package.json": uses("vite", "react") }, "not an Astro or a TanStack"],
  [{ "package.json": "{oops" }, "not an Astro or a TanStack"],
  [{ "trip/1.jpg": "", "trip/2.jpg": "" }, "there is no package.json"],
  [{ "package.json": uses("astro") }, "no astro.config"],
  [{ "package.json": uses("@tanstack/react-start") }, "needs src/router.tsx"],
  [
    { "package.json": "{}", "apps/web/astro.config.mjs": "" },
    "in the folder apps/web",
  ],
  [
    { "package.json": "{}", "node_modules/x/astro.config.mjs": "" },
    "not an Astro or a TanStack",
  ],
])("says what else it is: %j", async (files, reason) => {
  await expect(check(files as Record<string, string>)).rejects.toThrow(reason);
});
