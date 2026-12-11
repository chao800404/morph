import {
  sameSectionPresentationToken,
  type PreviewServedContent,
  type SectionPresentationToken,
} from "./preview-protocol";
import {
  acceptAstroBasisAck,
  type AstroContentBasis,
} from "./astro-basis-presentation";
import type { ConfirmedAstroDesignSelection } from "./astro-design-focus";

/**
 * The editor's half of an Astro Inspector write (M2 PR 3).
 *
 * An Astro page is server-rendered, so an input never shows as an overlay:
 * the presentation proof of the #399 gate (`commitSectionPending`) is the
 * section's acknowledged **basis** token (option B), and the write carries
 * the instance identity and component digest Core confirmed for it.
 *
 * Narrowing only. Nothing here grants a write: Core verifies the identity,
 * the component digest, the source-generation CAS and the draft-generation
 * CAS on every write again, and never reads the frame's stamp.
 */

/**
 * Whether an acknowledged basis token is still a write proof:
 *
 * - it is a basis token (an overlay token, every Start token, never is);
 * - the frame's stamp and Core's record still name its snapshot, instance
 *   and draft generation (`acceptAstroBasisAck`, the rule its `applied` was
 *   taken by): once Core wrote a newer snapshot for this editor, the page on
 *   screen is not the one an input would be made on;
 * - the editor holds no newer copy of the document than the page shows. Its
 *   own write, answered before the page reloads onto it, makes the token
 *   stale: the next input waits for the reloaded page's new ack.
 *
 * - it is still the section's latest token, and the frame's `applied` taken
 *   for the section is this very token (Codex review P1): a click again
 *   issues a newer token and drops the section's acknowledgement, and an
 *   input staged with the older one is then proven by nothing.
 *
 * `acceptedDraftGeneration` is the editor's accepted copy of the token's
 * document; undefined when it holds none. `latest` and `acknowledged` are
 * the section's latest token and the token its `applied` was taken for.
 */
export function astroBasisProofCurrent(args: {
  token: SectionPresentationToken;
  servedContent: PreviewServedContent | null;
  basis: AstroContentBasis | null;
  acceptedDraftGeneration: number | undefined;
  latest: SectionPresentationToken | undefined;
  acknowledged: SectionPresentationToken | undefined;
  /**
   * For a route placeholder's token: the route's document is known to exist
   * and was not created by this editor's own ensure.
   */
  routeDocumentCreatedElsewhere?: boolean;
}): boolean {
  if (!args.token.basis) return false;
  if (
    !args.latest ||
    !args.acknowledged ||
    !sameSectionPresentationToken(args.latest, args.token) ||
    !sameSectionPresentationToken(args.acknowledged, args.token)
  ) {
    return false;
  }
  const ack = acceptAstroBasisAck({
    token: args.token,
    servedContent: args.servedContent,
    basis: args.basis,
  });
  if (!ack.accept) return false;
  if (args.token.documentBasis.kind === "new-document") {
    // A static route with no Document of its own yet (Codex review P2):
    // proven only while the editor holds no copy of the route's document
    // and no other editor created it (`routeDocumentCreatedElsewhere`); the
    // write path then creates it through the route ensure and sends onto it
    // only as this editor created it.
    return (
      args.acceptedDraftGeneration === undefined &&
      args.routeDocumentCreatedElsewhere !== true
    );
  }
  return (
    args.acceptedDraftGeneration === undefined ||
    args.acceptedDraftGeneration <= args.token.documentBasis.draftGeneration
  );
}

/**
 * The identity fields an Astro write sends: the v2 id the proof's token
 * named and Core's component digest, exactly as Core confirmed them for the
 * selection the token was issued for (`issued`). Null, and nothing is sent,
 * when the token is not a basis token, no confirmed selection was recorded
 * for it, or the token, the selection and the write name different sections
 * or identities. Never read from the frame alone.
 */
