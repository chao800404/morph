import { describe, expect, it } from "vitest";

import {
  parseEditorToPreviewMessage,
  parsePreviewToEditorMessage,
} from "./preview-protocol";

const question = {
  type: "morph:storefront-preview-request-icons",
  requestId: 1,
  file: "src/home.tsx",
  module: "lucide-react",
  name: "Heart",
  query: "",
};
const answer = {
  type: "morph:storefront-preview-icons",
  requestId: 1,
  icons: [{ name: "Fish", markup: "<svg/>" }],
};

describe("icon messages", () => {
  it("asks for the icons of a package a source file uses", () => {
    expect(parseEditorToPreviewMessage(question)).toEqual(question);
    for (const wrong of [
      { file: "/etc/passwd" },
      { query: "x".repeat(101) },
      { requestId: -1 },
    ]) {
      expect(parseEditorToPreviewMessage({ ...question, ...wrong })).toBeNull();
    }
  });

  it("takes only names and bounded drawings from the page", () => {
    expect(parsePreviewToEditorMessage(answer)).toEqual(answer);
    expect(parsePreviewToEditorMessage({ ...answer, icons: null })).toEqual({
      ...answer,
      icons: null,
    });
    for (const icons of [
      [{ name: 'Fish } from "x"', markup: "" }],
      [{ name: "Fish", markup: `<svg>${"x".repeat(8_001)}` }],
      [{ name: "Fish", markup: "<svg><script>1</script></svg>" }],
      Array.from({ length: 49 }, () => answer.icons[0]),
      "Fish",
    ]) {
      expect(parsePreviewToEditorMessage({ ...answer, icons })).toBeNull();
    }
  });
});
