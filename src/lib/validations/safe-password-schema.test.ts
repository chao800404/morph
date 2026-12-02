import { describe, expect, it } from "vitest";
import { safePasswordSchema } from "./common";

describe("safePasswordSchema", () => {
  // Better Auth refuses longer passwords at user creation and sign-in, so a
  // password Morph accepts must be one Better Auth accepts.
  it("accepts 128 characters and refuses 129", () => {
    const base = "Aa1";
    expect(safePasswordSchema.safeParse(base + "x".repeat(125)).success).toBe(
      true,
    );
    expect(safePasswordSchema.safeParse(base + "x".repeat(126)).success).toBe(
      false,
    );
  });
});
