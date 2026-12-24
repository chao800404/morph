import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { astroParserServices, DEV_IMAGE_RUN_ARG, e2eWorkerConfig } from "./e2e-container-isolation";

const RUN = "morph-e2e-0123456789ab";

function sandboxes() {
  return {
    name: "morph",
    containers: [
      { class_name: "Sandbox", image: "./Dockerfile.sandbox" },
      { class_name: "PreviewSandbox", image: "./Dockerfile.sandbox", image_vars: { KEEP: "1" } },
      { class_name: "BuildPreviewSandbox", image: "./Dockerfile.sandbox" },
    ],
  };
}

describe("e2eWorkerConfig", () => {
  it("changes nothing outside a container end-to-end run", () => {
    expect(e2eWorkerConfig(undefined)).toBeUndefined();
    expect(e2eWorkerConfig("")).toBeUndefined();
  });

  it("names the Worker and gives every Sandbox image the run's id", () => {
    const config = sandboxes();
    const result = e2eWorkerConfig(RUN)!(config);
    expect(result).toEqual({ name: RUN });
    expect(config.containers.map((c) => c.image_vars)).toEqual([
      { [DEV_IMAGE_RUN_ARG]: RUN },
      { KEEP: "1", [DEV_IMAGE_RUN_ARG]: RUN },
      { [DEV_IMAGE_RUN_ARG]: RUN },
    ]);
  });

  it("gives each image of a container that has several the run's id, and refuses one not built here", () => {
    const managed = (images: Record<string, { dockerfile?: string; image?: string; build_vars?: Record<string, string> }>) => ({
      containers: [{ class_name: "PreviewContainer", images }],
    });
    const config = managed({
      sandbox: { dockerfile: "./Dockerfile.sandbox" },
      other: { dockerfile: "./Dockerfile.sandbox", build_vars: { KEEP: "1" } },
    });
    e2eWorkerConfig(RUN)!(config);
    expect(config.containers).toEqual([
      {
        class_name: "PreviewContainer",
        images: {
          sandbox: { dockerfile: "./Dockerfile.sandbox", build_vars: { [DEV_IMAGE_RUN_ARG]: RUN } },
          other: { dockerfile: "./Dockerfile.sandbox", build_vars: { KEEP: "1", [DEV_IMAGE_RUN_ARG]: RUN } },
        },
      },
    ]);
    expect(() => e2eWorkerConfig(RUN)!(managed({ sandbox: { image: "docker.io/cloudflare/sandbox:1" } }))).toThrow(
      /E2E_CONTAINER_IMAGE_NOT_BUILT/,
    );
  });

  it("covers every container this repository configures", () => {
    // Read the real config's classes, so one added later cannot be missed.
    const wrangler = readFileSync(path.join(process.cwd(), "wrangler.jsonc"), "utf8");
    const block = wrangler.slice(wrangler.indexOf('"containers": ['));
    const configured = [...block.slice(0, block.indexOf("\n  ],")).matchAll(/"class_name": "(\w+)"/g)].map(
      (match) => match[1],
    );
    expect(configured).toEqual([
      "Sandbox",
      "PreviewSandbox",
      "PreviewContainer",
      "BuildPreviewSandbox",
      "BuildContainer",
      "BuildPreviewContainer",
    ]);
    expect([...block.matchAll(/"(?:image|dockerfile)": "([^"]+)"/g)].slice(0, configured.length).map((m) => m[1])).toEqual(
      configured.map(() => "./Dockerfile.sandbox"),
    );
  });

  it("adds no service without the parser opt-in", () => {
    const config = { ...sandboxes(), services: [{ binding: "OTHER", service: "other" }] };
    e2eWorkerConfig(RUN)!(config);
    e2eWorkerConfig(RUN, { astroParser: false })!(config);
    expect(config.services).toEqual([{ binding: "OTHER", service: "other" }]);
    const bare: ReturnType<typeof sandboxes> & {
      services?: { binding: string; service: string }[];
    } = sandboxes();
    e2eWorkerConfig(RUN)!(bare);
    expect(bare.services).toBeUndefined();
  });

  it("binds every .astro parser beside existing services, once, only with the opt-in", () => {
    const config: ReturnType<typeof sandboxes> & {
      services?: { binding: string; service: string }[];
    } = { ...sandboxes(), services: [{ binding: "OTHER", service: "other" }] };
    const result = e2eWorkerConfig(RUN, { astroParser: true })!(config);
    expect(result).toEqual({ name: RUN });
    const parsers = [
      { binding: "ASTRO_PARSER_0_5_1", service: "morph-astro-parser-0-5-1" },
      { binding: "ASTRO_PARSER_0_6_0", service: "morph-astro-parser-0-6-0" },
    ];
    expect(astroParserServices()).toEqual(parsers);
    expect(config.services).toEqual([
      { binding: "OTHER", service: "other" },
      ...parsers,
    ]);
    e2eWorkerConfig(RUN, { astroParser: true })!(config);
    expect(config.services).toHaveLength(3);
    const bare: ReturnType<typeof sandboxes> & {
      services?: { binding: string; service: string }[];
    } = sandboxes();
    e2eWorkerConfig(RUN, { astroParser: true })!(bare);
    expect(bare.services).toEqual(parsers);
  });

  it("is inert outside a run even with the parser opt-in (no worker name)", () => {
    expect(e2eWorkerConfig(undefined, { astroParser: true })).toBeUndefined();
    expect(e2eWorkerConfig("", { astroParser: true })).toBeUndefined();
  });

  it("still refuses a run with no containers when the parser is requested", () => {
    expect(() => e2eWorkerConfig(RUN, { astroParser: true })!({})).toThrow(/E2E_CONTAINERS_MISSING/);
  });

  it("refuses a malformed run id instead of using the shared image", () => {
    for (const bad of ["morph", "morph-e2e-", "morph-e2e-0123456789a", "morph-e2e-0123456789abc", "morph-e2e-0123456789AB", "x; rm -rf /"]) {
      expect(() => e2eWorkerConfig(bad)).toThrow(/E2E_WORKER_NAME_INVALID/);
    }
  });

  it("refuses a run with no containers, or one whose image is pulled", () => {
    expect(() => e2eWorkerConfig(RUN)!({ containers: [] })).toThrow(/E2E_CONTAINERS_MISSING/);
    expect(() => e2eWorkerConfig(RUN)!({})).toThrow(/E2E_CONTAINERS_MISSING/);
    expect(() =>
      e2eWorkerConfig(RUN)!({ containers: [{ class_name: "Sandbox", image: "docker.io/cloudflare/sandbox:1" }] }),
    ).toThrow(/E2E_CONTAINER_IMAGE_NOT_BUILT/);
  });

  it("is the label Dockerfile.sandbox writes, last, so no layer changes", () => {
    const dockerfile = readFileSync(path.join(process.cwd(), "Dockerfile.sandbox"), "utf8").trimEnd().split("\n");
    expect(dockerfile.slice(-2)).toEqual([
      `ARG ${DEV_IMAGE_RUN_ARG}=""`,
      `LABEL dev.morph.image-run=$${DEV_IMAGE_RUN_ARG}`,
    ]);
  });
});
