import {
  isEmptyTextElement,
  PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE,
} from "./preview-empty-text-layout";

/**
 * Shows a text on the page while it is typed in the Content panel.
 *
 * Only the characters of the text node the page already has are changed, so
 * the framework that rendered it still owns it and draws over it once the
 * source is written. Nothing is rendered or saved for it.
 */
export type SourceTextDraft = Readonly<{
  /**
   * Shows `value` where the page says `text`; null puts the page's own text
   * back. `places` are the elements that show this very text of the source,
   * all of them changed. Without them it is looked for in or nearest around
   * the selected element, and none is changed where it stands several times.
   */
  show(
    selected: Element | null,
    text: string,
    value: string | null,
    places?: readonly Element[],
  ): void;
  /**
   * Gives an emptied element the height of a line, so it can still be seen
   * and clicked; one that says something again loses it.
   */
  hold(element: Element | null): void;
  /** Whether a mutation is only this typing. */
  owns(mutation: MutationRecord): boolean;
}>;

/**
 * An emptied text keeps the height of its line. Chinese, Japanese and Korean
 * are often drawn by another font, with a taller one: a space of theirs,
 * which is not seen, is drawn by it as well.
 */
const lineOf = (text: string): string =>
  /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(text) ? "\u3000" : "";

const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();

export function createSourceTextDraft(
  onShown: () => void,
  /** Told of each text changed, and what it said before this change. */
  onTyped: (node: Text, before: string) => void = () => {},
): SourceTextDraft {
  type Shown = { node: Text; own: string; shown: string };
  let draft: { text: string; nodes: readonly Shown[] } | null = null;
  /** Typed before the last one, and perhaps not written yet. */
  const earlier = new Map<string, readonly Shown[]>();
  /** A render since has the last word on what the page says. */
  const standing = (nodes: readonly Shown[] = []) =>
    nodes.filter(({ node, shown }) => node.isConnected && node.data === shown);
  const putBack = (nodes: readonly Shown[]) => {
    for (const { node, own, shown } of nodes) {
      node.data = own;
      onTyped(node, shown);
    }
  };

  /** The one piece of each place's own text that says it. */
  const nodesAt = (places: readonly Element[], text: string): Text[] =>
    places.flatMap((place) => {
      const found = Array.from(place.childNodes)
        .filter((node) => node.nodeType === 3)
        .map((node) => node as unknown as Text)
        .filter((node) => collapsed(node.data) === text);
      return found.length === 1 ? found : [];
    });

  const nodeSaying = (selected: Element, text: string): Text | null => {
    for (
      let scope: Element | null = selected;
      scope;
      scope = scope.parentElement
    ) {
      const found: Text[] = [];
      const walker = scope.ownerDocument.createTreeWalker(scope, 4);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        if (collapsed(node.data) === text) found.push(node);
      }
      if (found.length > 0) return found.length === 1 ? found[0]! : null;
    }
    return null;
  };

  // The line is a pseudo-element's: the page's own nodes stay as rendered,
  // and the attribute's value is what is typed into an empty element.
  const holding = new Set<Element>();
  const hold = (element: Element | null, typed = "") => {
    if (element) holding.add(element);
    for (const held of holding) {
      if (!held.isConnected) holding.delete(held);
      else if (held.childElementCount > 0 || held.textContent?.trim()) {
        held.removeAttribute(PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE);
        holding.delete(held);
      } else if (
        held === element ||
        !held.hasAttribute(PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE)
      ) {
        held.setAttribute(PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE, typed);
      }
    }
  };
  /** The one empty text the selection is or has in it. */
  const emptyIn = (selected: Element): Element | null => {
    const found = [selected, ...selected.querySelectorAll("*")].filter(
      isEmptyTextElement,
    );
    return found.length === 1 ? found[0]! : null;
  };

  return {
    hold,
    show(selected, text, value, places = []) {
      const wanted = collapsed(text);
      if (draft && draft.text !== wanted) {
        if (value === null && earlier.has(wanted)) {
          // Refused, while another one is being typed.
          putBack(standing(earlier.get(wanted)));
          earlier.delete(wanted);
          hold(null);
          onShown();
          return;
        }
        earlier.set(draft.text, draft.nodes);
      }
      if (!wanted) {
        draft = null;
        const known = places.filter(isEmptyTextElement);
        const empty = selected && emptyIn(selected);
        for (const one of known.length > 0 ? known : empty ? [empty] : []) {
          hold(one, value?.trim() ?? "");
        }
        onShown();
        return;
      }
      const current = standing(
        draft?.text === wanted ? draft.nodes : earlier.get(wanted),
      );
      earlier.delete(wanted);
      if (value === null) {
        putBack(current);
        hold(null);
        draft = null;
        onShown();
        return;
      }
      let nodes = current;
      if (nodes.length === 0) {
        let found = nodesAt(places, wanted);
        if (found.length === 0) {
          const node = selected && nodeSaying(selected, wanted);
          found = node ? [node] : [];
        }
        nodes = found.map((node) => ({ node, own: node.data, shown: node.data }));
      }
      draft = nodes.length > 0 ? { text: wanted, nodes } : null;
      if (!draft) return;
      for (const entry of nodes) {
        const { own, node } = entry;
        entry.shown = own.replace(own.trim(), () => value.trim());
        const before = node.data;
        node.data = entry.shown;
        onTyped(node, before);
        hold(value.trim() ? null : node.parentElement, lineOf(own));
      }
      onShown();
    },
    owns: (mutation) =>
      mutation.type === "characterData" &&
      Boolean(
        draft?.nodes.some(
          ({ node, shown }) =>
            mutation.target === node && node.data === shown,
        ),
      ),
  };
}
