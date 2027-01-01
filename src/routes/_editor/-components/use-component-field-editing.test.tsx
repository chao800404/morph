import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import type { ComponentField } from "@/lib/storefront/ast/component-fields";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";

const toast = vi.hoisted(() => ({ info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const { useComponentElementEditing } =
  await import("./use-component-element-editing");

const PAGE = "src/routes/index.tsx";
const HERO = "src/components/hero.tsx";
const PAGE_SOURCE = `import { Hero } from "../components/hero";
import photo from "../images/one.png";

export function Home() {
  return (
    <Hero
      title="Welcome"
      ctaHref="/shop"
      rating={4}
      startDate="2027-01-31"
      image={photo}
      cards={[
        { title: "First" },
        { title: "Second" },
      ]}
    />
  );
}
`;
const HERO_SOURCE = `export function Hero({ title, ctaHref, image, cards }) {
  return (
    <section>
      <h1>{title}</h1>
      <a href={ctaHref}><img src={image} /></a>
      {cards.map((card) => <p key={card.title}>{card.title}</p>)}
    </section>
  );
}
`;

function setup() {
  let files = [
    { path: PAGE, content: PAGE_SOURCE },
    { path: HERO, content: HERO_SOURCE },
  ];
  const readSource = (path: string) =>
    files.find((file) => file.path === path)?.content;
  const commit = vi.fn((edit: { path: string; after: string }) => {
    files = files.map((file) =>
      file.path === edit.path ? { ...file, content: edit.after } : file,
    );
  });
  const selection = {
    sectionId: "/",
    isSection: false,
    fieldKey: null,
    fieldPath: null,
    sourceLocation: `${HERO}:4:7`,
    ownText: "Welcome",
    renderPath: [`${HERO}:4:7@0`, `${PAGE}:6:5@0`],
  } as unknown as EditorSelectionDescriptor;
  const pictures = ["src/images/one.png", "src/images/two.png"];
  const view = renderHook(() =>
    useComponentElementEditing({
      files,
      selection,
      readSource,
      commit,
      pictures,
      onOpenInCode: vi.fn(),
      onDeselected: vi.fn(),
    }),
  );
  const components = () => view.result.current!.components!;
  return {
    view,
    commit,
    components,
    page: () => readSource(PAGE)!,
    replace: (from: string, to: string) => {
      files = files.map((file) =>
        file.path === PAGE
          ? { ...file, content: file.content.replace(from, to) }
          : file,
      );
    },
    edit: async (
      ...edits: Parameters<ReturnType<typeof components>["onEdit"]>[]
    ) => {
      await act(async () => {
        for (const edit of edits) components().onEdit(...edit);
        await new Promise((done) => setTimeout(done, 0));
      });
      view.rerender();
    },
  };
}

beforeEach(() => vi.clearAllMocks());

const field = (fields: readonly ComponentField[], id: string) =>
  fields.find((entry) => entry.id === id);

it("offers what the component around the element is given", () => {
  const { components } = setup();
  const [hero] = components().levels;
  expect(hero!.name).toBe("Hero");
  expect(hero!.fields.map(({ id, kind }) => [id, kind])).toEqual([
    ["title", "text"],
    ["ctaHref", "link"],
    ["rating", "number"],
    ["startDate", "date"],
    ["image", "picture"],
    ["cards", "list"],
  ]);
  const image = field(hero!.fields, "image");
  expect(
    image?.kind === "picture" && components().pictureOf(image.picture),
  ).toEqual({ path: "src/images/one.png", shared: false });
});

it("writes each change where the value stands", async () => {
  const { edit, page } = setup();
  await edit([0, "title", { type: "value", value: "Hello there" }]);
  await edit([0, "ctaHref", { type: "value", value: "/sale" }]);
  await edit([0, "image", { type: "picture", path: "src/images/two.png" }]);
  await edit([0, "cards.1.title", { type: "value", value: "Last" }]);
  await edit([0, "cards", { type: "move", index: 1, to: 0 }]);
  expect(page()).toBe(
    PAGE_SOURCE.replace("Welcome", "Hello there")
      .replace("/shop", "/sale")
      .replace("one.png", "two.png")
      .replace('"First"', '"Moved"')
      .replace('"Second"', '"First"')
      .replace('"Moved"', '"Last"'),
  );
});

it("makes two changes in a row, though the first moves the second", async () => {
  const { edit, page } = setup();
  await edit(
    [0, "title", { type: "value", value: "A much longer welcome" }],
    [0, "ctaHref", { type: "value", value: "/sale" }],
  );
  expect(page()).toContain('title="A much longer welcome"');
  expect(page()).toContain('ctaHref="/sale"');
  expect(toast.warning).not.toHaveBeenCalled();
});

it("writes nothing when the value is another one by now", async () => {
  const { edit, commit, replace } = setup();
  replace("/shop", "/changed");
  await edit([0, "ctaHref", { type: "value", value: "/sale" }]);
  expect(commit).not.toHaveBeenCalled();
  expect(toast.warning).toHaveBeenCalledWith(
    "This value has changed. Select it again.",
  );
});

it("refuses an address a link must not have", async () => {
  const { edit, commit } = setup();
  await edit([0, "ctaHref", { type: "value", value: "javascript:alert(1)" }]);
  expect(commit).not.toHaveBeenCalled();
  await waitFor(() => expect(toast.warning).toHaveBeenCalledOnce());
});

it("refuses a script address in a text, which may be shown as a link", async () => {
  const { edit, commit } = setup();
  await edit([0, "title", { type: "value", value: "javascript:alert(1)" }]);
  expect(commit).not.toHaveBeenCalled();
});

it("does not remove a row by a place it no longer has", async () => {
  const { edit, page } = setup();
  await edit(
    [0, "cards", { type: "move", index: 0, to: 1 }],
    [0, "cards", { type: "remove", index: 1 }],
  );
  expect(page()).toContain('"First"');
  expect(page()).toContain('"Second"');
  expect(toast.warning).toHaveBeenCalledOnce();
});

it("does not follow the prop to another constant of the same value", async () => {
  const { edit, commit, replace } = setup();
  replace('title="Welcome"', "title={other}");
  replace("export function", 'const other = "Welcome";\nexport function');
  await edit([0, "title", { type: "value", value: "Hello" }]);
  expect(commit).not.toHaveBeenCalled();
});

it("writes a number as a number, and refuses a day there is not", async () => {
  const run = setup();
  await run.edit([0, "rating", { type: "literal", value: 5 }]);
  expect(run.page()).toBe(PAGE_SOURCE.replace("{4}", "{5}"));
  await run.edit([0, "startDate", { type: "value", value: "2027-02-30" }]);
  expect(toast.warning).toHaveBeenCalledWith("This value cannot be used here.");
  await run.edit([0, "startDate", { type: "value", value: "2027-02-28" }]);
  expect(run.page()).toContain('startDate="2027-02-28"');
});
