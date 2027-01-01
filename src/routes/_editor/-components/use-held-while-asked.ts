import { useEffect, useRef, useState } from "react";

/** A canvas that does not answer does not keep the panel any longer. */
export const MAX_WAIT_MS = 1_000;

/**
 * What the panel shows of the selection. One made in the tree is known before
 * the canvas says what it holds: until then the panel stays as it was, and
 * does not show an element without its texts first.
 */
export function useHeldWhileAsked<T>(
  value: T | null,
  selection: Readonly<{ isAsked?: true }> | null | undefined,
): T | null {
  const lastRef = useRef(value);
  const [given, setGiven] = useState<unknown>(null);
  const isAsked = selection?.isAsked === true;
  useEffect(() => {
    if (!isAsked) return;
    const timer = setTimeout(() => setGiven(selection), MAX_WAIT_MS);
    return () => clearTimeout(timer);
  }, [isAsked, selection]);
  const shown =
    isAsked && given !== selection && value !== null && lastRef.current !== null
      ? lastRef.current
      : value;
  useEffect(() => {
    lastRef.current = shown;
  });
  return shown;
}
