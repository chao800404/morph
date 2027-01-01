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
   * Shows `value` where the page says `text`, in or nearest around the
   * selected element; null puts the page's own text back. Said in several
   * places there, it is not known which one is meant and none is changed.
   */
  show(selected: Element | null, text: string, value: string | null): void;
  /**
   * Gives an emptied element the height of a line, so it can still be seen
   * and clicked; one that says something again loses it.
   */
  hold(element: Element | null): void;
  /** Whether a mutation is only this typing. */
  owns(mutation: MutationRecord): boolean;
}>;

const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();

export function createSourceTextDraft(onShown: () => void): SourceTextDraft {
  let draft: { text: string; node: Text; own: string; shown: string } | null =
    null;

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
    show(selected, text, value) {
      const wanted = collapsed(text);
      if (!wanted) {
        draft = null;
        const empty = selected && emptyIn(selected);
        if (empty) hold(empty, value?.trim() ?? "");
        onShown();
        return;
      }
      // A render since has the last word on what the page says.
      const current =
        draft?.text === wanted &&
        draft.node.isConnected &&
        draft.node.data === draft.shown
          ? draft
          : null;
      if (value === null) {
        if (current) current.node.data = current.own;
        hold(null);
        draft = null;
        onShown();
        return;
      }
      if (!current) {
        const node = selected && wanted ? nodeSaying(selected, wanted) : null;
        draft = node && {
          text: wanted,
          node,
          own: node.data,
          shown: node.data,
        };
      }
      if (!draft) return;
      const { own, node } = draft;
      draft.shown = own.replace(own.trim(), () => value.trim());
      node.data = draft.shown;
      hold(value.trim() ? null : node.parentElement);
      onShown();
    },
    owns: (mutation) =>
      mutation.type === "characterData" &&
      mutation.target === draft?.node &&
      draft.node.data === draft.shown,
  };
}
