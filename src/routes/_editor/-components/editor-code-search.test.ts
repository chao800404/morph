import { describe, expect, it } from "vitest";
import {
  findEditorCodeMatches,
  replaceEditorCodeMatches,
} from "./editor-code-search";

const files = [
  {
    path: "src/components/Hero.tsx",
    content: "const Hero = () => <h1>Hero title</h1>;\nexport default Hero;",
  },
  {
    path: "src/routes/index.tsx",
    content: 'import Hero from "../components/Hero";\n<Hero />;',
  },
];

describe("editor code workspace search", () => {
  it("finds matches with source positions across files", () => {
    const matches = findEditorCodeMatches(files, "Hero", {
      matchCase: true,
      wholeWord: true,
      useRegex: false,
    });

    expect(matches).toHaveLength(6);
    expect(matches[0]).toMatchObject({
      path: "src/components/Hero.tsx",
      line: 1,
      column: 7,
    });
    expect(matches.at(-1)).toMatchObject({
      path: "src/routes/index.tsx",
      line: 2,
      column: 2,
    });
  });

  it("supports regular expressions and bounded replacement", () => {
    const replacements = replaceEditorCodeMatches(
      files,
      "Hero(?= title)",
      "Banner",
      { matchCase: true, wholeWord: false, useRegex: true },
    );

    expect(replacements).toEqual([
      {
        path: "src/components/Hero.tsx",
        content:
          "const Hero = () => <h1>Banner title</h1>;\nexport default Hero;",
        replacementCount: 1,
      },
    ]);
  });

  it("returns no results for an invalid regular expression", () => {
    expect(
      findEditorCodeMatches(files, "[", {
        matchCase: false,
        wholeWord: false,
        useRegex: true,
      }),
    ).toEqual([]);
  });

  it("matches baseline positions for multi-line regex, CRLF, Unicode, zero-length matches, and limit", () => {
    const complexFiles = [
      {
        path: "src/i18n.tsx",
        content: "  const title = '你好🚀';\r\n  <div>\r\n    <span>a</span>\r\n  </div>\r\nalpha\nalpha",
      },
      {
        path: "src/other.ts",
        content: "foo\nbar\nbaz\nqux",
      },
    ];

    const baselineLineAndColumn = (content: string, offset: number) => {
      const lines = content.slice(0, offset).split("\n");
      return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
    };

    // Multi-line regex
    const multi = findEditorCodeMatches(complexFiles, "<div>[\\s\\S]*?</div>", {
      matchCase: true,
      wholeWord: false,
      useRegex: true,
    });
    expect(multi).toHaveLength(1);
    expect(multi[0]).toMatchObject({
      line: 2,
      column: 3,
      preview: "<div>",
    });

    // Zero-length regex (`^` / `(?=a)`) across CRLF and Unicode
    const zeroLen = findEditorCodeMatches(complexFiles, "(?=a)", {
      matchCase: false,
      wholeWord: false,
      useRegex: true,
    });
    expect(zeroLen.length).toBeGreaterThan(3);
    for (const m of zeroLen) {
      expect(m.endColumn).toBe(m.column);
    }

    // Exact match against baseline offset formula across CRLF & Unicode
    const unicodeMatches = findEditorCodeMatches(complexFiles, "alpha", {
      matchCase: true,
      wholeWord: true,
      useRegex: false,
    });
    expect(unicodeMatches.map(({ line, column, preview }) => ({ line, column, preview }))).toEqual([
      { line: 5, column: 1, preview: "alpha" },
      { line: 6, column: 1, preview: "alpha" },
    ]);

    const emojiOffset = complexFiles[0]!.content.indexOf("你好🚀");
    const emojiMatches = findEditorCodeMatches(complexFiles, "你好🚀", {
      matchCase: false,
      wholeWord: false,
      useRegex: false,
    });
    expect(emojiMatches[0]).toMatchObject(
      baselineLineAndColumn(complexFiles[0]!.content, emojiOffset),
    );

    // Limit cap
    const capped = findEditorCodeMatches(complexFiles, "a", {
      matchCase: false,
      wholeWord: false,
      useRegex: false,
    }, 3);
    expect(capped).toHaveLength(3);
  });
});
