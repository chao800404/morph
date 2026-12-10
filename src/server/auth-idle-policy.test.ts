import { describe, expect, it } from "vitest";
import { autoLogoutOffByDeployment } from "./auth-idle-policy";

describe("autoLogoutOffByDeployment", () => {
  it('turns the idle sign-out off only for exactly "off"', () => {
    expect(autoLogoutOffByDeployment({ MORPH_AUTO_LOGOUT: "off" })).toBe(true);
  });

  it.each([undefined, "", "OFF", "false", "0", "on", " off", true, false, 0])(
    "keeps it on for %p",
    (value) => {
      expect(autoLogoutOffByDeployment({ MORPH_AUTO_LOGOUT: value })).toBe(false);
    },
  );

  it("keeps it on when the variable is absent", () => {
    expect(autoLogoutOffByDeployment({})).toBe(false);
  });
});
