/**
 * Keeps React working on a page the browser translated.
 *
 * Google Translate and its like replace a text node with an element holding
 * the translation. React still holds the text node, and the next change beside
 * it throws "The node before which the new node is to be inserted is not a
 * child of this node", which takes the whole page down (facebook/react#11538).
 *
 * Only a text node that has left its parent is forgiven: React never moves one
 * itself, so any other misplaced node is a real fault and still throws.
 */
export function guardTranslatedPage(prototype: Node = Node.prototype): void {
  const { insertBefore, removeChild } = prototype;

  prototype.insertBefore = function <T extends Node>(
    this: Node,
    node: T,
    before: Node | null,
  ): T {
    const left = before instanceof Text && before.parentNode !== this;
    // Where it stood is not known any more; the end keeps the node on the page.
    return insertBefore.call(this, node, left ? null : before) as T;
  };

  prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
    if (child instanceof Text && child.parentNode !== this) return child;
    return removeChild.call(this, child) as T;
  };
}
