import { describe, expect, it } from "vitest";
import { buildThemeRouteRegistry } from "./compiler/theme-route-registry";
import {
  invalidThemeRoutesError,
  isThemeRoutesRefused,
  themeRoutesPreviewMessage,
} from "./theme-route-refusal";

const root = {
  path: "src/routes/__root.tsx",
  content:
    'import { createRootRoute } from "@tanstack/react-router";\nexport const Route = createRootRoute({});\n',
};
const half = {
  path: "src/routes/index.tsx",
  content:
    'import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/")({});\nconst',
};

describe("a Theme whose route file cannot be read", () => {
  it("is refused with the file's name beside the reason", () => {
    const error = invalidThemeRoutesError(buildThemeRouteRegistry([root, half]));
    expect(error.message).toMatch(
      /^INVALID_THEME_ROUTES: src\/routes\/index\.tsx: \S/,
    );
  });

  it("names a file once when the reason already does", () => {
    const error = invalidThemeRoutesError({
      diagnostics: [
        { level: "error", message: "src/a.tsx is wrong", sourcePath: "src/a.tsx" },
        { level: "warning", message: "only a warning", sourcePath: "src/b.tsx" },
      ],
    });
    expect(error.message).toBe("INVALID_THEME_ROUTES: src/a.tsx is wrong");
  });

  it("tells the author the reason and what starts the preview again", () => {
    expect(
      themeRoutesPreviewMessage(
        "INVALID_THEME_ROUTES: src/routes/index.tsx: Unexpected token (3:5)",
      ),
    ).toBe(
      "Live Preview cannot start: src/routes/index.tsx: Unexpected token (3:5). It starts again when you save a fix.",
    );
    expect(themeRoutesPreviewMessage("Vite exited")).toBeNull();
  });

  it("is read from a start's answer by its code", () => {
    expect(
      isThemeRoutesRefused({ success: false, error: "INVALID_THEME_ROUTES" }),
    ).toBe(true);
    expect(
      isThemeRoutesRefused({ success: false, error: "preview-server-start" }),
    ).toBe(false);
    expect(isThemeRoutesRefused({ success: true })).toBe(false);
    expect(isThemeRoutesRefused(undefined)).toBe(false);
  });
});
