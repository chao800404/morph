/**
 * What one save makes the Live Preview passes do. They used to parse and
 * rewrite every script of the Theme for any save, a stylesheet's included.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { injectPreviewBindings } from "../ast/inject-preview-bindings";
import * as sourceAst from "../ast/theme-source-ast";
import {
  prepareChangedSourcesForLivePreview,
  prepareSourcesForLivePreview,
} from "./tsx-source-language";

vi.mock("../ast/inject-preview-bindings", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../ast/inject-preview-bindings")>();
  return {
    ...actual,
    injectPreviewBindings: vi.fn(actual.injectPreviewBindings),
  };
});

const injected = vi.mocked(injectPreviewBindings);
beforeEach(() => void injected.mockClear());

const PAGE = `---
import Card from "../components/Card";
export const contentFields = { title: { type: "text" } };
---
<Card client:load />
`;
const astroSite = [
  { path: "package.json", content: `{"dependencies":{"astro":"7.5.0"}}` },
  { path: "src/pages/index.astro", content: PAGE },
  { path: "src/styles/site.css", content: "h1 { color: red }" },
  {
    path: "src/lib/price.ts",
    content: "export const half = (n: number) => n / 2;",
  },
  {
    path: "src/components/Card.tsx",
    content: `export const contentFields = { title: { type: "text" } } as const;
export default function Card({ title = "Hi" }: { title?: string }) { return <h2>{title}</h2>; }
`,
  },
  {
    path: "src/components/Plain.fields.ts",
    content: `export const contentFields = { title: { type: "text" } } as const;\n`,
  },
];
const edit = (path: string, extra: string) => {
  const file = astroSite.find((candidate) => candidate.path === path)!;
  return { path, content: file.content + extra };
};
const full = (file: { path: string; content: string }) =>
  prepareSourcesForLivePreview(
    astroSite.map((saved) => (saved.path === file.path ? file : saved)),
  ).files.find((prepared) => prepared.path === file.path);

describe("a save on an Astro site", () => {
  it.each([
    ["src/pages/index.astro", "<p>more</p>\n"],
    ["src/styles/site.css", "\nh2 { color: blue }"],
    ["src/lib/price.ts", "\nexport const two = 2;"],
  ])("%s goes to the preview as sent, without the passes", (path, extra) => {
    const edited = edit(path, extra);
    const prepared = prepareChangedSourcesForLivePreview([edited], astroSite);
    expect(injected).not.toHaveBeenCalled();
    expect(prepared.files).toEqual([full(edited)]);
    expect(prepared.files).toEqual([edited]);
    expect(prepared.snapshot).toHaveLength(astroSite.length);
  });

  it.each([
    ["src/components/Card.tsx", "\n// edited\n"],
    ["src/components/Plain.fields.ts", "\n// edited\n"],
  ])("%s is still prepared as a full layout prepares it", (path, extra) => {
    const edited = edit(path, extra);
    const prepared = prepareChangedSourcesForLivePreview([edited], astroSite);
    expect(prepared.files).toEqual([full(edited)]);
    expect(prepared.files[0]!.content).not.toBe(edited.content);
  });

  it("runs the passes when a file beside the pages is rewritten by them", () => {
    const beside = {
      path: "src/pages/_Row.tsx",
      content: astroSite[4]!.content,
    };
    const edited = edit("src/pages/index.astro", "<p>more</p>\n");
    const prepared = prepareChangedSourcesForLivePreview(
      [edited],
      [...astroSite, beside],
    );
    expect(
      prepared.snapshot.find((file) => file.path === beside.path)!.content,
    ).not.toBe(beside.content);
  });
});

describe("the modules the passes parse", () => {
  it("leaves an Astro site's plain logic unread, with the same result", () => {
    const logic = Array.from({ length: 5 }, (_, index) => ({
      path: `src/lib/logic-${index}.ts`,
      content: `export const value${index} = (n: number) => (n < 2 ? n : n / 2);\n`,
    }));
    const read: string[] = [];
    const create = sourceAst.createThemeSourceAstReader;
    const spy = vi
      .spyOn(sourceAst, "createThemeSourceAstReader")
      .mockImplementation((files) => {
        const reader = create(files);
        return {
          ast: (path, content) => (read.push(path), reader.ast(path, content)),
          read: (path, content) => (
            read.push(path),
            reader.read(path, content)
          ),
        };
      });
    try {
      const withLogic = injectPreviewBindings([...astroSite, ...logic]);
      expect(read).toContain("src/components/Card.tsx");
      expect(read.filter((path) => path.includes("logic-"))).toEqual([]);
      expect(withLogic.files.slice(astroSite.length)).toEqual(logic);
      expect(withLogic.annotated).toEqual(
        injectPreviewBindings(astroSite).annotated,
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe("scoped preparation when the caller does not need a full snapshot", () => {
  it("skips parsing unrelated sibling TSX files while keeping output byte-identical", () => {
    const edited = {
      path: "src/components/Edited.tsx",
      content: `export default function Edited() { return <section><h1>Hello</h1></section>; }\n`,
    };
    const siblings = Array.from({ length: 4 }, (_, index) => ({
      path: `src/components/Sibling${index}.tsx`,
      content: `export default function Sibling${index}() { return <div><span>S${index}</span></div>; }\n`,
    }));
    const site = [
      { path: "package.json", content: `{"dependencies":{"astro":"7.5.0"}}` },
      { path: "src/pages/index.astro", content: PAGE },
      edited,
      ...siblings,
    ];
    const read: string[] = [];
    const create = sourceAst.createThemeSourceAstReader;
    const spy = vi
      .spyOn(sourceAst, "createThemeSourceAstReader")
      .mockImplementation((files) => {
        const reader = create(files);
        return {
          ast: (path, content) => (read.push(path), reader.ast(path, content)),
          read: (path, content) => (
            read.push(path),
            reader.read(path, content)
          ),
        };
      });
    try {
      const changed = [{ path: edited.path, content: edited.content + "// saved\n" }];
      const scoped = prepareChangedSourcesForLivePreview(changed, site, {
        includeSnapshot: false,
      });
      expect(read).toContain(edited.path);
      expect(read.filter((path) => path.includes("Sibling"))).toEqual([]);
      expect(scoped.files).toEqual(
        prepareSourcesForLivePreview(
          site.map((file) => (file.path === edited.path ? changed[0]! : file)),
        ).files.filter((file) => file.path === edited.path),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("matches full prepareSourcesForLivePreview for sidecars, row components, route sections, and contentFields hoisting", () => {
    const rowCard = {
      path: "src/components/RowCard.tsx",
      content: `export default function RowCard({ label }: { label: string }) { return <span>{label}</span>; }\n`,
    };
    const rowList = {
      path: "src/components/RowList.tsx",
      content: `import RowCard from "./RowCard";
export const contentFields = { items: { type: "list", fields: { label: { type: "text" } } } } as const;
export default function RowList({ items = [] }: { items?: Array<{ id: string; label: string }> }) {
  return <div>{items.map((item) => <RowCard key={item.id} label={item.label} />)}</div>;
}
`,
    };
    const sidecarComponent = {
      path: "src/components/WithSidecar.tsx",
      content: `export default function WithSidecar({ title = "Hi" }: { title?: string }) { return <h2>{title}</h2>; }\n`,
    };
    const sidecarFile = {
      path: "src/components/WithSidecar.fields.ts",
      content: `export const contentFields = { title: { type: "text" } } as const;\n`,
    };
    const sharedExport = {
      path: "src/components/SharedFields.tsx",
      content: `export const contentFields = { heading: { type: "text" } } as const;
export default function SharedFields({ heading = "Shared" }: { heading?: string }) { return <h3>{heading}</h3>; }
`,
    };
    const consumer = {
      path: "src/components/Consumer.tsx",
      content: `import { contentFields as shared } from "./SharedFields";
export const summary = Object.keys(shared).length;
export default function Consumer() { return <p>{summary}</p>; }
`,
    };
    const route = {
      path: "src/routes/index.tsx",
      content: `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import RowList from "../components/RowList";
import SharedFields from "../components/SharedFields";
export const Route = createFileRoute("/")({ component: Home });
function Home() {
  const hero = content("hero");
  return <main><RowList items={hero.items} /><SharedFields heading={hero.heading} /></main>;
}
`,
    };
    const unrelated = {
      path: "src/components/Unrelated.tsx",
      content: `export default function Unrelated() { return <footer>ok</footer>; }\n`,
    };
    const site = [
      rowCard,
      rowList,
      sidecarComponent,
      sidecarFile,
      sharedExport,
      consumer,
      route,
      unrelated,
    ];

    for (const target of [rowCard, sidecarComponent, sharedExport]) {
      const changed = [{ path: target.path, content: target.content + "// edit\n" }];
      const nextSite = site.map((file) =>
        file.path === target.path ? changed[0]! : file,
      );
      const expected = prepareSourcesForLivePreview(nextSite);
      const scoped = prepareChangedSourcesForLivePreview(changed, site, {
        includeSnapshot: false,
      });
      for (const file of scoped.files) {
        expect(file).toEqual(
          expected.files.find((entry) => entry.path === file.path),
        );
      }
      expect(scoped.files.find((file) => file.path === target.path)).toEqual(
        expected.files.find((file) => file.path === target.path),
      );
    }

    // Editing a file under src/routes/ keeps the full snapshot even if includeSnapshot is false.
    const routeChanged = [{ path: route.path, content: route.content + "// route edit\n" }];
    const routeNextSite = site.map((file) =>
      file.path === route.path ? routeChanged[0]! : file,
    );
    const routeResult = prepareChangedSourcesForLivePreview(routeChanged, site, {
      includeSnapshot: false,
    });
    expect(routeResult.snapshot).toEqual(
      prepareSourcesForLivePreview(routeNextSite).files,
    );
  });
});
