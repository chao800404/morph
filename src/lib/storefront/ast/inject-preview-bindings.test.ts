// @vitest-environment node
import ts from "typescript";
import { parse as parseBabel } from "@babel/parser";
import { describe, expect, it } from "vitest";
import { injectPreviewBindings } from "./inject-preview-bindings";
import * as starterV3 from "../starter-theme-v3-files";
import { STARTER_THEME_FILES } from "../starter-theme-files";
import { STARTER_THEME_CATALOG_FILES } from "../starter-theme-catalog-files";
import {
  BAS_CASES,
  BAS_HERO_PATH,
  BAS_HERO_SOURCE,
  basRouteSource,
} from "@/lib/test-utils/binding-acceptance-cases";
import { B1_EXTRA_CASES } from "@/lib/test-utils/binding-acceptance-b1-cases";
import { livePreviewPlatformFiles } from "@/lib/test-utils/live-preview-render";
import { componentPropElements } from "./theme-content-provenance";

const injectTestFiles = (
  files: Array<{ path: string; content: string }>,
  options: Parameters<typeof injectPreviewBindings>[1] = {},
) => {
  const hasRoute = files.some((file) => file.path.startsWith("src/routes/"));
  if (!hasRoute) return injectPreviewBindings(files, options);

  const suppliedPaths = new Set(files.map((file) => file.path));
  const platformFiles = livePreviewPlatformFiles().filter(
    (file) =>
      file.path === "src/morph/content.ts" && !suppliedPaths.has(file.path),
  );
  const routeComponents = ["Hero", "Promo", "CategoryShowcase"]
    .map((name) => ({
      path: `src/components/${name}.tsx`,
      content: `export default function ${name}() { return null; }`,
    }))
    .filter((file) => !suppliedPaths.has(file.path));
  return injectPreviewBindings(
    [...files, ...platformFiles, ...routeComponents],
    options,
  );
};

const run = (content: string, path = "src/components/Hero.tsx") =>
  injectTestFiles([{ path, content }]).files[0]!.content;
/**
 * The same, without Morph's hide guard (`theme-hide-guard.ts`): for a test of
 * the editor's own wrappers, which the guard would enclose. The guard's own
 * nesting with them is tested in `theme-hide-guard.test.ts`.
 */
const runWithoutHideGuard = (
  content: string,
  path = "src/components/Hero.tsx",
) =>
  injectTestFiles([{ path, content }], { hideGuards: false }).files[0]!.content;

const DECLARES = `export const contentFields = {
  heading: { type: "text", label: "Heading" },
  items: {
    type: "array",
    label: "Items",
    fields: { title: { type: "text" }, image: { type: "image" } },
  },
} as const;
`;

