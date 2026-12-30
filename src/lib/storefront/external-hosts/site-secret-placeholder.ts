/**
 * What stands for a secret where the site's code runs outside its published
 * Worker. Naming it gives nothing away: only Morph, on the way to a host the
 * secret was attached to, puts the value in its place
 * (docs/approved-external-hosts.md).
 */
const PLACEHOLDER = /morph-secret-([A-Z_][A-Z0-9_]*)-end/g;

export const siteSecretPlaceholder = (name: string) =>
  `morph-secret-${name}-end`;

type Values = (
  names: readonly string[],
) => Promise<ReadonlyMap<string, string>>;

const namesIn = (text: string) =>
  [...text.matchAll(PLACEHOLDER)].map((match) => match[1]!);
const filled = (text: string, values: ReadonlyMap<string, string>) =>
  text.replace(PLACEHOLDER, (whole, name: string) => values.get(name) ?? whole);

/** `Basic` credentials carry a placeholder encoded. */
function basicCredentials(value: string): string | null {
  const encoded = /^basic\s+([a-z0-9+/=]+)$/i.exec(value)?.[1];
  if (!encoded) return null;
  try {
    return atob(encoded);
  } catch {
    return null;
  }
}

/**
 * Puts values in place of placeholders, in these headers. A name `values`
 * does not answer keeps its placeholder, which is worth nothing.
 */
export async function fillSecretPlaceholders(
  headers: Headers,
  values: Values,
): Promise<void> {
  const found: { name: string; text: string; basic: boolean }[] = [];
  for (const [name, value] of headers) {
    const basic = basicCredentials(value);
    if (basic !== null && namesIn(basic).length > 0)
      found.push({ name, text: basic, basic: true });
    else if (namesIn(value).length > 0)
      found.push({ name, text: value, basic: false });
  }
  if (found.length === 0) return;
  const known = await values([
    ...new Set(found.flatMap((one) => namesIn(one.text))),
  ]);
  for (const { name, text, basic } of found) {
    const value = filled(text, known);
    headers.set(name, basic ? `Basic ${toBase64(value)}` : value);
  }
}

const toBase64 = (text: string) =>
  btoa(
    Array.from(new TextEncoder().encode(text), (byte) =>
      String.fromCharCode(byte),
    ).join(""),
  );
