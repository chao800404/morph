import { describe, expect, it } from "vitest";
import {
  nativeStartPages,
  nativeStartSpa,
  startPageEdit,
} from "./native-start-ssg";
import { nativeHtmlAssets } from "./native-start-proof";

const files = (options: string) => [
  {
    path: "vite.config.ts",
    content: `import {defineConfig} from "vite";
import {cloudflare} from "@cloudflare/vite-plugin";
import {tanstackStart as start} from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
export default defineConfig({plugins:[cloudflare(),start({${options}}),react()]});`,
  },
];

describe("native Start SPA shell evidence", () => {
  it("matches the official defaults and never lets the SSG toggle erase spa", () => {
    const input = files("spa:{}");
    expect(nativeStartSpa(input)).toEqual({
      maskPath: "/",
      artifactPath: "runtime/client/_shell.html",
      paths: [],
    });
    expect(startPageEdit(input[0]!.content, "/about")).toBeNull();
  });

  it("keeps the mask separate from the output path and fixed pages", () => {
    const input =
      files(`spa:{enabled:true,maskPath:"/landing",prerender:{outputPath:"/app/base"}},
      prerender:{enabled:true,crawlLinks:false,autoStaticPathsDiscovery:false},pages:[{path:"/about"}]`);
    expect(nativeStartSpa(input)).toEqual({
      maskPath: "/landing",
      artifactPath: "runtime/client/app/base.html",
      paths: ["/about"],
    });
    const path = "runtime/client/app/base.html";
    const artifactFiles = new Map([[path, "<html>"]]);
    expect(
      nativeHtmlAssets({
        artifactFiles,
        outputs: new Map(),
        spa: nativeStartSpa(input),
      }),
    ).toEqual([{ path, source: "spa-shell" }]);
    expect(() =>
      nativeHtmlAssets({
        artifactFiles,
        outputs: new Map([["public/app/base.html", "public"]]),
        spa: nativeStartSpa(input),
      }),
    ).toThrow(/app\/base\.html.*\/app\/base/);
    expect(() =>
      nativeHtmlAssets({
        artifactFiles: new Map(),
        outputs: new Map(),
        spa: nativeStartSpa(input),
      }),
    ).toThrow(/app\/base\.html/);
  });

  it.each([
    "spa:{enabled:false}",
    "spa:{enabled:flag}",
    "spa:{...opts}",
    "spa:{},spa:{}",
    "spa:{maskPath:'//other'}",
    "spa:{maskPath:'/a?x'}",
    "spa:{prerender:{outputPath:'/../other'}}",
    "spa:{prerender:{outputPath:'/a%2fb'}}",
    "spa:{prerender:{headers:{cookie:'value'}}}",
    "spa:{},...opts",
    "spa:{},pages:[{path:'/about'}],prerender:{enabled:true,crawlLinks:true}",
  ])("does not certify %s", (options) => {
    expect(nativeStartSpa(files(options))).toBeNull();
  });

  it("requires a unique config", () => {
    expect(nativeStartSpa([...files("spa:{}"), ...files("spa:{}")])).toBeNull();
  });
});

describe("SPA shell dispatch conflicts", () => {
  it.each(["/base", "/BASE.html", "/base/"])(
    "rejects a shadowed route %s",
    (route) => {
      const shell = "runtime/client/base.html";
      expect(() =>
        nativeHtmlAssets({
          spa: nativeStartSpa(files("spa:{prerender:{outputPath:'/base'}}")),
          artifactFiles: new Map([[shell, "shell"]]),
          outputs: new Map(),
          routePaths: [route],
        }),
      ).toThrow(/base\.html.*\/base/i);
    },
  );

  it.each([
    "runtime/client/base",
    "runtime/client/base/index.html",
    "runtime/client/Base.HTML",
  ])("rejects an alternate asset %s", (alias) => {
    const shell = "runtime/client/base.html";
    expect(() =>
      nativeHtmlAssets({
        spa: nativeStartSpa(files("spa:{prerender:{outputPath:'/base'}}")),
        artifactFiles: new Map([
          [shell, "shell"],
          [alias, "alias"],
        ]),
        outputs: new Map(),
      }),
    ).toThrow(/base\.html.*\/base/i);
  });
});

it("reads typed SPA and fixed pages without erasing author type assertions", () => {
  const typed = files("spa:{enabled:true as const}");
  typed[0]!.content =
    'import type { UserConfig } from "vite";\n' +
    typed[0]!.content
      .replace("{defineConfig}", "{defineConfig, type Plugin}")
      .replace("]});", "]} satisfies UserConfig);");
  expect(nativeStartSpa(typed)?.maskPath).toBe("/");
  const ssg = files(
    'prerender:{enabled:true,crawlLinks:false,autoStaticPathsDiscovery:false},pages:[{path:"/shop"}] as const',
  );
  expect(nativeStartPages(ssg)).toEqual(["/shop"]);
  expect(startPageEdit(ssg[0]!.content, "/cart")).toBeNull();
  expect(nativeStartSpa(files("spa:settings as {}"))).toBeNull();
});
