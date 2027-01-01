import { Button } from "@/components/ui/button";
import {
  fieldControlVariants,
  focusWithinRing,
} from "@/components/ui/field-control";
import { Input } from "@/components/ui/input";
import {
  isInlineRichTextValue,
  isRichTextValue,
} from "@/lib/storefront/theme-content-values";
import { sanitizeThemeLinkHref } from "@/lib/storefront/theme-link";
import { cn } from "@/lib/utils";
import { EditorContent, Node, useEditor, useEditorState } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import {
  Bold,
  Heading2,
  Heading3,
  Italic,
  Link,
  List,
  ListOrdered,
  Quote,
  Strikethrough,
  Underline,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

const OneLine = Node.create({
  name: "doc",
  topNode: true,
  content: "paragraph",
});

/** What the editor holds as the value a field may have. */
const valueOf = (html: string, inline: boolean): string => {
  const plain = html.replace(/<ol [^>]*>/g, "<ol>");
  if (plain === "<p></p>") return "";
  return inline ? plain.replace(/^<p>|<\/p>$/g, "") : plain;
};

/**
 * The formatted text editor (Tiptap), loaded when a field needs it. It offers
 * only what `isRichTextValue` accepts, and never reports anything else.
 */
export default function RichTextEditor({
  name,
  label,
  value,
  disabled,
  inline = false,
  commitOnLeave = false,
  onChange,
}: {
  name: string;
  label: string;
  value: string;
  disabled?: boolean;
  /** Words and links alone, inside a heading or a paragraph of the page. */
  inline?: boolean;
  /** Report once, when the field is left, rather than as it is typed. */
  commitOnLeave?: boolean;
  onChange: (next: string) => void;
}) {
  const report = useRef({ onChange, value });
  report.current = { onChange, value };
  // Reading a text writes it in the editor's own way; that is no edit.
  const edited = useRef(false);
  const [refused, setRefused] = useState(false);
  const [address, setAddress] = useState<string | null>(null);
  const send = (html: string) => {
    const next = valueOf(html, inline);
    const ok = inline ? isInlineRichTextValue(next) : isRichTextValue(next);
    setRefused(!ok);
    if (ok && next !== report.current.value) report.current.onChange(next);
  };
  const sendRef = useRef(send);
  sendRef.current = send;
  // Set once: the editor keeps the options it was made with.
  const [extensions] = useState(() => [
    StarterKit.configure({
      code: false,
      codeBlock: false,
      horizontalRule: false,
      trailingNode: false,
      heading: inline ? false : { levels: [2, 3, 4] },
      ...(inline
        ? {
            document: false,
            blockquote: false,
            bulletList: false,
            orderedList: false,
            listItem: false,
            listKeymap: false,
          }
        : {}),
      link: {
        openOnClick: false,
        autolink: false,
        HTMLAttributes: { target: null, rel: null, class: null },
        isAllowedUri: (url) => sanitizeThemeLinkHref(url) !== undefined,
      },
    }),
    ...(inline ? [OneLine] : []),
  ]);
  const editor = useEditor({
    extensions,
    content: value,
    editable: !disabled,
    immediatelyRender: false,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": label,
        "data-content-field": name,
        class:
          "min-h-16 max-h-72 overflow-y-auto px-2 py-1.5 text-xs leading-relaxed outline-none [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:pl-2 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-semibold [&_h4]:font-semibold [&_ol]:list-decimal [&_ol]:pl-4 [&_ul]:list-disc [&_ul]:pl-4 [&_p+p]:mt-1.5",
      },
    },
    onUpdate: ({ editor: now }) => {
      edited.current = true;
      if (!commitOnLeave) sendRef.current(now.getHTML());
    },
  });
  useEffect(() => {
    if (!editor || editor.isFocused) return;
    // Undo, or an edit made elsewhere: the stored text is what is shown.
    if (valueOf(editor.getHTML(), inline) !== value) {
      editor.commands.setContent(value, { emitUpdate: false });
      edited.current = false;
      setRefused(false);
    }
  }, [editor, inline, value]);
  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [disabled, editor]);
  const active = useEditorState({
    editor,
    selector: ({ editor: now }) =>
      now
        ? {
            bold: now.isActive("bold"),
            italic: now.isActive("italic"),
            underline: now.isActive("underline"),
            strike: now.isActive("strike"),
            link: now.isActive("link"),
            h2: now.isActive("heading", { level: 2 }),
            h3: now.isActive("heading", { level: 3 }),
            bullet: now.isActive("bulletList"),
            ordered: now.isActive("orderedList"),
            quote: now.isActive("blockquote"),
          }
        : null,
  });
  if (!editor) return <div className="min-h-16" />;
  const tool = (
    title: string,
    icon: React.ReactNode,
    on: boolean | undefined,
    run: () => void,
  ) => (
    <Button
      type="button"
      variant={on ? "toolbarActive" : "ghost"}
      size="icon"
      className="size-6 [&_svg]:size-3.5"
      aria-label={title}
      aria-pressed={on ?? false}
      title={title}
      disabled={disabled}
      // The text keeps its selection.
      onMouseDown={(event) => event.preventDefault()}
      onClick={run}
    >
      {icon}
    </Button>
  );
  const chain = () => editor.chain().focus();
  const applyLink = () => {
    const href = (address ?? "").trim();
    setAddress(null);
    const selected = chain().extendMarkRange("link");
    if (!href) selected.unsetLink().run();
    else selected.setLink({ href }).run();
  };
  return (
    <div
      className={cn(
        fieldControlVariants(),
        focusWithinRing,
        "focus-within:border-ring",
      )}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (!commitOnLeave || !edited.current) return;
        edited.current = false;
        send(editor.getHTML());
      }}
    >
      <div
        role="toolbar"
        aria-label={`${label} formatting`}
        className="flex flex-wrap items-center gap-0.5 border-b p-0.5"
      >
        {tool("Bold", <Bold />, active?.bold, () => chain().toggleBold().run())}
        {tool("Italic", <Italic />, active?.italic, () =>
          chain().toggleItalic().run(),
        )}
        {tool("Underline", <Underline />, active?.underline, () =>
          chain().toggleUnderline().run(),
        )}
        {tool("Strikethrough", <Strikethrough />, active?.strike, () =>
          chain().toggleStrike().run(),
        )}
        {tool("Link", <Link />, active?.link, () =>
          setAddress(
            address === null
              ? ((editor.getAttributes("link").href as string) ?? "")
              : null,
          ),
        )}
        {inline ? null : (
          <>
            {tool("Heading", <Heading2 />, active?.h2, () =>
              chain().toggleHeading({ level: 2 }).run(),
            )}
            {tool("Small heading", <Heading3 />, active?.h3, () =>
              chain().toggleHeading({ level: 3 }).run(),
            )}
            {tool("Bulleted list", <List />, active?.bullet, () =>
              chain().toggleBulletList().run(),
            )}
            {tool("Numbered list", <ListOrdered />, active?.ordered, () =>
              chain().toggleOrderedList().run(),
            )}
            {tool("Quote", <Quote />, active?.quote, () =>
              chain().toggleBlockquote().run(),
            )}
          </>
        )}
      </div>
      {address === null ? null : (
        <div className="flex items-center gap-1 border-b p-1">
          <Input
            autoFocus
            value={address}
            onChange={(event) => setAddress(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") {
                event.preventDefault();
                applyLink();
              }
              if (event.key === "Escape") setAddress(null);
            }}
            placeholder="/about or https://example.com"
            aria-label={`${label} link address`}
            className="h-7 font-mono text-xs"
          />
          <Button type="button" size="xs" onClick={applyLink}>
            Apply
          </Button>
        </div>
      )}
      <EditorContent editor={editor} />
      {refused ? (
        <p role="alert" className="px-2 pb-1.5 text-xs text-destructive">
          This text has formatting that cannot be saved.
        </p>
      ) : null}
    </div>
  );
}
