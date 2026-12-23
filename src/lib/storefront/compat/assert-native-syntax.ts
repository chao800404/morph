import { expect } from "vitest";

export async function assertNativeSyntax(
  request: (path: string, init?: RequestInit) => Promise<Response>,
) {
  const page = async (path: string) => {
    const response = await request(path);
    // The Live Preview names each element's source in its attributes.
    const html = (await response.text()).replace(
      / data-morph-[a-z-]+="[^"]*"/g,
      "",
    );
    return { response, html };
  };

  // An optional path parameter, as Start's i18n guide writes a locale.
  const plain = await page("/compat-hello");
  expect(plain.response.status).toBe(200);
  expect(plain.html).toContain('<p data-hello="">HELLO</p>');
  expect(plain.html).toContain("<title>HELLO en</title>");
  const french = await page("/fr/compat-hello");
  expect(french.response.status).toBe(200);
  expect(french.html).toContain('<p data-hello="">BONJOUR</p>');
  expect(french.html).toContain("<title>HELLO fr</title>");

  // Nested layout, route group and pathless layout; beforeLoad context,
  // validated search and loaderDeps; the route's own response header.
  const item = await page("/compat-shelf/lamp?size=3");
  expect(item.response.status).toBe(200);
  expect(item.response.headers.get("x-compat-page")).toBe("shelf");
  expect(item.html).toMatch(
    /data-shelf="">.*data-framed="">.*data-item="">SHELF-CONTEXT lamp number-3</s,
  );

  const missing = await page("/compat-missing");
  expect(missing.response.status).toBe(404);
  expect(missing.html).toContain("COMPAT-NOT-FOUND");

  // A lazy route component with a CSS module, and a server function's status.
  const lazy = await page("/compat-lazy");
  expect(lazy.response.status).toBe(418);
  expect(lazy.html).toContain('<p data-lazy="">LAZY-DATA</p>');
  expect(lazy.html).toMatch(/<main class="[^"]*box[^"]*"/);
  expect(lazy.html).toContain("CLIENT-ONLY-FALLBACK");
  expect(lazy.html).not.toContain("CLIENT-ONLY-BODY");

  // A form a browser posts without JavaScript.
  const posted = await request("/compat-form", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "email=a%40b.co",
  });
  expect(posted.status).toBe(303);
  expect(posted.headers.get("location")).toContain("/compat-shelf/a%40b.co");
}
