import { describe, expect, it } from "vitest";

import { iconUseAt, replaceIcon } from "./icon-source";

const page = (body: string, imports = "IconX, IconHand") =>
  `import { ${imports} } from "@tabler/icons-react";\nexport default () => <p>${body}</p>;\n`;
const change = (source: string, next: string, use = "<IconX") =>
  replaceIcon(source, source.indexOf(use), next);

describe("iconUseAt", () => {
  it("says the package an icon is from", () => {
    const source = page("<IconX />", "IconX");
    expect(iconUseAt(source, source.indexOf("<IconX"))).toEqual({
      name: "IconX",
      module: "@tabler/icons-react",
    });
  });

  it.each([
    [
      "a file of the site",
      `import { IconX } from "./icons";\nexport default () => <IconX />;`,
    ],
    [
      "an aliased file of the site",
      `import { IconX } from "@/icons";\nexport default () => <IconX />;`,
    ],
    [
      "a default import",
      `import IconX from "icons/x";\nexport default () => <IconX />;`,
    ],
    [
      "a name given by the code around it",
      `import { IconX } from "icons";\nexport default ({ IconX }) => <IconX />;`,
    ],
    [
      "a variable",
      `import { A, B } from "icons";\nconst IconX = Math.random() ? A : B;\nexport default () => <IconX />;`,
    ],
    [
      "a type",
      `import type { IconX } from "icons";\nexport default () => <IconX />;`,
    ],
    [
      "a module made by the build",
      `import { IconX } from "virtual:icons";\nexport default () => <IconX />;`,
    ],
    [
      "a name a class has",
      `import { IconX } from "icons";\nconst C = class IconX { a() { return <IconX />; } };`,
    ],
  ])("does not guess for %s", (_name, source) => {
    expect(iconUseAt(source, source.indexOf("<IconX"))).toBeNull();
    expect(change(source, "IconHeart")).toBeNull();
  });
});

describe("replaceIcon", () => {
  it("takes the place of an icon that is used once", () => {
    expect(change(page("<IconX size={2} /><IconHand />"), "IconHeart")).toBe(
      page("<IconHeart size={2} /><IconHand />", "IconHeart, IconHand"),
    );
  });

  it("leaves another use of the same icon as it is", () => {
    expect(change(page("<IconX></IconX><IconX />", "IconX"), "IconHeart")).toBe(
      page("<IconHeart></IconHeart><IconX />", "IconX, IconHeart"),
    );
  });

  it("uses an icon the file has already", () => {
    expect(change(page("<IconX /><IconHand />"), "IconHand")).toBe(
      page("<IconHand /><IconHand />", "IconHand"),
    );
    expect(
      change(page("<IconX /><IconHand />", "IconHand, IconX"), "IconHand"),
    ).toBe(page("<IconHand /><IconHand />", "IconHand"));
  });

  it("does not take a name the file uses for something else", () => {
    const source = `import { X } from "lucide-react";\nconst Heart = 1;\nexport default () => <X />;\n`;
    expect(change(source, "Heart", "<X")).toBe(
      `import { Heart as Heart2 } from "lucide-react";\nconst Heart = 1;\nexport default () => <Heart2 />;\n`,
    );
  });

  it("does not use an icon whose name means something else there", () => {
    const source = `import { IconX, IconHand } from "icons";\nexport default ({ IconHand }) => <p>{IconHand}<IconX /></p>;\n`;
    expect(change(source, "IconHand")).toBe(
      `import { IconHand as IconHand2, IconHand } from "icons";\nexport default ({ IconHand }) => <p>{IconHand}<IconHand2 /></p>;\n`,
    );
  });

  it("leaves an import beside a comment", () => {
    const source = page("<IconX /><IconHand />", "IconX /* old */, IconHand");
    expect(change(source, "IconHand")).toBe(
      page("<IconHand /><IconHand />", "IconX /* old */, IconHand"),
    );
  });

  it("is not stopped by a name that is only read or a label", () => {
    const source = `import { X } from "lucide-react";\nconst { X: other } = { X: 1 };\nexport default ({ icon = 1 }: { icon?: typeof other }) => <X />;\n`;
    expect(change(source, "Heart", "<X")).toBe(
      source.replace("{ X } from", "{ Heart } from").replace("<X", "<Heart"),
    );
  });

  it("keeps a type that has the icon's name", () => {
    const source = `import { X } from "lucide-react";\ntype Icon = typeof X;\nexport default () => <X />;\n`;
    expect(change(source, "Heart", "<X")).toBe(
      `import { X, Heart } from "lucide-react";\ntype Icon = typeof X;\nexport default () => <Heart />;\n`,
    );
  });
});
