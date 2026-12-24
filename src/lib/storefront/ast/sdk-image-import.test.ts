import { describe, expect, it } from "vitest";
import {
  importsOnlySdkImage,
  withoutSdkImageImports,
} from "./sdk-image-import";

describe("an import that takes only the SDK's picture helper", () => {
  it("is recognised by its exact names from the SDK's own entry", () => {
    expect(importsOnlySdkImage("@morph/sdk", ["morphImage"])).toBe(true);
    expect(
      importsOnlySdkImage("@morph/sdk", ["morphImage", "MORPH_IMAGE_WIDTHS"]),
    ).toBe(true);
    expect(
      importsOnlySdkImage("@morph/sdk", ["morphImage", "createMorph"]),
    ).toBe(false);
    expect(importsOnlySdkImage("@morph/sdk", [])).toBe(false);
    expect(importsOnlySdkImage("@morph/sdk/start", ["morphImage"])).toBe(false);
  });

  it("is removed from text, and nothing else that names the SDK is", () => {
    for (const statement of [
      'import { morphImage } from "@morph/sdk"',
      "import {morphImage as picture, MORPH_IMAGE_WIDTHS} from '@morph/sdk'",
      'import {\n  MORPH_IMAGE_WIDTHS,\n  morphImage,\n} from "@morph/sdk"',
    ]) {
      expect(withoutSdkImageImports(`${statement};\nconst a = 1;`)).toBe(
        ";\nconst a = 1;",
      );
    }
    for (const statement of [
      'import { morphImage, createMorph } from "@morph/sdk"',
      'import { morph } from "@morph/sdk/astro"',
      'import * as sdk from "@morph/sdk"',
      'import sdk, { morphImage } from "@morph/sdk"',
      'export { morphImage } from "@morph/sdk"',
      'const sdk = await import("@morph/sdk")',
      'import { morphImage } from "@morph/sdk/start"',
      'import { morphImagePages } from "@morph/sdk"',
    ]) {
      expect(withoutSdkImageImports(statement)).toBe(statement);
    }
  });
});
