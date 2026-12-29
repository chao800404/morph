import { expect, it } from "vitest";
import {
  beforePrecache,
  instrumentServiceWorker,
} from "./native-service-worker";

it("records a standalone Vite build without overriding user plugins", () => {
  const project = (opts: string) =>
    'import {build as bundle} from "vite"; import {injectManifest} from "@serwist/build"; await bundle({' +
    opts +
    ',build:{lib:{entry:"src/sw.ts"}}});';
  const record = (opts: string) =>
    instrumentServiceWorker("plugins/offline.ts", project(opts), "nonce", [
      "serwist",
    ]);
  expect(record("configFile:false")).toContain(
    "../.morph/native-resolution.mjs",
  );
  for (const opts of [
    "configFile:true",
    "configFile:false,plugins:[]",
    "configFile:false,...opts",
  ])
    expect(record(opts)).toBe(project(opts));
});

it("restores a Serwist placeholder only from a literal precache list and preserves surrounding changes for the digest check", () => {
  const original = "cache(self.__SW_MANIFEST);";
  const list = '[{"url":"/a","revision":"123"}]';
  const restore = (raw: string) =>
    beforePrecache("cache(" + raw + ");", 6, original.length);
  expect(restore(list)).toBe(original);
  expect(beforePrecache("other(" + list + ");", 6, original.length)).not.toBe(
    original,
  );
  for (const raw of [
    '[{"url":"/a","revision":true}]',
    '[{"url":"/","revision":null,"extra":1}]',
    "{}",
    list + ");alert(1);cache([]",
    "[load()]",
  ])
    expect(restore(raw)).toBeNull();
});