export function astroWriteIdentityForProof(args: {
  token: SectionPresentationToken;
  /**
   * What the token was issued for: a confirmed selection, or (D3 Hide) a
   * stored section's visibility basis named from Core's instance. Only its
   * section, identity and Core's digest are read.
   */
  issued:
    | Pick<
        ConfirmedAstroDesignSelection,
        "sectionId" | "identity" | "componentDigest"
      >
    | undefined;
  sectionId: string;
}): Readonly<{ identity: string; componentDigest: string }> | null {
  const basis = args.token.basis;
  const issued = args.issued;
  if (!basis || basis.kind !== "astro-boundary" || !issued) return null;
  if (
    issued.sectionId !== args.sectionId ||
    args.token.sectionId !== args.sectionId ||
    issued.identity !== basis.identity
  ) {
    return null;
  }
  return { identity: issued.identity, componentDigest: issued.componentDigest };
}

/** One content field the Astro Inspector lists for a confirmed section. */
export type AstroInspectorField = Readonly<{
  key: string;
  label: string;
  /**
   * The control it gets; null when `codeOnly` says why there is none. `text`
   * and `textarea` are the labelled inputs of M2 PR 3. `array` and `image`
   * (D2, rows 25 to 27) are drawn by Start's own Inspector controls
   * (`EditorStyleInspector`), fed this field's Start definition.
   */
  input: "text" | "textarea" | "array" | "image" | "code-default" | null;
  /**
   * With `code-default` (D2 row 31): the component's own string literal
   * default this call site shows, and its range in the component file. An
   * edit rewrites that literal in the source (Start's `code-default` save),
   * never the Document.
   */
  sourceDefault?: Readonly<{
    componentPath: string;
    value: string;
    start: number;
    end: number;
  }>;
  /**
   * Why the field has no input:
   *
   * - `controlled-by-code`: Core proves no CMS write for this call site;
   * - `deferred-type`: a number, boolean or select (owner decision Q4): its
   *   value reaches the component through page code Design does not edit
   *   yet, so it is shown as controlled by code and never written;
   * - `unsupported-type`: Design does not edit this type on Astro (a link,
   *   rich text, a list whose rows hold such a field);
   * - `unstored-list`: a proven list the Document holds no rows for. Its
   *   rows on the page are the component's own defaults, which the editor
   *   cannot read from an `.astro` file, and a first write would replace
   *   them with one row.
   *
   * Null with an input.
   */
  codeOnly:
    | "controlled-by-code"
    | "deferred-type"
    | "unsupported-type"
    | "unstored-list"
    | null;
}>;

type FieldDeclaration = Readonly<
  Record<
    string,
    Readonly<{
      type: string;
      label?: string;
      fields?: Readonly<Record<string, Readonly<{ type: string }>>> | null;
    }>
  >
>;

/**
 * Q4: shown as controlled by code on Astro, never an input, never a write.
 * Core refuses a write or reset of these types on an Astro section too
 * (`updateSectionProps`), so the Inspector is not the only guard.
 */
export const ASTRO_DEFERRED_TYPES: ReadonlySet<string> = new Set([
  "number",
  "boolean",
  "select",
]);
/**
 * The row field types an Astro list may hold and still be edited here. A
 * row `select` (`items[].imagePosition`) is design §1.1's nested select:
 * Start's row control edits it, and Q4's deferral stays on top-level
 * fields only (Core refuses those in `updateSectionProps`), so a declared
 * row select no longer takes the whole list away (Codex D2 diff review).
 */
const ASTRO_ROW_TYPES: ReadonlySet<string> = new Set([
  "text",
  "textarea",
  "image",
  "select",
]);

/**
 * The fields the Inspector lists for a confirmed Astro selection, in the
 * `.fields.ts` declaration's order. A field gets an input only when it is
 * declared there **and** proven by Core for this call site
 * (`selection.fields`, the declared fields the B1 claims pass from the
 * section), and, for a claim that holds only while the stored section has
 * the key (`selection.ownKeyFields`, a literal before the spread), only when
 * `storedProps` (the section's accepted props) has its own defined value:
 * Core refuses the write otherwise (`source-key-absent`).
 *
 * A declared field without that proof (a literal, a literal after the
 * spread, a value through author code, a value the page passes itself) is
 * listed as controlled by code, with no input: rule 02 section 5.3.1 asks
 * the Inspector to say so rather than hide it. A proven field the
 * declaration does not name gets nothing.
 *
 * By type (D2): text and textarea get an input; an image, and a list whose
 * rows are text, textarea, image and select only and that the Document stores, get
 * Start's control; number, boolean and select stay deferred (Q4); anything
 * else is listed for Code mode.
 */
