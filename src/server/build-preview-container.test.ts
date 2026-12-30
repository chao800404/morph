// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => {
  class Base {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  }
  return { DurableObject: Base, WorkerEntrypoint: Base, env: {} };
});

// @ts-expect-error TS7016
import { parseJsonc } from "../../scripts/theme-runtime-wiring-scan.mjs";
import { PREVIEW_EGRESS_HEADER } from "@/lib/storefront/service/preview-egress-policy";
import {
  BuildPreviewContainer,
  BuildPreviewContainerEgress,
} from "./build-preview-container";
import {
  FAKE_IMAGE,
  FakeContainer,
  fakeObjectState,
} from "./container-fake.test-support";

const { answerContainerExternalHost } = vi.hoisted(() => ({
  answerContainerExternalHost: vi.fn(
    async (
      _request: Request,
      _input: { containerId: string; readSite(): Promise<string | null> },
    ): Promise<unknown> => ({ kind: "refused", reason: "UNAVAILABLE" }),
  ),
}));
vi.mock("./external-host-egress", () => ({ answerContainerExternalHost }));

function setUp() {
  const container = new FakeContainer();
  const state = fakeObjectState(container, "BuildPreviewContainerEgress");
  const object = new BuildPreviewContainer(state.ctx as never, {} as never);
  return { container, object, ...state };
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("a Build Preview container", () => {
  it("starts with no internet, every request intercepted before it does", async () => {
    const { object, container } = setUp();
    await object.listProcesses();
    expect(container.asked.slice(0, 3)).toEqual([
      'http {"containerId":"object-1"}',
      'https * {"containerId":"object-1"}',
      "start",
    ]);
    expect(container.starts[0]).toMatchObject({
      image: FAKE_IMAGE,
      enableInternet: false,
      instance: { vcpu: 1, memoryMib: 3072, diskMb: 4000 },
    });
  });

  it("refuses a request that is not its content's, before any lookup", async () => {
    const egress = new BuildPreviewContainerEgress(
      { props: { containerId: "c" } } as never,
      {
        THEME_PREVIEW_HOSTNAME: "preview.example.test",
        BuildPreviewContainer: { idFromName: () => "id" },
      } as never,
    );
    const response = await egress.fetch(
      new Request("https://api.example.com/"),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get(PREVIEW_EGRESS_HEADER)).toBeTruthy();
  });

  it("reaches a host allowed for the site Core named, and no other object's", async () => {
    answerContainerExternalHost.mockImplementationOnce(
      async (_request, input) => ({
        kind: "answered",
        response: new Response(`for ${await input.readSite()}`),
      }),
    );
    const egress = new BuildPreviewContainerEgress(
      { props: { containerId: "c" } } as never,
      {
        THEME_PREVIEW_HOSTNAME: "preview.example.test",
        BuildPreviewContainer: {
          idFromName: () => "id",
          idFromString: (id: string) => id,
          get: (id: string) => ({ site: async () => `site-of-${id}` }),
        },
      } as never,
    );
    const response = await egress.fetch(new Request("https://api.example.com/"));
    expect(await response.text()).toBe("for site-of-c");
  });

  it("hands a request to the build's Worker as it came, redirects included", async () => {
    const { object, container } = setUp();
    await object.listProcesses();
    const seen: Request[] = [];
    container.port = async (request, port) => {
      expect(port).toBe(8787);
      seen.push(request);
      return new Response(null, { status: 302, headers: { location: "/b" } });
    };
    const response = await object.containerFetch(
      new Request("https://bp-1.preview.example.test/a?b=1", {
        method: "POST",
        body: "form",
        headers: { cookie: "a=b" },
      }),
      8787,
    );
    expect(response.status).toBe(302);
    expect(seen[0]!.url).toBe("http://bp-1.preview.example.test/a?b=1");
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.redirect).toBe("manual");
    expect(seen[0]!.headers.get("cookie")).toBe("a=b");
    expect(await seen[0]!.text()).toBe("form");
  });

  it("starts nothing for a request, and answers one its container was lost under", async () => {
    const { object, container } = setUp();
    const request = () => new Request("https://bp-1.preview.example.test/");
    expect((await object.containerFetch(request(), 8787)).status).toBe(500);
    expect(container.starts).toHaveLength(0);
    await object.listProcesses();
    container.port = async () => {
      throw new Error("Network connection lost.");
    };
    expect((await object.containerFetch(request(), 8787)).status).toBe(500);
  });
});

describe("the Worker's configuration for builds and Build Previews", () => {
  const config = parseJsonc(readFileSync("wrangler.jsonc", "utf8")).value;
  const NAMES = ["BuildContainer", "BuildPreviewContainer"];

  it("binds both, creates them together, and lets each manage its containers", () => {
    for (const name of NAMES) {
      expect(config.durable_objects.bindings).toContainEqual({
        name,
        class_name: name,
      });
      expect(
        config.containers.find(
          (container: { class_name: string }) => container.class_name === name,
        ),
      ).toEqual({
        class_name: name,
        scheduling_policy: "durable_object",
        images: { sandbox: { dockerfile: "./Dockerfile.sandbox" } },
      });
    }
    expect(config.migrations.at(-1)).toEqual({
      tag: "v5",
      new_sqlite_classes: NAMES,
    });
  });

  it("keeps the classes they stand in for: the way back", () => {
    const bound = config.durable_objects.bindings.map(
      ({ name }: { name: string }) => name,
    );
    expect(bound).toEqual(
      expect.arrayContaining(["Sandbox", "BuildPreviewSandbox"]),
    );
  });

  it("bounds how many builds and package installs run at once", () => {
    // These containers have no `max_instances`: nothing else does.
    const cap = (queue: string) =>
      config.queues.consumers.find(
        (consumer: { queue: string }) => consumer.queue === queue,
      ).max_concurrency;
    expect(cap("morph-theme-builds")).toBe(5);
    expect(cap("morph-theme-packages")).toBe(2);
  });

  it("exports each class and its egress from the Worker entry", () => {
    const entry = readFileSync("src/server.ts", "utf8");
    for (const name of NAMES) {
      expect(entry).toMatch(
        new RegExp(`export \\{\\s*${name},\\s*${name}Egress,?\\s*\\}`),
      );
    }
  });
});
