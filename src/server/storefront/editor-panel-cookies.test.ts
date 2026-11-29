// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  parseEditorPanelTab,
  parseEditorPanelWidths,
} from "./editor-panel-cookies";

const TAB = "morph:editor-assistant-panel-tab";
const LEFT = "morph:editor-left-panel-width";
const RIGHT = "morph:editor-right-panel-width";

describe("the editor's layout cookies", () => {
  it("reads the preferences the editor wrote", () => {
    expect(parseEditorPanelTab(`${TAB}=styles`)).toBe("styles");
    expect(parseEditorPanelTab(`${encodeURIComponent(TAB)}=content`)).toBe("content");
    expect(parseEditorPanelWidths(`${LEFT}=300; ${RIGHT}=420`)).toEqual({ left: 300, right: 420 });
  });

  it("falls back to the defaults for values outside what it wrote", () => {
    expect(parseEditorPanelTab(`${TAB}=admin`)).toBeUndefined();
    expect(parseEditorPanelWidths(`${LEFT}=5; ${RIGHT}=99999`)).toEqual({ left: 260, right: 380 });
    expect(parseEditorPanelWidths(null)).toEqual({ left: 260, right: 380 });
  });

  // Any host of the same site can set a cookie for the whole domain. One
  // that is not validly percent-encoded used to throw out of the editor's
  // loader, so a preview could keep the editor from opening at all.
  it.each([
    "x=%",
    "%=1",
    "bad=%E0%A4%A",
    "%E0%A4%A=1",
    "a=%zz; b=%",
  ])("does not throw on a malformed cookie from elsewhere on the site: %s", (planted) => {
    expect(() => parseEditorPanelTab(planted)).not.toThrow();
    expect(() => parseEditorPanelWidths(planted)).not.toThrow();
    expect(parseEditorPanelTab(planted)).toBeUndefined();
    expect(parseEditorPanelWidths(planted)).toEqual({ left: 260, right: 380 });
  });

  it("still reads its own cookies around a malformed one, in either order", () => {
    for (const header of [
      `x=%; ${TAB}=chat; ${LEFT}=300; ${RIGHT}=420`,
      `${TAB}=chat; ${LEFT}=300; x=%; ${RIGHT}=420; y=%E0%A4%A`,
    ]) {
      expect(parseEditorPanelTab(header)).toBe("chat");
      expect(parseEditorPanelWidths(header)).toEqual({ left: 300, right: 420 });
    }
  });

  it("ignores a malformed value under its own names", () => {
    expect(parseEditorPanelTab(`${TAB}=%`)).toBeUndefined();
    expect(parseEditorPanelWidths(`${LEFT}=%; ${RIGHT}=%E0`)).toEqual({ left: 260, right: 380 });
  });
});