export function astroInspectorFields(
  selection: ConfirmedAstroDesignSelection,
  declaration: FieldDeclaration | null | undefined,
  storedProps?: Readonly<Record<string, unknown>> | null,
): AstroInspectorField[] {
  if (!declaration) return [];
  const proven = new Set(selection.fields);
  const ownKey = new Set(selection.ownKeyFields);
  const fields: AstroInspectorField[] = [];
  for (const [key, definition] of Object.entries(declaration)) {
    const label = definition.label ?? key;
    const stored =
      !!storedProps &&
      Object.prototype.hasOwnProperty.call(storedProps, key) &&
      storedProps[key] !== undefined;
    if (ASTRO_DEFERRED_TYPES.has(definition.type)) {
      fields.push({ key, label, input: null, codeOnly: "deferred-type" });
      continue;
    }
    if (!proven.has(key) || (ownKey.has(key) && !stored)) {
      const sourceDefault = proven.has(key)
        ? undefined
        : selection.sourceDefaults?.fields[key];
      if (
        sourceDefault &&
        (definition.type === "text" || definition.type === "textarea")
      ) {
        fields.push({
          key,
          label,
          input: "code-default",
          codeOnly: null,
          sourceDefault: {
            componentPath: selection.sourceDefaults!.componentPath,
            ...sourceDefault,
          },
        });
        continue;
      }
      fields.push({ key, label, input: null, codeOnly: "controlled-by-code" });
      continue;
    }
    if (definition.type === "text" || definition.type === "textarea") {
      fields.push({ key, label, input: definition.type, codeOnly: null });
      continue;
    }
    if (definition.type === "image") {
      fields.push({ key, label, input: "image", codeOnly: null });
      continue;
    }
    if (definition.type === "array") {
      const rowTypes = definition.fields
        ? Object.values(definition.fields).map((row) => row.type)
        : null;
      if (!rowTypes || !rowTypes.every((type) => ASTRO_ROW_TYPES.has(type))) {
        fields.push({ key, label, input: null, codeOnly: "unsupported-type" });
        continue;
      }
      if (!Array.isArray(storedProps?.[key])) {
        fields.push({ key, label, input: null, codeOnly: "unstored-list" });
        continue;
      }
      fields.push({ key, label, input: "array", codeOnly: null });
      continue;
    }
    fields.push({ key, label, input: null, codeOnly: "unsupported-type" });
  }
  return fields;
}

/**
 * The keys of `fields` Start's shared Inspector controls draw for an Astro
 * section: its proven lists and images. Empty when there is none, and the
 * shared Inspector is then not mounted for the section at all.
 */
export function astroSharedInspectorFieldKeys(
  fields: readonly AstroInspectorField[],
): ReadonlySet<string> {
  return new Set(
    fields
      .filter((field) => field.input === "array" || field.input === "image")
      .map((field) => field.key),
  );
}

/**
 * D2 row 26: the list a saved write changed as one structural action, if
 * that is all it was: the path its Undo and Redo are staged on.
 *
 * A reorder keeps the list's length. Replayed with no named path, the
 * history run would be staged leaf by leaf (every field of both moved
 * rows, each recording the row now at its index) and refused as made on
 * rows that moved (Mac run d2a-list-2245ede: "Could not undo"). Named, it
 * is one change to the list, as Start's canvas reorder replays its own
 * (`inputFieldPath: listPath`). For Add and Remove the length differs and
 * the staging is this one either way.
 *
 * Only a write whose one staged field is a top-level list a list action
 * named, and which wrote nothing else: anything more is replayed as before.
 */
export function structuralListReplayPath(entry: {
  props: Readonly<Record<string, unknown>>;
  fields?: Readonly<Record<string, unknown>>;
  listActionPaths?: readonly string[];
}): string | undefined {
  const staged = entry.fields ? Object.keys(entry.fields) : [];
  if (staged.length !== 1) return undefined;
  const path = staged[0]!;
  if (path.includes(".")) return undefined;
  if (!entry.listActionPaths?.includes(path)) return undefined;
  const written = Object.keys(entry.props);
  if (written.length !== 1 || written[0] !== path) return undefined;
  return Array.isArray(entry.props[path]) ? path : undefined;
}