describe("writing editor identity into a Theme for a real React preview", () => {
  it("keeps section and field markers when a recovered route uses its remaining component", () => {
    const routeFile = "src/routes/error-recovery.tsx";
    const componentFile = "src/components/KeptCard.tsx";
    const files = [
      ...livePreviewPlatformFiles(),
      {
        path: componentFile,
        content: `export const contentFields = {
  title: { type: "text", label: "Card title" },
} as const;
type KeptCardProps = { title?: string };
export default function KeptCard({ title = "Kept default" }: KeptCardProps) {
  return <section><h2>{title}</h2></section>;
}`,
      },
      {
        path: routeFile,
        content: `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import KeptCard from "../components/KeptCard";
export const Route = createFileRoute("/error-recovery")({ component: Page });
function Page() {
  return <main><KeptCard {...content("error-recovery")} /></main>;
}`,
      },
    ];

    const result = injectPreviewBindings(files);
    const routeOutput = result.files.find((file) => file.path === routeFile)!.content;
    const componentOutput = result.files.find(
      (file) => file.path === componentFile,
    )!.content;

    expect(result.sections[routeFile]).toContain("error-recovery");
    expect(routeOutput).toContain(
      '<div data-storefront-section-id="error-recovery" style={{ display: "contents" }}>',
    );
    expect(componentOutput).toContain('data-storefront-field="title"');
  });

  it("threads proven per-field props from a route into the component's DOM fields", () => {
    const testCase = BAS_CASES.find((entry) => entry.id === "c2")!;
    const route = basRouteSource(testCase, "content");
    const files = [
      ...livePreviewPlatformFiles(),
      { path: BAS_HERO_PATH, content: BAS_HERO_SOURCE },
      { path: testCase.routeFile, content: route },
    ];

    const output = injectPreviewBindings(files).files;
    const routeOutput = output.find((file) => file.path === testCase.routeFile)!.content;
    const componentOutput = output.find((file) => file.path === BAS_HERO_PATH)!.content;

    const componentBinding = componentPropElements(
      BAS_HERO_SOURCE,
      "default",
    );
    expect(componentBinding.threadable).toBe(true);
    expect(componentBinding.elements.map((element) => element.prop)).toEqual([
      "title",
      "desc",
    ]);
    expect(routeOutput).toContain(
      '__morphRow={{ fields: { "title": "title", "desc": "desc" }, bindingStates: { "title": "cms-field", "desc": "cms-field" } }}',
    );
    expect(routeOutput).toContain('data-storefront-section-id="hero"');
    expect(componentOutput).toContain('__morphRowContext.fields["title"] ?? ""');
    expect(componentOutput).toContain('__morphRowContext.fields["desc"] ?? ""');
    // The same component may also be rendered as a list row elsewhere in the
    // workspace. Its generated path is therefore conditional on receiving an
    // actual row path; the section thread alone must not manufacture one.
    expect(componentOutput).toContain(
      'data-storefront-field-path={__morphRowContext?.fields["title"] && __morphRowContext.path ? `${__morphRowContext.path}.${__morphRowContext.fields["title"]}` : undefined}',
    );
  });

  it("emits the protocol's untraced state when a prop passes through author code", () => {
    const routeFile = "src/routes/b1-untraced-state.tsx";
    const files = [
      {
        path: routeFile,
        content: `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import BasHero from "../components/BasHero";
export const Route = createFileRoute("/b1-untraced-state")({ component: Home });
function opaque(value: string) { return value; }
function Home() {
  const hero = content("hero");
  return <BasHero title={opaque(hero.title)} desc={hero.desc} />;
}`,
      },
      {
        path: BAS_HERO_PATH,
        content: `${BAS_HERO_SOURCE}`,
      },
    ];

    const output = injectTestFiles(files).files;
    const routeOutput = output.find((file) => file.path === routeFile)!.content;

    expect(routeOutput).toContain(
      'bindingStates: { "title": "untraced", "desc": "cms-field" }',
    );
    expect(routeOutput).not.toContain('"title": "unknown"');
  });

  it("reads the picture morphImage() spreads as the element's src", () => {
    const hero = (attributes: string) => `import { morphImage } from "@morph/sdk";
export const contentFields = {
  image: { type: "image", label: "Image" },
} as const;
export default function Hero({ image }: { image?: { src?: string; alt?: string } }) {
  return <section><img ${attributes} alt={image?.alt} /></section>;
}
`;
    const fieldOf = (attributes: string) =>
      /<img[^>]*data-storefront-field="([^"]+)"/.exec(
        run(hero(attributes)),
      )?.[1];
    expect(fieldOf("src={image?.src}")).toBe("image");
    expect(
      fieldOf("src={image?.src} srcSet={morphImage(image?.src).srcSet}"),
    ).toBe("image");
    expect(fieldOf('{...morphImage(image, { sizes: "50vw" })}')).toBe("image");
    expect(fieldOf("{...other(image)}")).toBeUndefined();
  });

  it("evaluates a spread once and labels fields only when the spread owns them", () => {
    const testCase = BAS_CASES.find((entry) => entry.id === "c4a")!;
    const files = [
      ...livePreviewPlatformFiles(),
      { path: BAS_HERO_PATH, content: BAS_HERO_SOURCE },
      {
        path: testCase.routeFile,
        content: basRouteSource(testCase, "content"),
      },
    ];
    const output = injectPreviewBindings(files).files;
    const routeOutput = output.find((file) => file.path === testCase.routeFile)!.content;

    expect(routeOutput).toContain('__morphB1Spread0 = (content("hero"))');
    expect(routeOutput).toContain('Object.prototype.hasOwnProperty.call(__morphB1Spread0, "title")');
    expect(routeOutput).toContain('__morphB1Spread0["title"] !== undefined');
    expect(routeOutput).toContain('"title": (__morphB1Spread0 != null');
    expect(routeOutput).toContain(
      '"title": (__morphB1Spread0 != null && Object.prototype.hasOwnProperty.call(__morphB1Spread0, "title")',
    );
    expect(routeOutput).toContain('? "cms-field" : "not-cms"');
    expect(routeOutput.indexOf('{...(__morphB1Spread0 = (content("hero")))}'))
      .toBeLessThan(routeOutput.indexOf("__morphRow={{ fields:"));
    expect(
      ts.transpileModule(routeOutput, {
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
        reportDiagnostics: true,
      }).diagnostics,
    ).toEqual([]);
  });

  it("does not change an awaited JSX prop's scope to track a conditional spread", () => {
    const routeFile = "src/routes/awaited-spread.tsx";
    const source = `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import BasHero from "../components/BasHero";
export const Route = createFileRoute("/awaited-spread")({ component: Home });
async function Home() {
  const hero = content("hero");
  return <main><BasHero title="Code literal" {...hero} desc={await Promise.resolve("async desc")} /></main>;
}`;
    const output = injectPreviewBindings([
      ...livePreviewPlatformFiles(),
      { path: BAS_HERO_PATH, content: BAS_HERO_SOURCE },
      { path: routeFile, content: source },
    ]).files;
    const routeOutput = output.find((file) => file.path === routeFile)!.content;

    expect(routeOutput).toContain('desc={await Promise.resolve("async desc")}');
    expect(routeOutput).toContain('"title": "untraced"');
    expect(routeOutput).not.toContain("__morphB1Spread0");
    expect(() =>
      parseBabel(routeOutput, {
        sourceType: "module",
        plugins: ["jsx", "typescript"],
      }),
    ).not.toThrow();
  });

  it("keeps spread tracking when await belongs to a nested async prop callback", () => {
    const routeFile = "src/routes/nested-async-spread.tsx";
    const source = `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import BasHero from "../components/BasHero";
export const Route = createFileRoute("/nested-async-spread")({ component: Home });
function Home() {
  const hero = content("hero");
  return <main><BasHero {...hero} desc={async () => await Promise.resolve("async desc")} /></main>;
}`;
    const output = injectPreviewBindings([
      ...livePreviewPlatformFiles(),
      { path: BAS_HERO_PATH, content: BAS_HERO_SOURCE },
      { path: routeFile, content: source },
    ]).files;
    const routeOutput = output.find((file) => file.path === routeFile)!.content;

    expect(routeOutput).toContain("__morphB1Spread0");
    expect(() =>
      parseBabel(routeOutput, {
        sourceType: "module",
        plugins: ["jsx", "typescript"],
      }),
    ).not.toThrow();
  });

  it("keeps the literal fallback unclaimed when the later section spread lacks the prop", () => {
    const testCase = B1_EXTRA_CASES.find((entry) => entry.id === "p4a")!;
    const routePath = "/bas-p4a-inspector";
    const routeFile = "src/routes/bas-p4a-inspector.tsx";
    const files = [
      ...livePreviewPlatformFiles(),
      { path: BAS_HERO_PATH, content: BAS_HERO_SOURCE },
      {
        path: routeFile,
        content: basRouteSource(testCase, "content", { routePath }),
      },
    ];
    const output = injectPreviewBindings(files).files;
    const routeOutput = output.find((file) => file.path === routeFile)!.content;
    const componentOutput = output.find((file) => file.path === BAS_HERO_PATH)!.content;

    expect(routeOutput).toContain('title="Code literal P4a"');
    expect(routeOutput).toContain('__morphRow={{ fields:');
    expect(routeOutput).toContain('"title": (__morphB1Spread0 != null');
    expect(routeOutput).toContain('? "title" : ""');
    expect(routeOutput).toContain('? "cms-field" : "not-cms"');
    expect(componentOutput).toContain('__morphRowContext.fields["title"] ?? ""');
    expect(componentOutput).toContain(
      'data-morph-binding-state={__morphRowContext?.bindingStates?.["title"] ?? undefined}',
    );
    expect(
      ts.transpileModule(routeOutput, {
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
        reportDiagnostics: true,
      }).diagnostics,
    ).toEqual([]);
  });

  it("marks a derived prop as display-only metadata, not as a stored field claim", () => {
    const testCase = BAS_CASES.find((entry) => entry.id === "c6b")!;
    const files = [
      ...livePreviewPlatformFiles(),
      { path: BAS_HERO_PATH, content: BAS_HERO_SOURCE },
      {
        path: testCase.routeFile,
        content: basRouteSource(testCase, "content"),
      },
    ];
    const output = injectPreviewBindings(files).files;
    const routeOutput = output.find((file) => file.path === testCase.routeFile)!.content;
    const componentOutput = output.find((file) => file.path === BAS_HERO_PATH)!.content;

    expect(routeOutput).toContain('"title": "derived"');
    expect(routeOutput).not.toContain('"title": "cms-field"');
    expect(componentOutput).toContain("data-morph-binding-state=");
  });

  it("names the field an element shows, from the expression it renders", () => {
    const out = run(`${DECLARES}
export default function Hero({ heading }) {
  return <h1>{heading}</h1>;
}
`);
    expect(out).toContain('data-storefront-field="heading"');
    expect(out).toContain("{heading}</h1>");
  });

  it("records where in the source each element was written", () => {
    const out = run(
      `export default function Hero() {\n  return <p>hi</p>;\n}\n`,
    );
    // The `<`, not the tag name: the Inspector looks this value up in the
    // parsed source, which keys elements by their opening tag. Anchoring one
    // column to the right resolved to nothing and disabled every style
    // control on every element the author had not marked by hand.
    expect(out).toContain('data-morph-loc="src/components/Hero.tsx:2:10"');
  });

  it("addresses a repeated row by index, evaluated when React runs the loop", () => {
    const out = run(`${DECLARES}
export default function Hero({ items = [] }) {
  return (
    <ul>
      {items.map((item, index) => (
        <li key={item.id}>{item.title}</li>
      ))}
    </ul>
  );
}
`);
    // A template expression, because the index only exists at run time.
    expect(out).toContain(
      "data-storefront-field-path={`items.${index}.title`}",
    );
    expect(out).toContain('data-storefront-field="title"');
  });

  it("gives each row an identity that survives a reorder", () => {
    const out = run(`${DECLARES}
export default function Hero({ items = [] }) {
  return <ul>{items.map((item, index) => <li key={item.id}>{item.title}</li>)}</ul>;
}
`);
    expect(out).toContain("data-storefront-item-id={item?.id}");
  });

  it("follows a member chain to the field it reads into", () => {
    const out = run(`${DECLARES}
export default function Hero({ items = [] }) {
  return <ul>{items.map((item, i) => <img key={i} src={item.image?.src ?? ""} />)}</ul>;
}
`);
    expect(out).toContain('data-storefront-field="image"');
    expect(out).toContain("data-storefront-field-path={`items.${i}.image`}");
  });

  it("follows a grouped top-level value without an authored marker", () => {
    const out = run(`export const contentFields = {
  image: { type: "image" },
} as const;
export default function Hero({ image }) {
  return <img src={image?.src ?? "/fallback.png"} alt={image?.alt ?? ""} />;
}
`);
    expect(out).toContain('data-storefront-field="image"');
    expect(out).not.toContain('data-storefront-field="src"');
  });

  describe("an index the callback did not ask for", () => {
    const DECLARES_ROWS = `export const contentFields = {
  items: { type: "array", fields: { title: { type: "text" } } },
} as const;
`;
    const rows = (callback: string) =>
      run(`${DECLARES_ROWS}
export default function Hero({ items = [] }) {
  return <ul>{items.map(${callback})}</ul>;
}
`);

    /**
     * `map` passes the index whether or not the callback asked for it, so the
     * compiler takes it. Requiring the author to write it would put an editor
     * implementation detail into ordinary React — and it could not be enforced
     * anyway, since TypeScript accepts a callback with fewer parameters.
     */
    it("is written in, so the rows can be told apart", () => {
      const out = rows("(item) => (<li key={item.title}>{item.title}</li>)");
      expect(out).toContain("items.map((item, __morphRow0) =>");
      expect(out).toContain(
        "data-storefront-field-path={`items.${__morphRow0}`}",
      );
    });

    it("carries the generated index into a field inside the row", () => {
      const out = run(`import ThemeLink from "../morph/link";
export const contentFields = {
  items: { type: "array", fields: { title: { type: "text" } } },
} as const;
export default function Hero({ items = [] }) {
  return <nav>{items.map(item => <ThemeLink>{item.title}</ThemeLink>)}</nav>;
}
`);
      expect(out).toContain(
        "data-storefront-field-path={`items.${__morphRow0}.title`}",
      );
    });

    it("does not shadow an identifier the author already uses", () => {
      const out = run(`${DECLARES_ROWS}
const __morphRow0 = "author value";
export default function Hero({ items = [] }) {
  return <ul>{items.map(item => <li>{__morphRow0}: {item.title}</li>)}</ul>;
}
`);
      expect(out).toContain("items.map((item, __morphRow1) =>");
      expect(out).toContain("{__morphRow0}");
    });

    // `item => …` has no brackets to put a second parameter inside.
    it("brings brackets with it when the parameter had none", () => {
      const out = rows("item => (<li key={item.title}>{item.title}</li>)");
      expect(out).toContain("items.map((item, __morphRow0) =>");
    });

    it("leaves a callback that already takes one alone", () => {
      const out = rows("(item, i) => (<li key={i}>{item.title}</li>)");
      expect(out).not.toContain("__morphRow");
      expect(out).toContain("data-storefront-field-path={`items.${i}`}");
    });

    // A destructured row still has a position, even with no name to bind.
    it("addresses a destructured row", () => {
      const out = rows("({ title }) => (<li key={title}>{title}</li>)");
      expect(out).toContain("items.map(({ title }, __morphRow0) =>");
    });

    // Two names in one file would shadow each other in a nested callback.
    it("gives each map its own name", () => {
      const out = run(`${DECLARES_ROWS}
export default function Hero({ items = [] }) {
  return (
    <ul>
      {items.map(item => (<li key={item.title}>{item.title}</li>))}
      {items.map(item => (<li key={item.title}>{item.title}</li>))}
    </ul>
  );
}
`);
      expect(out).toContain("__morphRow0");
      expect(out).toContain("__morphRow1");
    });

    // A map over something that is not a declared repeated field is the
    // component's own code, and is left exactly as written.
    it("does not touch a map the editor has no claim on", () => {
      const out = run(`${DECLARES_ROWS}
export default function Hero() {
  return <ul>{[1, 2].map(value => (<li key={value}>{value}</li>))}</ul>;
}
`);
      expect(out).not.toContain("__morphRow");
    });
  });

  describe("content shown through a component", () => {
    it("puts identity on the anchor-forwarding platform ThemeLink", () => {
      const out = run(`import ActionLink from "../morph/link";
export const contentFields = {
  actionLabel: { type: "text" },
} as const;
export default function Hero({ actionLabel, action }) {
  return <ActionLink link={action}>{actionLabel}</ActionLink>;
}
`);
      expect(out).toMatch(
        /<ActionLink[^>]*data-morph-loc="src\/components\/Hero\.tsx:6:10"[^>]*data-storefront-field="actionLabel"/,
      );
      expect(out).not.toContain("<span");
    });

    // An attribute put on an opaque component arrives as a prop it is free to
    // ignore, so only those components keep the transparent wrapper.
    it("wraps an unrelated component with the same local name", () => {
      const out = run(`export const contentFields = {
  actionLabel: { type: "text" },
} as const;
export default function Hero({ actionLabel, action }) {
  return <ThemeLink link={action}>{actionLabel}</ThemeLink>;
}
`);
      expect(out).toContain(
        '<span data-storefront-field="actionLabel" style={{ display: "contents" }}>',
      );
      expect(withoutUseNotes(out)).toContain("</ThemeLink></span>");
    });

    // A `div` inside a paragraph closes it early, so the preview would break a
    // layout the build renders correctly.
    it("wraps with a span, which is valid where content lives", () => {
      const out = run(`export const contentFields = {
  actionLabel: { type: "text" },
} as const;
export default function Hero({ actionLabel }) {
  return <p>Read <ThemeLink>{actionLabel}</ThemeLink> now</p>;
}
`);
      expect(out).toContain('<span data-storefront-field="actionLabel"');
      expect(out).not.toMatch(/<div[^>]*data-storefront-field="actionLabel"/);
    });

    it("carries the row's path and identity when it sits in a loop", () => {
      const out = run(`${DECLARES}
export default function Hero({ items = [] }) {
  return (
    <ul>
      {items.map((item, i) => (
        <li key={item.id}>
          <ThemeLink link={item.link}>{item.title}</ThemeLink>
        </li>
      ))}
    </ul>
  );
}
`);
      expect(out).toContain('<span data-storefront-field="title"');
      expect(out).toContain("data-storefront-field-path={`items.${i}.title`}");
      expect(out).toContain("data-storefront-item-id={item?.id}");
    });

    it("wraps a component row once, not once as a row and again as content", () => {
      const out = run(`${DECLARES}
export default function Hero({ items = [] }) {
  return <ul>{items.map((item, i) => <Card key={item.id} title={item.title} />)}</ul>;
}
`);
      expect(
        (out.match(/style=\{\{ display: "contents" \}\}/g) ?? []).length,
      ).toBe(1);
    });

    it("carries the row's key onto the wrapper that replaced it", () => {
      // The wrapper is the array child now. Without the key React matches
      // these by position, so moving one row remounts every row below it.
      const out = run(`${DECLARES}
export default function Hero({ items = [] }) {
  return <ul>{items.map((item, i) => <Card key={item.id} title={item.title} />)}</ul>;
}
`);
      expect(out).toContain("<div key={item.id} data-storefront-field=");
    });

    it("leaves a section alone, which is wrapped as a section already", () => {
      const out = run(
        `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import Hero from "../components/Hero";
export const Route = createFileRoute("/")({ component: Page });
function Page() {
  return <main><Hero {...content("starter-hero")} /></main>;
}
`,
        "src/routes/index.tsx",
      );
      expect(out).toContain('data-storefront-section-id="starter-hero"');
      expect(out).not.toContain("<span data-storefront-field");
    });

    it("wraps a section bound through a page variable the same way", () => {
      const out = run(
        `import { morph } from "../morph/content";
import { createFileRoute } from "@tanstack/react-router";
import Hero from "../components/Hero";
import Promo from "../components/Promo";
export const Route = createFileRoute("/home")({ component: Page });
async function Page() {
  const home = await morph.pages.get("/home");
  return <main><Hero {...home["starter-hero"]} /><Promo {...home.promo} /></main>;
}
`,
        "src/routes/index.tsx",
      );
      expect(out).toContain('data-storefront-section-id="starter-hero"');
      expect(out).toContain('data-storefront-section-id="promo"');
    });

    it("wraps nothing the component never declared", () => {
      const out = run(`export default function Hero({ actionLabel, action }) {
  return <ThemeLink link={action}>{actionLabel}</ThemeLink>;
}
`);
      expect(out).not.toContain("data-storefront-field");
    });

    it("says so when a rule that counts children would notice the wrapper", () => {
      const result = injectPreviewBindings([
        {
          path: "src/components/Hero.tsx",
          content: `export const contentFields = {
  actionLabel: { type: "text" },
} as const;
export default function Hero({ actionLabel }) {
  return (
    <div className="space-y-5">
      <p>Intro</p>
      <ThemeLink>{actionLabel}</ThemeLink>
    </div>
  );
}
`,
        },
      ]);
      expect(result.warnings[0]?.message).toContain("space-y");
    });

    // The wrapper is not in the author's source, so a style edit aimed at it
    // would have nothing to patch.
    it("gives the wrapper no source position", () => {
      const out = run(`export const contentFields = {
  actionLabel: { type: "text" },
} as const;
export default function Hero({ actionLabel }) {
  return <ThemeLink>{actionLabel}</ThemeLink>;
}
`);
      expect(out).not.toMatch(/<span[^>]*data-morph-loc/);
    });
  });

  it("marks nothing the component never declared", () => {
    // A compiler cannot see which props arrived, so the declaration is the
    // only statement of intent it has. Marking more would put fields in the
    // Inspector that write nowhere.
    const out = run(`${DECLARES}
export default function Hero({ heading, secret }) {
  return <><h1>{heading}</h1><span>{secret}</span></>;
}
`);
    expect(out).toContain('data-storefront-field="heading"');
    expect(out).not.toContain('data-storefront-field="secret"');
  });

  it("leaves another component's element to that component", () => {
    const out = run(`${DECLARES}
export default function Hero({ heading }) {
  return <ThemeLink label={heading} />;
}
`);
    expect(out).not.toContain("data-storefront-field=");
  });

  it("never overwrites an attribute the author wrote by hand", () => {
    // The author's marker stays exactly as written. It used to be taken as
    // the element's field too, on the grounds that it marks what the analysis
    // cannot see; it no longer is (2026-10-10 decision: a marker is a hint,
    // never where an edit goes). `shown` cannot be traced to `heading`, so
    // the element is refused beside the marker — see the describe below.
    const source = `${DECLARES}
export default function Hero({ heading }) {
  const shown = heading ?? "";
  return <h1 data-storefront-field="heading">{shown}</h1>;
}
`;
    const out = run(source);
    expect(out.match(/data-storefront-field="heading"/g)).toHaveLength(1);
    expect(out).toContain('data-morph-field-refused="unproven"');
  });

  it("leaves a row alone when the array is not something it can address", () => {
    const out = run(`${DECLARES}
export default function Hero({ getItems }) {
  return <ul>{getItems().map((item, i) => <li key={i}>{item.title}</li>)}</ul>;
}
`);
    expect(out).not.toContain("data-storefront-field-path");
  });

  it("keeps everything the author wrote exactly as they wrote it", () => {
    const source = `${DECLARES}
export default function Hero({ heading }) {
  // A comment they care about
  return <h1   className="a"  >{heading}</h1>;
}
`;
    const out = run(source);
    expect(out).toContain("// A comment they care about");
    expect(out).toContain('className="a"');
    // Only added text; nothing removed.
    for (const line of source.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("return <h1")) {
        expect(out).toContain(trimmed);
      }
    }
  });

  it("hands unparseable source back untouched rather than guessing", () => {
    const source = `export default function Hero() { return <h1>{ <<< }</h1>; }`;
    const result = injectPreviewBindings([
      { path: "src/components/Hero.tsx", content: source },
    ]);
    expect(result.files[0]!.content).toBe(source);
    expect(result.skipped[0]?.path).toBe("src/components/Hero.tsx");
  });

  it("touches files that are not JSX not at all", () => {
    const source = `export const value = 1;\n`;
    expect(run(source, "src/morph/content.ts")).toBe(source);
  });

  it("still produces valid syntax after everything it adds", async () => {
    const { parse } = await import("@babel/parser");
    const out = run(`${DECLARES}
export default function Hero({ heading, items = [] }) {
  return (
    <section>
      <h1>{heading}</h1>
      {items.map((item, index) => (
        <a key={item.id} href={item.title}>{item.title}</a>
      ))}
    </section>
  );
}
`);
    expect(() =>
      parse(out, { sourceType: "module", plugins: ["jsx", "typescript"] }),
    ).not.toThrow();
  });
});

