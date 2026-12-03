// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The admin's root (src/routes/__root.tsx) renders TanStack's router devtools
 * panel in development. The panel reads the router's `stores`, which
 * @tanstack/router-core builds in `createRouterStores`. When router-core moves
 * and the devtools do not, every admin page throws on load in development
 * (router-core 1.171.35 has no `stores.pendingMatches`, which
 * router-devtools-core 1.168.0 still read: "Cannot use 'in' operator to search
 * for 'subscribe' in undefined", the page error in CI run 47057436952). Unit
 * tests never render the panel, so this reads the two installed packages and
 * checks every store the panel reads exists.
 */
const root = process.cwd();
const realDir = (dir: string) => fs.realpathSync(dir);

const devtoolsDir = realDir(path.join(root, "node_modules/@tanstack/react-router-devtools"));
const devtoolsCoreDir = realDir(path.join(path.dirname(devtoolsDir), "router-devtools-core"));
const routerCoreDir = realDir(path.join(path.dirname(devtoolsCoreDir), "router-core"));

const jsFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(full);
    return entry.name.endsWith(".js") ? [full] : [];
  });

/** Every name the devtools panel's code reads through `pattern`. */
const readNames = (pattern: RegExp) => {
  const names = new Set<string>();
  for (const file of jsFiles(path.join(devtoolsCoreDir, "dist"))) {
    for (const match of fs.readFileSync(file, "utf8").matchAll(pattern)) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
};

/** Every `stores.<name>` the devtools panel reads. */
const readStores = () => readNames(/\bstores\??\.([A-Za-z_$][\w$]*)/g);

/** Every private `router()._<name>` the devtools panel reads. */
const readPrivateMembers = () => readNames(/\brouter\(\)\??\.(_[A-Za-z_$][\w$]*)/g);

/** The private members router-core's router assigns on itself. */
const assignedPrivateMembers = () => {
  const source = fs.readFileSync(path.join(routerCoreDir, "dist/esm/router.js"), "utf8");
  return new Set([...source.matchAll(/\bthis\.(_[A-Za-z_$][\w$]*)\s*=[^=]/g)].map((match) => match[1]));
};

/** The members of the store object router-core's `createRouterStores` returns. */
const definedStores = () => {
  const source = fs.readFileSync(path.join(routerCoreDir, "dist/esm/stores.js"), "utf8");
  const start = source.indexOf("const store = {");
  expect(start, "router-core no longer builds its stores in stores.js").toBeGreaterThan(-1);
  const end = source.indexOf("};", start);
  expect(end).toBeGreaterThan(start);
  const body = source.slice(start + "const store = {".length, end);
  return new Set(
    body
      .split(",")
      .map((entry) => entry.trim().split(":")[0].trim())
      .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name)),
  );
};

describe("the admin's router devtools match the installed router-core", () => {
  it("reaches the router-core this repository installs", () => {
    expect(routerCoreDir).toBe(realDir(path.join(root, "node_modules/@tanstack/router-core")));
  });

  it("reads router state the panel can find", () => {
    // Either through the router's stores or its private members; a panel that
    // reads neither would make the two checks below vacuous.
    expect(readStores().length + readPrivateMembers().length).toBeGreaterThan(0);
  });

  it("reads only router stores router-core defines", () => {
    const defined = definedStores();
    expect(defined.has("__store")).toBe(true);
    expect(readStores().filter((name) => !defined.has(name))).toEqual([]);
  });

  it("reads only private router members router-core assigns", () => {
    const assigned = assignedPrivateMembers();
    expect(assigned.size).toBeGreaterThan(0);
    expect(readPrivateMembers().filter((name) => !assigned.has(name))).toEqual([]);
  });
});
