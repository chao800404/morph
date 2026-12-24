export type AssetUsage = Readonly<{
  productCount: number;
  variantCount: number;
  /** A few of them, for a person to recognise. */
  productTitles: readonly string[];
  variantTitles: readonly string[];
  /** The pages, templates and collection entries whose draft uses one. */
  drafts: readonly string[];
}>;

const DRAFTS_NAMED = 5;

const counted = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

/** What deleting assets in use does, or null when nothing uses them. */
export function describeAssetUsage(usage: AssetUsage): string | null {
  const sentences: string[] = [];
  if (usage.productCount > 0 || usage.variantCount > 0) {
    const examples = [...usage.productTitles, ...usage.variantTitles]
      .slice(0, 5)
      .join(", ");
    sentences.push(
      `Deleting this selection will remove its media from ${counted(usage.productCount, "product")} and ${counted(usage.variantCount, "variant")}.`,
      ...(examples ? [`Affected records include: ${examples}.`] : []),
      "The products and variants themselves will not be deleted.",
    );
  }
  if (usage.drafts.length > 0) {
    const more = usage.drafts.length - DRAFTS_NAMED;
    const named =
      more > 0
        ? [...usage.drafts.slice(0, DRAFTS_NAMED), `${more} more`]
        : [...usage.drafts];
    const last = named.pop()!;
    sentences.push(
      `The storefront content of ${named.length > 0 ? `${named.join(", ")} and ${last}` : last} uses it, and would show a missing file until you choose another.`,
    );
  }
  return sentences.length > 0 ? sentences.join(" ") : null;
}