describe("giving the editor a section to find", () => {
  const ROUTE = `import CategoryShowcase from "../components/CategoryShowcase";
import Hero from "../components/Hero";
import { content, isSectionHidden } from "../morph/content";

export default function HomeRoute() {
  return (
    <main>
      {!isSectionHidden("starter-hero") && <Hero {...content("starter-hero")} />}
      {!isSectionHidden("starter-categories") && (
        <CategoryShowcase {...content("starter-categories")} />
      )}
    </main>
  );
}
`;

  const runRoute = (source = ROUTE) =>
    injectTestFiles([{ path: "src/routes/index.tsx", content: source }]);

  it("wraps each section in something the page cannot see", () => {
    const out = runRoute().files[0]!.content;
    expect(out).toContain(
      '<div data-storefront-section-id="starter-hero" style={{ display: "contents" }}>',
    );
    expect(out).toContain(
      '<div data-storefront-section-id="starter-categories" style={{ display: "contents" }}>',
    );
    expect(out.match(/<\/div>/g)).toHaveLength(2);
  });

  it("reads the slot id from where it is actually known", () => {
    // A component cannot say which section it is — the same one can be placed
    // twice — so the answer only exists where its content is handed to it.
    expect(runRoute().sections["src/routes/index.tsx"]).toEqual([
      "starter-hero",
      "starter-categories",
    ]);
  });

  it("still produces valid syntax around a guarded section", async () => {
    const { parse } = await import("@babel/parser");
    expect(() =>
      parse(runRoute().files[0]!.content, {
        sourceType: "module",
        plugins: ["jsx", "typescript"],
      }),
    ).not.toThrow();
  });

  it("says so when the spacing will differ from the build", () => {
    // `display: contents` leaves the wrapper in the tree, so a rule counting
    // children matches it instead. The symptom gives no hint of the cause.
    const warned = runRoute(
      ROUTE.replace("<main>", '<main className="space-y-8">'),
    );
    expect(warned.warnings[0]?.message).toContain("space-y");
    expect(warned.warnings[0]?.path).toBe("src/routes/index.tsx");
  });

  it("stays quiet when nothing counts children", () => {
    expect(runRoute().warnings).toEqual([]);
  });

  it("wraps nothing where no section is rendered", () => {
    const result = injectPreviewBindings([
      {
        path: "src/components/Hero.tsx",
        content: `export default function Hero() { return <h1>hi</h1>; }\n`,
      },
    ]);
    expect(result.files[0]!.content).not.toContain(
      "data-storefront-section-id",
    );
    expect(result.warnings).toEqual([]);
  });
});

