import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import type { EditorElementFieldsValue } from "./editor-astro-element-fields";

/** An Astro file is read by the server, after the selection arrives. */
const SOURCE_WAIT_MS = 3_000;

/** Shown over the canvas, where it must not take the next press. */
const refusal = (message: string) =>
  toast.info(message, {
    id: "inline-text-refused",
    className: "pointer-events-none!",
  });

type Post = (message: {
  type:
    | "morph:storefront-preview-begin-source-text"
    | "morph:storefront-preview-restore-source-text";
  requestId: number;
}) => void;

type Target = Readonly<{ path: string; write: (value: string) => void }>;

const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Where the selected element's whole text is written: its own literal, or the
 * one place code takes it from. Null while unknown or when there is none.
 */
export function canvasTextTarget(
  fields: EditorElementFieldsValue | null,
  text: string,
): Target | null {
  const holder = fields?.contents?.find(({ selected }) => selected) ?? fields;
  if (!holder?.element) return null;
  const shown = collapsed(text);
  const index = holder.element.texts.findIndex(
    ({ value }) => collapsed(value) === shown,
  );
  if (index >= 0) {
    return {
      path: holder.filePath,
      write: (value) =>
        holder.onEdit({ type: "text", index, value: collapsed(value) }),
    };
  }
  const sources = holder.computed.filter(
    ({ origin }) => origin && collapsed(origin.value) === shown,
  );
  const [computed] = sources;
  // Said by several places, it is not known which one the page shows.
  if (!computed?.origin || sources.length > 1) return null;
  const { origin } = computed;
  return {
    path: origin.path,
    write: (value) =>
      holder.onEditComputed(
        computed,
        origin.value.includes("\n") ? value : collapsed(value),
      ),
  };
}

/**
 * Typing over text on the canvas that the Theme's source holds. The preview
 * asks; the fields the Content panel offers for the same selection say where
 * it is written, and what was typed goes through them.
 */
export function useCanvasTextEditing(input: {
  fields: EditorElementFieldsValue | null;
  /** Whether the server is still reading the selection's file. */
  waits: boolean;
  readSource: (path: string) => string | undefined;
  post: Post;
}) {
  const inputRef = useRef(input);
  inputRef.current = input;
  // State, so it is looked up in the render the selection before it is in.
  const [asked, setAsked] = useState<Readonly<{
    requestId: number;
    text: string;
  }> | null>(null);
  const openRef = useRef<Readonly<{
    requestId: number;
    target: Target;
  }> | null>(null);

  const { fields, waits } = input;
  useEffect(() => {
    if (!asked) return;
    const target = canvasTextTarget(fields, asked.text);
    if (target) {
      openRef.current = { requestId: asked.requestId, target };
      inputRef.current.post({
        type: "morph:storefront-preview-begin-source-text",
        requestId: asked.requestId,
      });
      setAsked(null);
      return;
    }
    const refuse = () => {
      setAsked(null);
      refusal(
        "This text comes from code. Edit it in the Content panel or in Code.",
      );
    };
    if (!waits) {
      refuse();
      return;
    }
    const timer = setTimeout(refuse, SOURCE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [asked, fields, waits]);

  const request = useCallback((requestId: number, text: string | null) => {
    openRef.current = null;
    if (text === null) {
      setAsked(null);
      refusal("This text is in several parts. Edit it in the Content panel.");
      return;
    }
    setAsked({ requestId, text });
  }, []);

  const commit = useCallback((requestId: number, value: string) => {
    const open = openRef.current;
    if (open?.requestId !== requestId) return;
    openRef.current = null;
    const { path, write } = open.target;
    const before = inputRef.current.readSource(path);
    write(value);
    // The field says why it was not written; the page follows the source.
    if (inputRef.current.readSource(path) === before) {
      inputRef.current.post({
        type: "morph:storefront-preview-restore-source-text",
        requestId,
      });
    }
  }, []);

  return { request, commit };
}
