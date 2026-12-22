import { describe, expect, it } from "vitest";
import { withPublishTimings } from "./publish-timings";

const ids = { storefrontId: "sf_1", themeId: "th_1" };

describe("withPublishTimings", () => {
  it("returns the publish's answer and writes one line with its phases", async () => {
    const lines: string[] = [];
    const answer = await withPublishTimings(ids, async (timings) => {
      timings.releaseId = "rel_1";
      await timings.phase("deployment", async () => undefined);
      return timings.phase("publishTemplate", async () => "published");
    }, (line) => lines.push(line));
    expect(answer).toBe("published");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      scope: "storefront.theme.publish.timings",
      ...ids,
      releaseId: "rel_1",
      deploymentMs: expect.any(Number),
      publishTemplateMs: expect.any(Number),
      totalMs: expect.any(Number),
    });
  });

  it("passes a failure through unchanged and still writes the line", async () => {
    const lines: string[] = [];
    const failure = new Error("refused");
    await expect(
      withPublishTimings(ids, (timings) =>
        timings.phase("publishTemplate", async () => {
          throw failure;
        }), (line) => lines.push(line)),
    ).rejects.toBe(failure);
    expect(JSON.parse(lines[0]!)).toHaveProperty("publishTemplateMs");
    // Never the error's own text, which may quote the site's values.
    expect(lines[0]).not.toContain("refused");
  });
});
