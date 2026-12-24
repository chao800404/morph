import { describe, expect, it, vi } from "vitest";
import type { StorefrontBuildPreviewCapabilityDAL } from "../../dal/storefront-build-preview-capability.dal";
import { PREVIEW_EGRESS_HEADER } from "../preview-egress-policy";
import { hashBuildPreviewToken } from "./build-preview-capability";
import { answerBuildPreviewEgress } from "./build-preview-egress";

vi.mock("cloudflare:workers", () => ({ env: {} }));

const TOKEN = "0123456789abcdef0123456789abcdef01234567";
const OWN = `https://bp-${TOKEN}.preview.example.test`;

const lines: string[] = [];

function deps() {
  const getPublishedDocument = vi.fn(async () => ({
    sections: [{ id: "hero", enabled: true, props: { heading: "Frozen" } }],
  }));
  const openFile = vi.fn(async (buildId: string, path: string) =>
    path === "/img/\u6848\u4f8b.webp"
      ? { ok: true as const, body: new TextEncoder().encode(`${buildId} file`) }
      : {
          ok: false as const,
          reason:
            path === "/gone.css"
              ? ("ARTIFACT_UNREADABLE" as const)
              : ("NOT_IN_BUILD" as const),
        },
  );
  return {
    getPublishedDocument,
    openFile,
    deps: {
      env: { THEME_PREVIEW_HOSTNAME: "preview.example.test" },
      capabilityDal: {
        findByTokenHash: async (hash: string) =>
          hash !== (await hashBuildPreviewToken(TOKEN))
            ? null
            : {
                id: "cap-1",
                storefrontId: "sf-1",
                themeId: "th-1",
                buildId: "build-1",
                userId: "admin-1",
                expiresAt: "2026-10-07T01:00:00.000Z",
                revokedAt: null,
                build: {
                  storefrontId: "sf-1",
                  themeId: "th-1",
                  status: "succeeded",
                  artifactPrefix: "builds/1/",
                  contentPublicationId: "pub-1",
                },
                themeLive: true,
                user: { role: "admin", banned: false },
              },
      } as unknown as StorefrontBuildPreviewCapabilityDAL,
      contentPorts: { getPublishedDocument } as never,
      containerIdFor: (capabilityId: string) => `container-of-${capabilityId}`,
      openFile,
      now: new Date("2026-10-07T00:00:00.000Z"),
      log: (line: string) => lines.push(line),
    },
  };
}

const ask = (url: string, containerId = "container-of-cap-1") => {
  const { deps: d, getPublishedDocument, openFile } = deps();
  return {
    response: answerBuildPreviewEgress(new Request(url), containerId, d),
    getPublishedDocument,
    openFile,
  };
};

describe("a Build Preview container's outbound requests", () => {
  it("are answered for its own content, from the build's snapshot", async () => {
    const { response, getPublishedDocument } = ask(
      `${OWN}/_morph/content?path=/`,
    );
    const answered = await response;
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({
      slots: { hero: { heading: "Frozen" } },
      hiddenSlots: [],
    });
    expect(getPublishedDocument).toHaveBeenCalledWith(
      expect.objectContaining({ publicationId: "pub-1" }),
    );
  });

  it.each([
    ["anywhere else", "https://api.example.com/v1"],
    ["Core's own host", "https://preview.example.test/_morph/content?path=/"],
    ["another path on its own host", `${OWN}/account`],
    [
      "a token nobody issued",
      `https://bp-${"f".repeat(40)}.preview.example.test/_morph/content?path=/`,
    ],
  ])("are refused %s", async (_name, url) => {
    const { response, getPublishedDocument } = ask(url);
    const answered = await response;
    expect(answered.status).toBe(403);
    expect(answered.headers.get(PREVIEW_EGRESS_HEADER)).toBeTruthy();
    expect(getPublishedDocument).not.toHaveBeenCalled();
  });

  it("are refused for another preview's content, even with its address", async () => {
    const { response, getPublishedDocument } = ask(
      `${OWN}/_morph/content?path=/`,
      "container-of-someone-else",
    );
    const answered = await response;
    expect(answered.status).toBe(403);
    expect(await answered.text()).toContain("another preview's content");
    expect(getPublishedDocument).not.toHaveBeenCalled();
  });

  it("are each recorded with the decision and host, never the path or query", async () => {
    lines.length = 0;
    await (
      await ask(`${OWN}/_morph/content?path=/secret-page`).response
    ).text();
    await (await ask("https://api.example.com/leak?secret=1").response).text();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"decision":"answered: own content"');
    expect(lines[1]).toContain(
      `"decision":"refused: not this preview's content"`,
    );
    expect(lines[1]).toContain('"destination":"https://api.example.com"');
    expect(lines.join("\n")).not.toMatch(/secret|leak|_morph/);
  });

  it("are recorded only so often per container", async () => {
    lines.length = 0;
    for (let i = 0; i < 30; i += 1) {
      await (
        await ask("https://api.example.com/", "noisy-container").response
      ).text();
    }
    expect(lines).toHaveLength(20);
  });

  it("never name the path or query of what they refused", async () => {
    const { response } = ask("https://api.example.com/leak?secret=1");
    const text = await (await response).text();
    expect(text).toContain("https://api.example.com");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("/leak");
  });

  const FILE = `${OWN}/_morph/file?path=${encodeURIComponent("/img/\u6848\u4f8b.webp")}`;

  it("are answered for a static file of its own build", async () => {
    const { response, openFile } = ask(FILE);
    const answered = await response;
    expect(answered.status).toBe(200);
    expect(await answered.text()).toBe("build-1 file");
    // The build is the capability's, never one the request names.
    expect(openFile).toHaveBeenCalledWith("build-1", "/img/\u6848\u4f8b.webp");
  });

  it("are refused for another preview's files", async () => {
    const { response, openFile } = ask(FILE, "container-of-someone-else");
    expect((await response).status).toBe(403);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("are refused for a path that is no static file of the build", async () => {
    for (const path of ["/server/index.js", "/../secret", ""]) {
      const { response } = ask(
        `${OWN}/_morph/file?path=${encodeURIComponent(path)}`,
      );
      expect((await response).status, path).toBe(403);
    }
  });

  it("name a file storage no longer holds as the build recorded it", async () => {
    const { response } = ask(`${OWN}/_morph/file?path=/gone.css`);
    const answered = await response;
    expect(answered.status).toBe(409);
    expect(await answered.text()).toBe("ARTIFACT_UNREADABLE");
  });

  it("record a restore's thousand files once, and a refusal after them", async () => {
    lines.length = 0;
    const { deps: own } = deps();
    const fresh = { ...own, containerIdFor: () => "restoring-container" };
    for (let i = 0; i < 30; i += 1) {
      await answerBuildPreviewEgress(
        new Request(FILE),
        "restoring-container",
        fresh,
      );
    }
    await answerBuildPreviewEgress(
      new Request("https://api.example.com/"),
      "restoring-container",
      fresh,
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"decision":"answered: own files"');
    expect(lines[1]).toContain("refused");
  });
});
