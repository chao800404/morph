import {
  ALargeSmall,
  AppWindow,
  Bold,
  Calendar,
  ChevronsUpDown,
  CircleDot,
  ClipboardList,
  Code2,
  Component,
  GalleryVertical,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  ImageIcon,
  Italic,
  Link,
  List,
  ListCollapse,
  ListOrdered,
  type LucideIcon,
  MapPin,
  Menu,
  Minus,
  Music,
  PanelBottom,
  PanelLeft,
  PanelTop,
  Pilcrow,
  RectangleHorizontal,
  Repeat,
  Rows3,
  Shapes,
  Square,
  SquareCheck,
  SquareMousePointer,
  Table2,
  Tag,
  TextCursorInput,
  TextQuote,
  ToggleLeft,
  Type,
  Upload,
  Video,
} from "lucide-react";

import type { PreviewEditableNode } from "@/lib/storefront/editor/preview-protocol";

type EditableNodeIcon = Readonly<{
  component: LucideIcon;
  name: string;
}>;
type Icons = Readonly<Record<string, EditableNodeIcon | undefined>>;

const icon = (component: LucideIcon, name: string): EditableNodeIcon => ({
  component,
  name,
});

const BOX = icon(Square, "box");
const TEXT = icon(Type, "text");
const IMAGE = icon(ImageIcon, "image");
const TABLE = icon(Table2, "table");
const SELECT = icon(ChevronsUpDown, "select");
const EMBED = icon(AppWindow, "embed");

/**
 * By tag, as other editors' trees do: what is special has an icon of its own,
 * and everything that only holds other things is a plain box.
 */
const TAG_ICONS: Icons = {
  header: icon(PanelTop, "header"),
  footer: icon(PanelBottom, "footer"),
  nav: icon(Menu, "navigation"),
  h1: icon(Heading1, "h1"),
  h2: icon(Heading2, "h2"),
  h3: icon(Heading3, "h3"),
  h4: icon(Heading4, "h4"),
  h5: icon(Heading5, "h5"),
  h6: icon(Heading6, "h6"),
  p: icon(Pilcrow, "paragraph"),
  strong: icon(Bold, "bold"),
  b: icon(Bold, "bold"),
  em: icon(Italic, "italic"),
  i: icon(Italic, "italic"),
  small: icon(ALargeSmall, "small"),
  time: icon(Calendar, "time"),
  ul: icon(List, "list"),
  ol: icon(ListOrdered, "ordered-list"),
  li: icon(RectangleHorizontal, "list-item"),
  details: icon(ListCollapse, "details"),
  summary: icon(ListCollapse, "details"),
  tr: icon(Rows3, "table-row"),
};

/** What an element is by its role or the author's mark, whatever its tag. */
const KIND_ICONS: Icons = {
  heading: TEXT,
  paragraph: TEXT,
  text: TEXT,
  "rich-text": TEXT,
  label: icon(Tag, "label"),
  blockquote: icon(TextQuote, "blockquote"),
  code: icon(Code2, "code"),
  link: icon(Link, "link"),
  button: icon(SquareMousePointer, "button"),
  navigation: icon(Menu, "navigation"),
  image: IMAGE,
  picture: IMAGE,
  canvas: IMAGE,
  icon: icon(Shapes, "vector"),
  svg: icon(Shapes, "vector"),
  video: icon(Video, "video"),
  audio: icon(Music, "audio"),
  map: icon(MapPin, "map"),
  iframe: EMBED,
  embed: EMBED,
  form: icon(ClipboardList, "form"),
  fieldset: icon(ClipboardList, "form"),
  input: icon(TextCursorInput, "input"),
  textarea: icon(TextCursorInput, "input"),
  select: SELECT,
  option: SELECT,
  checkbox: icon(SquareCheck, "checkbox"),
  radio: icon(CircleDot, "radio"),
  switch: icon(ToggleLeft, "switch"),
  "file-input": icon(Upload, "file-input"),
  list: icon(List, "list"),
  "list-item": icon(RectangleHorizontal, "list-item"),
  table: TABLE,
  "table-section": TABLE,
  "table-row": icon(Rows3, "table-row"),
  "table-cell": TABLE,
  divider: icon(Minus, "divider"),
  spacer: icon(Minus, "spacer"),
  repeater: icon(Repeat, "repeater"),
};

/** The boxes a page is divided into; a component drawn as one is a component. */
const BOX_ICONS: Icons = {
  section: icon(GalleryVertical, "section"),
  aside: icon(PanelLeft, "aside"),
};

/** Whether the row is named after a component's file, not after its tag. */
function isNamedAfterComponent(label: string, tagName: string): boolean {
  return label.toLowerCase().split(/[#\s]/, 1)[0] !== tagName;
}

/** The icon of an element in the Sections tree, and wherever it is named. */
export function editableNodeIcon(
  node: Pick<PreviewEditableNode, "kind" | "tagName"> &
    Partial<Pick<PreviewEditableNode, "label">>,
  /** Whether it holds other elements; a `span` is then a box, not a text. */
  hasChildren = true,
): EditableNodeIcon {
  const tag = node.tagName ?? "";
  const known = TAG_ICONS[tag] ?? KIND_ICONS[node.kind];
  if (known) return known;
  if (node.label && tag && isNamedAfterComponent(node.label, tag)) {
    return icon(Component, "component");
  }
  if (tag === "span" && !hasChildren) return TEXT;
  return BOX_ICONS[tag] ?? BOX;
}
