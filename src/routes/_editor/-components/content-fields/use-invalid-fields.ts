import { useCallback, useState } from "react";

/**
 * The fields of a form whose typed text is no value at all, as their
 * controls report it (`ContentFieldControl`'s `onValidityChange`). A form
 * does not save while there is one: the control reported such a field as
 * cleared, and saving would store that.
 */
export function useInvalidFields(): {
  any: boolean;
  report: (key: string, valid: boolean) => void;
} {
  const [invalid, setInvalid] = useState<ReadonlySet<string>>(new Set());
  const report = useCallback((key: string, valid: boolean) => {
    setInvalid((current) => {
      if (current.has(key) !== valid) return current;
      const next = new Set(current);
      if (valid) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  return { any: invalid.size > 0, report };
}
