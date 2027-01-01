// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createSourceTextDraft } from "./source-text-draft";

const element = (selector: string) => document.querySelector(selector)!;

describe("createSourceTextDraft", () => {
  beforeEach(() => {
    document.body.innerHTML =
      "<div><h1>\n  Choose a level\n</h1><p>Play</p></div><p>Play</p>";
  });

  it("shows what is typed in the page's own node, its spacing kept", () => {
    const shown = vi.fn();
    const draft = createSourceTextDraft(shown);
    const node = element("h1").firstChild as Text;
    draft.show(element("h1"), "Choose a level", "Pick");
    draft.show(element("h1"), "Choose a level", "Pick $& one");
    expect(element("h1").firstChild).toBe(node);
    expect(node.data).toBe("\n  Pick $& one\n");
    expect(shown).toHaveBeenCalledTimes(2);
    draft.show(element("h1"), "Choose a level", null);
    expect(node.data).toBe("\n  Choose a level\n");
  });

  it("comes back from an emptied field", () => {
    const draft = createSourceTextDraft(() => {});
    draft.show(element("h1"), "Choose a level", "");
    draft.show(element("h1"), "Choose a level", "Again");
    expect(element("h1").textContent?.trim()).toBe("Again");
  });

  it("finds a text beside the selection, the nearest one", () => {
    createSourceTextDraft(() => {}).show(element("h1"), "Play", "Start");
    expect(
      Array.from(document.querySelectorAll("p"), (p) => p.textContent),
    ).toEqual(["Start", "Play"]);
  });

  it("changes nothing when the text stands in several places", () => {
    createSourceTextDraft(() => {}).show(document.body, "Play", "Start");
    expect(document.body.textContent).not.toContain("Start");
  });

  it("changes every place that shows the same text of the source", () => {
    const draft = createSourceTextDraft(() => {});
    const [one, other] = document.querySelectorAll("p");
    draft.show(document.body, "Play", "Start", [one!, other!]);
    expect([one!.textContent, other!.textContent]).toEqual(["Start", "Start"]);
    expect(
      draft.owns({
        type: "characterData",
        target: other!.firstChild!,
      } as unknown as MutationRecord),
    ).toBe(true);
    draft.show(document.body, "Play", null, [one!, other!]);
    expect([one!.textContent, other!.textContent]).toEqual(["Play", "Play"]);
  });

  it("changes only the place meant when another says the same words", () => {
    const [one, other] = document.querySelectorAll("p");
    createSourceTextDraft(() => {}).show(document.body, "Play", "Start", [
      other!,
    ]);
    expect([one!.textContent, other!.textContent]).toEqual(["Play", "Start"]);
  });

  it("fills the one meant of several emptied texts", () => {
    const line = "data-storefront-editor-empty-text-line";
    const [one, other] = document.querySelectorAll("p");
    one!.textContent = other!.textContent = "";
    createSourceTextDraft(() => {}).show(document.body, "", "Again", [other!]);
    expect(one!.hasAttribute(line)).toBe(false);
    expect(other!.getAttribute(line)).toBe("Again");
  });

  it("leaves a text rendered since alone", () => {
    const draft = createSourceTextDraft(() => {});
    draft.show(element("h1"), "Choose a level", "Pick");
    (element("h1").firstChild as Text).data = "Rendered";
    draft.show(element("h1"), "Choose a level", null);
    expect(element("h1").textContent).toBe("Rendered");
  });

  it("keeps a line for an emptied text until it says something again", () => {
    const line = "data-storefront-editor-empty-text-line";
    const draft = createSourceTextDraft(() => {});
    draft.show(element("h1"), "Choose a level", "");
    expect(element("h1").getAttribute(line)).toBe("");
    // Written by now: the source says nothing either, and it is filled again.
    draft.show(element("div"), "", "Again");
    expect(element("h1").getAttribute(line)).toBe("Again");
    draft.show(element("div"), "", null);
    expect(element("h1").getAttribute(line)).toBe("");
    (element("h1").firstChild as Text).data = "Rendered";
    draft.hold(null);
    expect(element("h1").hasAttribute(line)).toBe(false);
  });

  it("keeps the height the font of an emptied Chinese text has", () => {
    const line = "data-storefront-editor-empty-text-line";
    (element("h1").firstChild as Text).data = "選擇關卡";
    createSourceTextDraft(() => {}).show(element("h1"), "選擇關卡", "");
    expect(element("h1").getAttribute(line)).toBe("\u3000");
  });

  it("loses the line when the emptying is taken back", () => {
    const draft = createSourceTextDraft(() => {});
    draft.show(element("h1"), "Choose a level", "");
    draft.show(element("h1"), "Choose a level", null);
    expect(element("h1").getAttributeNames()).toEqual([]);
    expect(element("h1").textContent?.trim()).toBe("Choose a level");
  });
});

it("puts a refused text back while the next one is being typed", () => {
  document.body.innerHTML = "<h1>Choose</h1><p>Play</p>";
  const draft = createSourceTextDraft(() => {});
  draft.show(element("h1"), "Choose", "Pick");
  draft.show(element("p"), "Play", "Sta");
  draft.show(element("h1"), "Choose", null);
  expect(document.body.textContent).toBe("ChooseSta");
  draft.show(element("p"), "Play", "Start");
  draft.show(element("p"), "Play", null);
  expect(document.body.textContent).toBe("ChoosePlay");
});

it("goes on with a text that is typed again after another one", () => {
  document.body.innerHTML = "<h1>Choose</h1><p>Play</p>";
  const draft = createSourceTextDraft(() => {});
  draft.show(element("h1"), "Choose", "Pick");
  draft.show(element("p"), "Play", "Start");
  draft.show(element("h1"), "Choose", "Pick one");
  expect(document.body.textContent).toBe("Pick oneStart");
});