describe("marking the row a reorder actually moves", () => {
  const DECLARED = `export const contentFields = {
  items: { type: "array", fields: { title: { type: "text" } } },
} as const;
`;

  it("addresses the row by a path ending at its index", () => {
    // `items.2` is the row; `items.2.title` is a value inside it. Reordering
    // moves the first and would make no sense applied to the second.
    const out = run(`${DECLARED}
export default function List({ items = [] }) {
  return <ul>{items.map((item, index) => <li key={item.id}>{item.title}</li>)}</ul>;
}
`);
    expect(out).toContain("data-storefront-field-path={`items.${index}`}");
    expect(out).toContain('data-storefront-field="items"');
  });

  it("wraps the row when the loop returns a component", () => {
    // An attribute on a component becomes a prop it is free to ignore, so it
    // would never reach the page — the same reason a section is wrapped.
    const out = run(`${DECLARED}
export default function List({ items = [] }) {
  return <ul>{items.map((item, index) => <Card key={item.id} title={item.title} />)}</ul>;
}
`);
    expect(out).toContain(
      'data-storefront-field-path={`items.${index}`} data-storefront-item-id={item?.id} data-morph-preview-row-wrapper="" style={{ display: "contents" }}>',
    );
    expect(out).toContain("<Card");
  });

  it("finds the row through a block body as well as an arrow", () => {
    const out = run(`${DECLARED}
export default function List({ items = [] }) {
  return (
    <ul>
      {items.map((item, index) => {
        const label = item.title;
        return <li key={item.id}>{label}</li>;
      })}
    </ul>
  );
}
`);
    expect(out).toContain("data-storefront-field-path={`items.${index}`}");
  });

  /**
   * This used to mark nothing, on the grounds that a loop which never named its
   * index gave the compiler no position to address a row by. It does now: `map`
   * passes the index whether the callback asked for it or not, so the compiler
   * writes the parameter in rather than leaving every row of the field
   * unreachable — which is what the author would have seen, and only once the
   * field held more than one item.
   */
  it("names the index itself when the loop did not", () => {
    const out = run(`${DECLARED}
export default function List({ items = [] }) {
  return <ul>{items.map((item) => <li key={item.id}>{item.title}</li>)}</ul>;
}
`);
    expect(out).toContain("items.map((item, __morphRow0) =>");
    expect(out).toContain(
      "data-storefront-field-path={`items.${__morphRow0}`}",
    );
  });

  it("still produces valid syntax around a wrapped component row", async () => {
    const { parse } = await import("@babel/parser");
    const out = run(`${DECLARED}
export default function List({ items = [] }) {
  return <ul>{items.map((item, i) => <Card key={item.id} title={item.title} />)}</ul>;
}
`);
    expect(() =>
      parse(out, { sourceType: "module", plugins: ["jsx", "typescript"] }),
    ).not.toThrow();
  });
});

