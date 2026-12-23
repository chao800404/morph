import type { NativeCompatFile } from "./native-compat-theme";

/** Router and styling syntax of ordinary Start pages, for the Live Preview and the built Worker. */
export const NATIVE_COMPAT_SYNTAX_FILES: readonly NativeCompatFile[] = [
  {
    path: "src/routes/{-$locale}/compat-hello.tsx",
    content: String.raw`import { createFileRoute, notFound } from "@tanstack/react-router";
export const Route = createFileRoute("/{-$locale}/compat-hello")({
  params: {
    parse: ({ locale }) => {
      if (locale !== undefined && locale !== "fr") throw notFound();
      return { locale };
    },
  },
  head: ({ params }) => ({ meta: [{ title: "HELLO " + (params.locale ?? "en") }] }),
  component: function Hello() {
    const { locale } = Route.useParams();
    return <p data-hello="">{locale === "fr" ? "BONJOUR" : "HELLO"}</p>;
  },
});
`,
  },
  {
    path: "src/routes/compat-shelf.tsx",
    content: String.raw`import { createFileRoute, Outlet } from "@tanstack/react-router";
export const Route = createFileRoute("/compat-shelf")({
  beforeLoad: () => ({ shelf: "SHELF-CONTEXT" }),
  component: () => <section data-shelf=""><Outlet /></section>,
});
`,
  },
  {
    path: "src/routes/compat-shelf.(sale)._framed.$item.tsx",
    content: String.raw`import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/compat-shelf/(sale)/_framed/$item")({
  validateSearch: (search: Record<string, unknown>) => ({ size: Number(search.size ?? 1) }),
  loaderDeps: ({ search }) => ({ size: search.size }),
  loader: ({ context, deps, params }) =>
    context.shelf + " " + params.item + " " + typeof deps.size + "-" + deps.size,
  headers: () => ({ "x-compat-page": "shelf" }),
  component: function Item() {
    return <p data-item="">{Route.useLoaderData()}</p>;
  },
});
`,
  },
  {
    path: "src/routes/compat-shelf.(sale)._framed.tsx",
    content: String.raw`import { createFileRoute, Outlet } from "@tanstack/react-router";
export const Route = createFileRoute("/compat-shelf/(sale)/_framed")({
  component: () => <div data-framed=""><Outlet /></div>,
});
`,
  },
  {
    path: "src/routes/compat-missing.tsx",
    content: String.raw`import { createFileRoute, notFound } from "@tanstack/react-router";
export const Route = createFileRoute("/compat-missing")({
  loader: () => {
    throw notFound();
  },
  notFoundComponent: () => <p>COMPAT-NOT-FOUND</p>,
  component: () => <p>NEVER</p>,
});
`,
  },
  {
    path: "src/routes/compat-lazy.tsx",
    content: String.raw`import { createFileRoute } from "@tanstack/react-router";
import { setResponseStatus } from "@tanstack/react-start/server";
import { createServerFn } from "@tanstack/react-start";
const teapot = createServerFn().handler(async () => {
  setResponseStatus(418);
  return "LAZY-DATA";
});
export const Route = createFileRoute("/compat-lazy")({ loader: () => teapot() });
`,
  },
  {
    path: "src/routes/compat-lazy.lazy.tsx",
    content: String.raw`import { ClientOnly, createLazyFileRoute } from "@tanstack/react-router";
import card from "../compat/card.module.css";
export const Route = createLazyFileRoute("/compat-lazy")({
  component: function Lazy() {
    return (
      <main className={card.box}>
        <p data-lazy="">{Route.useLoaderData()}</p>
        <ClientOnly fallback={<i>CLIENT-ONLY-FALLBACK</i>}><b>CLIENT-ONLY-BODY</b></ClientOnly>
      </main>
    );
  },
});
`,
  },
  {
    path: "src/compat/card.module.css",
    content: ".box { --compat-card: 1; }\n",
  },
  {
    path: "src/routes/compat-form.ts",
    content: String.raw`import { createFileRoute, redirect } from "@tanstack/react-router";
export const Route = createFileRoute("/compat-form")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const email = String((await request.formData()).get("email"));
        throw redirect({ href: "/compat-shelf/" + encodeURIComponent(email), statusCode: 303 });
      },
    },
  },
});
`,
  },
];
