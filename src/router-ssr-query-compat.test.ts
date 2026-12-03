// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The admin's router (src/router.tsx) wires TanStack Query into SSR through
 * @tanstack/react-router-ssr-query. Its core calls methods on the router's
 * `serverSsr`, which @tanstack/router-core defines. When router-core moves and
 * the integration does not, the admin's every server render throws (router-core
 * 1.171.35 dropped `serverSsr.isDehydrated`, which ssr-query-core 1.169.1 still
 * called). Unit tests never server-render the admin, so this reads the two
 * installed packages and checks every method the integration calls exists.
 */
const root = process.cwd();
const realDir = (dir: string) => fs.realpathSync(dir);

const integrationDir = realDir(path.join(root, "node_modules/@tanstack/react-router-ssr-query"));
const queryCoreDir = realDir(path.join(path.dirname(integrationDir), "router-ssr-query-core"));
const routerCoreDir = realDir(path.join(path.dirname(queryCoreDir), "router-core"));

const jsFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(full);
    return entry.name.endsWith(".js") ? [full] : [];
  });

/** Every `serverSsr.<name>` the integration's core reads. */
const calledMembers = () => {
  const names = new Set<string>();
  for (const file of jsFiles(path.join(queryCoreDir, "dist/esm"))) {
    for (const match of fs.readFileSync(file, "utf8").matchAll(/serverSsr\??\.([A-Za-z_$][\w$]*)/g)) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
};

/** The members of the `serverSsr` object router-core attaches to the router. */
const definedMembers = () => {
  const source = fs.readFileSync(path.join(routerCoreDir, "dist/esm/ssr/ssr-server.js"), "utf8");
  const start = source.indexOf("const serverSsr = {");
  const end = source.indexOf("router.serverSsr = serverSsr");
  expect(start, "router-core no longer builds serverSsr in ssr-server.js").toBeGreaterThan(-1);
  expect(end, "router-core no longer attaches serverSsr in ssr-server.js").toBeGreaterThan(start);
  const body = source.slice(start, end);
  const names = new Set<string>();
  for (const match of body.matchAll(/^\t\t(?:async\s+)?([A-Za-z_$][\w$]*)\s*(?:\(|:|,|$)/gm)) {
    names.add(match[1]);
  }
  return names;
};

describe("the admin's SSR Query integration matches the installed router-core", () => {
  it("reaches the router-core this repository installs", () => {
    expect(routerCoreDir).toBe(realDir(path.join(root, "node_modules/@tanstack/router-core")));
  });

  it("calls only serverSsr methods router-core defines", () => {
    const called = calledMembers();
    expect(called.length).toBeGreaterThan(0);
    const defined = definedMembers();
    expect(called.filter((name) => !defined.has(name))).toEqual([]);
  });
});