/**
 * With nothing between two wrapped elements, one wrapper's closing tag and the
 * next one's opening tag go in at the same offset. Put in the other order, the
 * second element renders inside the first one's wrapper, and the editor credits
 * its fields to the wrong owner.
 */
/** The preview copy as it is but for the notes of where components are used. */
const withoutUseNotes = (out: string) =>
  out
    .replace(/\{?__morphUse\((?=<)/g, "")
    .replace(/, "src\/[^"]+:\d+:\d+"\)\}?/g, "")
    .replace(/\nfunction __morphUse\([\s\S]*$/, "");

describe("wrappers written back to back", () => {
  type Wrapper = { owner: string; inside: string[]; holds: string };

  /**
   * Each wrapper the output contains, the wrappers it sits inside, and the
   * source it encloses — after proving the output still compiles as TSX.
   */
  const wrappersOf = async (out: string): Promise<Wrapper[]> => {
    const { diagnostics = [] } = ts.transpileModule(out, {
      fileName: "out.tsx",
      reportDiagnostics: true,
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    });
    expect(
      diagnostics.map((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, "\n"),
      ),
    ).toEqual([]);

    const { parse } = await import("@babel/parser");
    const ast = parse(out, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
    });
    const attribute = (opening: any, name: string): string | undefined => {
      const found = opening.attributes.find(
        (a: any) => a.type === "JSXAttribute" && a.name?.name === name,
      );
      if (!found) return undefined;
      return found.value?.type === "StringLiteral" ? found.value.value : "";
    };
    const ownerOf = (opening: any): string | null => {
      const section = attribute(opening, "data-storefront-section-id");
      if (section !== undefined) return `section ${section}`;
      const field = attribute(opening, "data-storefront-field");
      if (attribute(opening, "data-morph-preview-row-wrapper") !== undefined) {
        return `row ${field}`;
      }
      if (opening.name?.name === "span" && field !== undefined) {
        return `content ${field}`;
      }
      return null;
    };
    const wrappers: Wrapper[] = [];
    const walk = (node: any, inside: string[]): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) walk(child, inside);
        return;
      }
      let within = inside;
      if (node.type === "JSXElement") {
        const owner = ownerOf(node.openingElement);
        if (owner) {
          const children = node.children.filter(
            (c: any) => c.type !== "JSXText" || c.value.trim() !== "",
          );
          wrappers.push({
            owner,
            inside,
            holds: children.map((c: any) => out.slice(c.start, c.end)).join(""),
          });
          within = [...inside, owner];
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "loc" || key.endsWith("Comments")) continue;
        walk(value, within);
      }
    };
    walk(ast.program, []);
    return wrappers;
  };

  it("closes one section before the next one opens", async () => {
    const out = withoutUseNotes(
      runWithoutHideGuard(
      `import { content } from "../morph/content";
import Promo from "../components/Promo";
export default function Page() {
  return <main><Promo {...content("promo-a")} /><Promo {...content("promo-b")} /></main>;
}
`,
      "src/routes/index.tsx",
    ));
    expect(out).toContain(
      '><div data-storefront-section-id="promo-a" style={{ display: "contents" }}><Promo {...content("promo-a")} /></div>' +
        '<div data-storefront-section-id="promo-b" style={{ display: "contents" }}><Promo {...content("promo-b")} /></div></main>',
    );
    // Siblings, each holding only its own instance.
    expect(await wrappersOf(out)).toEqual([
      {
        owner: "section promo-a",
        inside: [],
        holds: '<Promo {...content("promo-a")} />',
      },
      {
        owner: "section promo-b",
        inside: [],
        holds: '<Promo {...content("promo-b")} />',
      },
    ]);
  });

  it("closes one content wrapper before the next one opens", async () => {
    const out = withoutUseNotes(
      run(`export const contentFields = {
  heading: { type: "text" },
  tagline: { type: "text" },
} as const;
export default function Hero({ heading, tagline }) {
  return <p><ThemeLink>{heading}</ThemeLink><ThemeLink>{tagline}</ThemeLink></p>;
}
`));
    expect(out).toContain(
      '><span data-storefront-field="heading" style={{ display: "contents" }}><ThemeLink>{heading}</ThemeLink></span>' +
        '<span data-storefront-field="tagline" style={{ display: "contents" }}><ThemeLink>{tagline}</ThemeLink></span></p>',
    );
    expect(await wrappersOf(out)).toEqual([
      {
        owner: "content heading",
        inside: [],
        holds: "<ThemeLink>{heading}</ThemeLink>",
      },
      {
        owner: "content tagline",
        inside: [],
        holds: "<ThemeLink>{tagline}</ThemeLink>",
      },
    ]);
  });

  it("closes a section before the content wrapper beside it opens", async () => {
    const out = withoutUseNotes(
      runWithoutHideGuard(
      `import { content } from "../morph/content";
import Promo from "../components/Promo";
export const contentFields = { heading: { type: "text" } } as const;
export default function Page({ heading }) {
  return <main><Promo {...content("promo")} /><ThemeLink>{heading}</ThemeLink></main>;
}
`,
      "src/routes/index.tsx",
    ));
    expect(out).toContain(
      '<Promo {...content("promo")} /></div><span data-storefront-field="heading"',
    );
    expect(await wrappersOf(out)).toEqual([
      {
        owner: "section promo",
        inside: [],
        holds: '<Promo {...content("promo")} />',
      },
      {
        owner: "content heading",
        inside: [],
        holds: "<ThemeLink>{heading}</ThemeLink>",
      },
    ]);
  });

  // Rows of one loop never touch in the source — each is followed by the rest
  // of its callback — but a row can be a section too, which wraps one element
  // twice. The row wrapper is the array child carrying the key, so it is the
  // outer one, and the two close in the reverse of the order they open.
  it("nests a section inside the row wrapper around the same element", async () => {
    const out = withoutUseNotes(
      run(
      `import { content } from "../morph/content";
import Promo from "../components/Promo";
export const contentFields = {
  items: { type: "array", fields: { title: { type: "text" } } },
} as const;
export default function Page({ items = [] }) {
  return <main>{items.map((item, i) => <Promo key={item.id} {...content("promo")} />)}</main>;
}
`,
      "src/routes/index.tsx",
    ));
    expect(out).toMatch(
      /<div key=\{item\.id\}[^>]*data-morph-preview-row-wrapper="" style=\{\{ display: "contents" \}\}><div data-storefront-section-id="promo" style=\{\{ display: "contents" \}\}><Promo key=\{item\.id\} \{\.\.\.content\("promo"\)\} \/><\/div><\/div>\)/,
    );
    expect(await wrappersOf(out)).toEqual([
      {
        owner: "row items",
        inside: [],
        holds: expect.stringMatching(
          /^<div data-storefront-section-id="promo"/,
        ),
      },
      {
        owner: "section promo",
        inside: ["row items"],
        holds: '<Promo key={item.id} {...content("promo")} />',
      },
    ]);
  });
});

