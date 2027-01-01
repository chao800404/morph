import { useEffect, useRef, useState } from "react";

const KEY = "morph:editor-select-mode";

/**
 * Whether clicking the canvas selects. Off when the editor is first opened,
 * and as the author left it when this tab loads the editor again.
 */
export function useSelectionMode() {
  const state = useState(false);
  const [isOn, setIsOn] = state;
  const isRead = useRef(false);
  useEffect(() => {
    try {
      if (isRead.current) {
        window.sessionStorage.setItem(KEY, isOn ? "1" : "0");
      } else {
        isRead.current = true;
        if (window.sessionStorage.getItem(KEY) === "1") setIsOn(true);
      }
    } catch {
      // Without the tab's storage it is off, as at first.
    }
  }, [isOn, setIsOn]);
  return state;
}
