// @vitest-environment node
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { GENERATED_THEME_PACKAGE_DECLARATIONS } from "./editor-code-package-declarations.generated";

/**
 * Node's declarations in the Code editor, as the Start toolchain installs
 * them (`@types/node`, pinned in scripts/generate-theme-package-types.mjs).
 *
 * Vite's declarations reference Node's with `/// <reference types="node" />`.
 * Without them Monaco's `skipLibCheck` hides the missing reference, and a
 * Theme's `process.env` becomes an error while `ViteDevServer.httpServer`
 * quietly becomes `any` (Codex review of A-0). Checked here with the
 * generated declarations laid out at the paths Monaco gives them, under the
 * compiler options the editor sets (editor-code-language-support.ts).
 */
const THEME_FILE = "/src/vite-usage.ts";
const THEME_SOURCE = `import type { ViteDevServer } from "vite";
export const mode: string | undefined = process.env.NODE_ENV;
declare const server: ViteDevServer;
export const http = server.httpServer;
`;

function check() {
  const files = new Map<string, string>(
    GENERATED_THEME_PACKAGE_DECLARATIONS.map((file) => [file.path, file.content]),
  );
  files.set(THEME_FILE, THEME_SOURCE);
  const options: ts.CompilerOptions = {
    allowJs: true,
    allowSyntheticDefaultImports: true,
    esModuleInterop: true,
    jsx: ts.JsxEmit.ReactJSX,
    jsxImportSource: "react",
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    noEmit: true,
    noImplicitAny: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
  };
  const host = ts.createCompilerHost(options);
  const libDirectory = path.dirname(ts.getDefaultLibFilePath(options));
  const isLib = (file: string) => file.startsWith(libDirectory);
  const directories = new Set<string>();
  for (const file of files.keys()) {
    for (let dir = path.posix.dirname(file); dir !== "/"; dir = path.posix.dirname(dir)) {
      directories.add(dir);
    }
  }
  directories.add("/");
  const virtualHost: ts.CompilerHost = {
    ...host,
    getCurrentDirectory: () => "/",
    fileExists: (file) => (isLib(file) ? host.fileExists(file) : files.has(file)),
    readFile: (file) => (isLib(file) ? host.readFile(file) : files.get(file)),
    directoryExists: (dir) => directories.has(dir.replace(/\/$/, "") || "/"),
    getDirectories: () => [],
    realpath: (file) => file,
    getSourceFile: (file, language) => {
      if (isLib(file)) return host.getSourceFile(file, language);
      const text = files.get(file);
      return text === undefined ? undefined : ts.createSourceFile(file, text, language);
    },
  };
  const program = ts.createProgram([THEME_FILE], options, virtualHost);
  const source = program.getSourceFile(THEME_FILE)!;
  const checker = program.getTypeChecker();
  let httpType = "";
  source.forEachChild(function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "http") {
      httpType = checker.typeToString(checker.getTypeAtLocation(node.name));
    }
    node.forEachChild(visit);
  });
  return {
    diagnostics: ts
      .getPreEmitDiagnostics(program, source)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
    httpType,
  };
}

describe("Node's declarations in the Code editor", () => {
  it("ship with the Start toolchain's declarations", () => {
    expect(
      GENERATED_THEME_PACKAGE_DECLARATIONS.some(
        (file) => file.path === "/node_modules/@types/node/index.d.ts",
      ),
    ).toBe(true);
  });

  it("type a Theme's process.env, and Vite's own Node types, as Node's", () => {
    const { diagnostics, httpType } = check();
    expect(diagnostics).toEqual([]);
    expect(httpType).toBe("HttpServer | null");
  });
});