describe("saying which file a reorder would rewrite", () => {
  it("marks the outermost element of a file, and only that one", () => {
    const out = withoutUseNotes(
      run(`export default function Hero() {
  return (
    <section>
      <div><h1>hi</h1></div>
    </section>
  );
}
`));
    expect(out.match(/data-morph-source-file/g)).toHaveLength(1);
    expect(out).toContain(
      '<section data-morph-source-file="src/components/Hero.tsx"',
    );
  });

  it("marks each root when a file returns more than one", () => {
    const out = withoutUseNotes(
      run(`export function A() { return <p>a</p>; }
export function B() { return <p>b</p>; }
`));
    expect(out.match(/data-morph-source-file/g)).toHaveLength(2);
  });
});

describe("a component whose fields are declared in <Name>.fields.ts", () => {
  const component = `export default function Hero({ heading, items = [] }) {
  return (
    <section>
      <h1>{heading}</h1>
      <ul>
        {items.map((item, index) => (
          <li key={item.id}>{item.title}</li>
        ))}
      </ul>
    </section>
  );
}
`;
  const withSidecar = (sidecar: string) =>
    injectPreviewBindings([
      { path: "src/components/Hero.tsx", content: component },
      { path: "src/components/Hero.fields.ts", content: sidecar },
    ]).files[0]!.content;

  // Source positions differ by the declaration's lines; nothing else may.
  const withoutPositions = (source: string) =>
    source.replace(/ data-morph-loc="[^"]*"/g, "");

  it("is marked exactly as the same declaration inside the component", () => {
    expect(withoutPositions(withSidecar(DECLARES))).toBe(
      withoutPositions(run(`${DECLARES}${component}`).slice(DECLARES.length)),
    );
  });

  it("marks the fields and rows the sibling declares", () => {
    const out = withSidecar(DECLARES);
    expect(out).toContain('data-storefront-field="heading"');
    expect(out).toContain(
      "data-storefront-field-path={`items.${index}.title`}",
    );
  });

  it("is marked as a component that declares nothing while the two declarations differ", () => {
    const inline = `export const contentFields = { heading: { type: "textarea" } } as const;\n`;
    const out = injectPreviewBindings([
      { path: "src/components/Hero.tsx", content: `${inline}${component}` },
      { path: "src/components/Hero.fields.ts", content: DECLARES },
    ]).files[0]!.content;
    expect(withoutPositions(out.slice(inline.length))).toBe(
      withoutPositions(run(component)),
    );
    expect(out).not.toContain('data-storefront-field="heading"');
  });

  it("leaves the sibling file itself unannotated", () => {
    const result = injectPreviewBindings([
      { path: "src/components/Hero.tsx", content: component },
      { path: "src/components/Hero.fields.ts", content: DECLARES },
    ]);
    expect(result.files[1]!.content).toBe(DECLARES);
  });
});

/**
 * A hand-written `data-storefront-field` is a hint, never where an edit goes.
 *
 * It is kept as written. It is taken as the element's field only when the
 * element provably renders that field (or is a row of the array it names);
 * otherwise the element is refused beside it, and the author is told why.
 */
