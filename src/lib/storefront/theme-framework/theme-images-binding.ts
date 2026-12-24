/**
 * Cloudflare's Images binding in a Theme Worker.
 *
 * Astro's Cloudflare adapter adds one by default and resizes the pictures of
 * pages rendered on demand through it (`<Image>`, `getImage()`). It names no
 * resource: a Worker that has it can resize bytes it already holds, and reach
 * nothing else. So it is deployed as the build named it, with no declaration
 * and nothing for Morph to create or keep.
 */

const BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Why a binding's name cannot be used, or null. */
export function imagesBindingNameProblem(name: string): string | null {
  if (!BINDING_NAME.test(name)) return "is not a binding name";
  if (/^MORPH_/i.test(name))
    return "starts with MORPH_, which is reserved for what Morph puts in the Theme Worker's env";
  return null;
}

/**
 * The name in a Wrangler config's `images`, null when it declares none.
 * Throws for anything else in it: a setting not known here is refused rather
 * than dropped.
 */
export function wranglerImagesBinding(
  config: Readonly<Record<string, unknown>>,
  file: string,
): string | null {
  const { images } = config;
  if (images === undefined || images === null) return null;
  const { binding, remote, ...rest } =
    typeof images === "object" ? (images as Record<string, unknown>) : {};
  const unknown = Object.keys(rest)[0];
  const problem =
    typeof binding !== "string"
      ? 'has no "binding" naming it'
      : remote !== undefined && remote !== false
        ? "is remote; Morph connects a Theme Worker to Cloudflare Images itself"
        : unknown !== undefined
          ? `sets ${unknown}, which Morph has not checked`
          : imagesBindingNameProblem(binding);
  if (problem)
    throw new Error(
      `NATIVE_BINDINGS_UNMAPPED: ${file} declares an Images binding that ${problem}.`,
    );
  return binding as string;
}