describe("a hand-written field marker", () => {
  const TWO = `export const contentFields = {
  title: { type: "text" },
  description: { type: "text" },
  items: { type: "array", fields: { label: { type: "text" } } },
} as const;
`;
  const bind = (body: string) =>
    injectPreviewBindings([
      { path: "src/components/Widget.tsx", content: `${TWO}${body}` },
    ]);
  const refusalsIn = (content: string) =>
    [...content.matchAll(/data-morph-field-refused="([a-z]+)"/g)].map(
      (match) => match[1],
    );
  const refusalWarnings = (result: ReturnType<typeof bind>) =>
    result.warnings.filter((warning) =>
      warning.message.includes("Design will not edit it"),
    );

  it("stands when the element renders the field it names", () => {
    const result = bind(`export default function Widget({ title = "T" }) {
  return <h1 data-storefront-field="title">{title}</h1>;
}`);
    expect(refusalsIn(result.files[0]!.content)).toEqual([]);
    expect(refusalWarnings(result)).toEqual([]);
  });

  it("stands on a row element naming the array it is a row of", () => {
    const result = bind(`export default function Widget({ items = [] }) {
  return <ul>{items.map((item, index) => (
    <li key={index} data-storefront-field="items"><b>{item.label}</b><i>{item.label}</i></li>
  ))}</ul>;
}`);
    expect(refusalsIn(result.files[0]!.content)).toEqual([]);
  });

  it("stands on a row field the element renders through the row", () => {
    const result = bind(`export default function Widget({ items = [] }) {
  return <ul>{items.map((item, index) => (
    <li key={index}><span data-storefront-field="label">{item.label}</span></li>
  ))}</ul>;
}`);
    expect(refusalsIn(result.files[0]!.content)).toEqual([]);
  });

  it("is refused as a conflict when the element renders another field", () => {
    const source = `export default function Widget({ title = "T", description = "D" }) {
  return <p data-storefront-field="title">{description}</p>;
}`;
    const result = bind(source);
    const out = result.files[0]!.content;

    expect(refusalsIn(out)).toEqual(["conflict"]);
    // The author's own attribute is untouched, and nothing is added beside it.
    expect(out.match(/data-storefront-field="[^"]*"/g)).toEqual([
      'data-storefront-field="title"',
    ]);
    const [warning] = refusalWarnings(result);
    expect(warning?.path).toBe("src/components/Widget.tsx");
    expect(warning?.message).toContain('data-storefront-field="title"');
    expect(warning?.message).toContain('"description"');
    expect(warning?.message).toMatch(/^Line \d+: /);
  });

  it("is refused as unproven when what the element renders cannot be traced", () => {
    const result = bind(`export default function Widget({ title = "T" }) {
  const shown = "x" + title;
  return <p data-storefront-field="title">{shown}</p>;
}`);
    expect(refusalsIn(result.files[0]!.content)).toEqual(["unproven"]);
  });

  it("is refused as unproven when the marker itself is computed", () => {
    const result =
      bind(`export default function Widget({ title = "T", name = "title" }) {
  return <p data-storefront-field={name}>{title}</p>;
}`);
    expect(refusalsIn(result.files[0]!.content)).toEqual(["unproven"]);
  });

  it("checks the markers an attribute-forwarding link carries", () => {
    const ok = injectPreviewBindings([
      {
        path: "src/components/Widget.tsx",
        content: `import ThemeLink from "../morph/link";
${TWO}export default function Widget({ items = [], title = "T", description = "D" }) {
  return <nav>
    {items.map((item, index) => (
      <ThemeLink key={index} data-storefront-field="label">{item.label}</ThemeLink>
    ))}
    <ThemeLink data-storefront-field="title">{description}</ThemeLink>
  </nav>;
}`,
      },
    ]);
    expect(refusalsIn(ok.files[0]!.content)).toEqual(["conflict"]);
  });

  it("leaves Morph's own starter sources, old and current, as they were", () => {
    // Every Starter generation that still carries hand-written markers was
    // written by Morph against its own declarations. Only one marker in all
    // of them names a field through a local the analysis cannot trace
    // (`displayImage = image ?? imageSrc`), and that one is refused.
    const refused: string[] = [];
    for (const [name, value] of Object.entries(starterV3)) {
      if (typeof value !== "string" || !value.includes("data-storefront-field"))
        continue;
      const result = injectPreviewBindings([
        { path: `src/components/${name}.tsx`, content: value },
      ]);
      for (const kind of refusalsIn(result.files[0]!.content)) {
        refused.push(`${name}: ${kind}`);
      }
    }
    for (const file of [
      ...STARTER_THEME_FILES,
      ...STARTER_THEME_CATALOG_FILES,
    ]) {
      const result = injectPreviewBindings([
        { path: file.path, content: file.content },
      ]);
      for (const kind of refusalsIn(
        result.files.find((out) => out.path === file.path)?.content ?? "",
      )) {
        refused.push(`${file.path}: ${kind}`);
      }
    }
    expect(refused).toEqual([
      "LEGACY_STARTER_THEME_IMAGE_WITH_TEXT_URL_FIELD_SOURCE: unproven",
    ]);
  });
});

describe("handing a row to the component that renders it", () => {
  const CARD = `export const contentFields = {
  title: { type: "text" },
  body: { type: "textarea" },
};
export default function Card({ title = "", body = "" }) {
  return <article><h3>{title}</h3><p>{body}</p></article>;
}
`;
  const LIST = (
    row: string,
    items = `{ type: "array", of: "./Card" }`,
  ) => `import Card from "./Card";
export const contentFields = { items: ${items} };
export default function List({ items = [] }) {
  return <ul>{items.map((item, index) => ${row})}</ul>;
}
`;
  const runBoth = (list: string, card = CARD) => {
    const out = injectPreviewBindings([
      { path: "src/components/List.tsx", content: list },
      { path: "src/components/Card.tsx", content: card },
    ]);
    return {
      list: out.files[0]!.content,
      card: out.files[1]!.content,
    };
  };
  const parses = async (source: string) => {
    const { parse } = await import("@babel/parser");
    return () =>
      parse(source, { sourceType: "module", plugins: ["jsx", "typescript"] });
  };

  it("passes the row, and which props carry which of its fields", () => {
    const { list } = runBoth(LIST(`<Card key={item.id} {...item} />`));
    expect(list).toContain(
      '<Card __morphRow={{ field: "items", path: `items.${index}`, fields: {"title":"title","body":"body"} }} key={item.id} {...item} />',
    );
  });

  it("takes the row in the component's own props, out of reach of a rest spread", () => {
    const { card } = runBoth(
      LIST(`<Card key={item.id} {...item} />`),
      CARD.replace('{ title = "", body = "" }', '{ title = "", ...rest }'),
    );
    expect(card).toContain(
      '{ title = "", __morphRow: __morphRowContext, ...rest }',
    );
  });

  it("names the row's field and path on the component's elements, its own otherwise", () => {
    const { card } = runBoth(LIST(`<Card key={item.id} {...item} />`));
    expect(card).toContain(
      '{ title = "", body = "", __morphRow: __morphRowContext }',
    );
    expect(card).toContain(
      'data-storefront-field={__morphRowContext ? (__morphRowContext.fields["title"] ?? "") : "title"}',
    );
    expect(card).toContain(
      'data-storefront-field-path={__morphRowContext?.fields["title"] && __morphRowContext.path ? `${__morphRowContext.path}.${__morphRowContext.fields["title"]}` : undefined}',
    );
    // What the component returns is the row itself.
    expect(card).toMatch(
      /<article[^>]* data-storefront-field=\{__morphRowContext\?\.field\} data-storefront-field-path=\{__morphRowContext\?\.path\}/,
    );
  });

  it("follows a field handed over under another name", () => {
    const { list } = runBoth(
      LIST(
        `<Card key={item.id} heading={item.title} />`,
        `{ type: "array", fields: { title: { type: "text" } } }`,
      ),
    );
    expect(list).toContain('fields: {"heading":"title"}');
  });

  it("proves nothing for a prop set from anything but the row", () => {
    expect(
      runBoth(LIST(`<Card key={item.id} {...item} title="fixed" />`)).list,
    ).toContain('fields: {"body":"body"}');
    expect(
      runBoth(LIST(`<Card key={item.id} title="fixed" {...item} />`)).list,
    ).toContain('fields: {"body":"body"}');
    expect(
      runBoth(LIST(`<Card key={item.id} title={item.title.trim()} />`)).list,
    ).toContain("fields: {}");
    expect(
      runBoth(LIST(`<Card key={item.id} {...item} {...other} />`)).list,
    ).toContain("fields: {}");
  });

  it("follows a named export, an arrow component and a default export by name", () => {
    const named = injectPreviewBindings([
      {
        path: "src/components/List.tsx",
        content: LIST(`<Card key={item.id} {...item} />`).replace(
          'import Card from "./Card";',
          'import { Card } from "./Card";',
        ),
      },
      {
        path: "src/components/Card.tsx",
        content: CARD.replace(
          'export default function Card({ title = "", body = "" }) {',
          'export const Card = ({ title = "", body = "" }) => {',
        ),
      },
    ]);
    expect(named.files[1]!.content).toContain("__morphRow: __morphRowContext");

    const byName = runBoth(
      LIST(`<Card key={item.id} {...item} />`),
      CARD.replace("export default function Card", "function Card") +
        "export default Card;\n",
    );
    expect(byName.card).toContain("__morphRow: __morphRowContext");
  });

  it("does not yet hand the row to props taken whole, memo() or an author's own __morphRow", () => {
    // `props` taken whole could reach the page; `memo()` hides which function
    // React calls; an author's own `__morphRow` is theirs.
    for (const card of [
      CARD.replace('{ title = "", body = "" }', "props"),
      CARD.replace(
        'export default function Card({ title = "", body = "" }) {\n  return <article><h3>{title}</h3><p>{body}</p></article>;\n}',
        'import { memo } from "react";\nexport default memo(function Card({ title = "" }) { return <h3>{title}</h3>; });',
      ),
      CARD.replace('{ title = "", body = "" }', '{ title = "", __morphRow }'),
    ]) {
      const out = runBoth(LIST(`<Card key={item.id} {...item} />`), card);
      expect(out.list).not.toContain("__morphRow=");
      expect(out.card).not.toContain("__morphRowContext");
    }
  });

  it("leaves a component no list renders as a row exactly as before", () => {
    const out = injectPreviewBindings([
      { path: "src/components/Card.tsx", content: CARD },
    ]).files[0]!.content;
    expect(out).toContain('data-storefront-field="title"');
    expect(out).not.toContain("__morphRow");
  });

  it("chooses a name the component does not already use", () => {
    const { card } = runBoth(
      LIST(`<Card key={item.id} {...item} />`),
      `const __morphRowContext = 1;\n${CARD}`,
    );
    expect(card).toContain("__morphRow: __morphRowContext0");
  });

  it("indexes a loop over a field declared by reference, as over one declared inline", () => {
    const { list } = runBoth(
      LIST(`<Card key={item.id} {...item} />`).replace(
        "(item, index) =>",
        "(item) =>",
      ),
    );
    expect(list).toContain("items.map((item, __morphRow0) =>");
    expect(list).toContain("path: `items.${__morphRow0}`");
  });

  it("still produces valid syntax on both sides", async () => {
    const { list, card } = runBoth(LIST(`<Card key={item.id} {...item} />`));
    expect(await parses(list)).not.toThrow();
    expect(await parses(card)).not.toThrow();
  });

  it("leaves nothing of it in what a build compiles", async () => {
    // A build never runs the preview's pass: it compiles the stored source,
    // with the editor's markers stripped. The row hint exists only in the
    // preview's copy.
    const { prepareSourcesForBuild } =
      await import("@/lib/storefront/source-language/tsx-source-language");
    const built = prepareSourcesForBuild([
      {
        path: "src/components/List.tsx",
        content: LIST(`<Card key={item.id} {...item} />`),
      },
      { path: "src/components/Card.tsx", content: CARD },
    ]);
    for (const file of built.files) {
      expect(file.content).not.toContain("__morphRow");
      expect(file.content).not.toContain("data-storefront-field");
    }
  });
});

describe("rows keep the empty field marker", () => {
  it("does not name or mark an unproven row field as a code default", () => {
    const ROW = `export const contentFields = {
  title: { type: "text" },
  desc: { type: "text" },
} as const;
export default function Row({ title, desc }) {
  return <><h1>{title}</h1><p>{desc}</p></>;
}`;
    const PAGE = `import Row from "../components/Row";
export const contentFields = {
  items: { type: "array", fields: { title: { type: "text" } } },
} as const;
export default function Page({ items = [] }) {
  return <ul>{items.map((item) => <Row title={item.title} />)}</ul>;
}`;
    const output = injectTestFiles([
      { path: "src/components/Row.tsx", content: ROW },
      { path: "src/routes/rows.tsx", content: PAGE },
    ]).files;
    const rowOutput = output.find((file) => file.path === "src/components/Row.tsx")!.content;
    expect(rowOutput).toContain('(__morphRowContext.fields["desc"] ?? "")');
    expect(rowOutput).toContain('bindingStates?.["desc"] ?? undefined');
    expect(rowOutput).not.toContain('"code-default"');

    const fieldExpression = rowOutput.match(
      /data-storefront-field=\{([^}]*fields\["desc"\][^}]*)\}/,
    )?.[1];
    const stateExpression = rowOutput.match(
      /data-morph-binding-state=\{([^}]*)\}/,
    )?.[1];
    expect(fieldExpression).toBeDefined();
    expect(stateExpression).toBeDefined();
    const read = (expression: string) =>
      new Function("__morphRowContext", `return (${expression});`);

    // The row context names title (proven for this row) but not desc: the
    // rendered marker is empty and the state is unset, never code-default.
    const context = { fields: { title: "title" }, bindingStates: {} };
    expect(read(fieldExpression!)(context)).toBe("");
    expect(read(stateExpression!)(context)).toBeUndefined();
  });
});

describe("code-default marking", () => {
  const route = (body: string) => `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import BasHero from "../components/BasHero";
export const Route = createFileRoute("/cd")({ component: Home });
function Home() {
  const hero = content("hero");
  ${body}
}`;
  const inject = (routeBody: string | null) =>
    injectTestFiles([
      ...(routeBody === null
        ? []
        : [{ path: "src/routes/cd.tsx", content: route(routeBody) }]),
      { path: BAS_HERO_PATH, content: BAS_HERO_SOURCE },
    ]).files;
  const componentOf = (
    files: ReadonlyArray<{ path: string; content: string }>,
  ) =>
    files.find((file) => file.path === BAS_HERO_PATH)!.content;

  it("marks a declared default the call site does not pass, and only that field", () => {
    const output = componentOf(inject('return <BasHero title={hero.title} />;'));
    expect(output).toContain('"code-default"');
    expect(output).toContain('fields["desc"] ?? "desc"');
    expect(output).not.toContain('fields["desc"] ?? "title"');
  });

  it("does not mark when another instance of the component passes the prop", () => {
    const passing = route(
      "return <BasHero title={hero.title} desc={hero.desc} />;",
    ).replace('"/cd"', '"/cd2"');
    const files = injectTestFiles([
      {
        path: "src/routes/cd.tsx",
        content: route("return <BasHero title={hero.title} />;"),
      },
      { path: "src/routes/cd2.tsx", content: passing },
      { path: BAS_HERO_PATH, content: BAS_HERO_SOURCE },
    ]).files;
    expect(componentOf(files)).not.toContain('"code-default"');
  });

  it("does not mark when the call site spreads the section", () => {
    const output = componentOf(inject("return <BasHero {...hero} />;"));
    expect(output).not.toContain('"code-default"');
  });

  it("does not mark without a section thread, and still names the field", () => {
    const output = componentOf(inject(null));
    expect(output).not.toContain('"code-default"');
    expect(output).toContain('data-storefront-field="desc"');
  });

  it("does not mark past the 512 KiB reader limit", () => {
    const oversized = BAS_HERO_SOURCE + "\n" + "//".padEnd(513 * 1024, "x");
    const files = injectTestFiles([
      { path: "src/routes/cd.tsx", content: route('return <BasHero title={hero.title} />;') },
      { path: BAS_HERO_PATH, content: oversized },
    ]);
    const output = files.files.find((file) => file.path === BAS_HERO_PATH)!.content;
    expect(output).not.toContain('"code-default"');
  });
});
