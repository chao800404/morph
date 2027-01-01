import { createContext, useCallback, useRef } from "react";

import type { IconChoice } from "@/lib/storefront/editor/page-icons";

export type IconQuestion = Readonly<{
  /** The file that has an icon of the package. */
  file: string;
  module: string;
  /** The icon that is there now. */
  name: string;
  query: string;
}>;

/** Null when the canvas cannot say which icons there are. */
export type AskIconChoices = (
  question: IconQuestion,
) => Promise<readonly IconChoice[] | null>;

export const noIconChoices: AskIconChoices = async () => null;

export const IconChoicesContext = createContext(noIconChoices);

export const ICON_CHOICES_WAIT_MS = 15_000;

/** Asks the canvas, which has the site's own packages, for their icons. */
export function useIconChoices(
  post: (question: IconQuestion & { requestId: number }) => void,
) {
  const postRef = useRef(post);
  postRef.current = post;
  const nextRef = useRef(0);
  const waitingRef = useRef(
    new Map<number, (choices: readonly IconChoice[] | null) => void>(),
  );
  const answered = useCallback(
    (requestId: number, choices: readonly IconChoice[] | null) => {
      waitingRef.current.get(requestId)?.(choices);
      waitingRef.current.delete(requestId);
    },
    [],
  );
  const ask = useCallback<AskIconChoices>(
    (question) =>
      new Promise((resolve) => {
        nextRef.current += 1;
        const requestId = nextRef.current;
        postRef.current({ ...question, requestId });
        const timer = setTimeout(
          () => answered(requestId, null),
          ICON_CHOICES_WAIT_MS,
        );
        waitingRef.current.set(requestId, (choices) => {
          clearTimeout(timer);
          resolve(choices);
        });
      }),
    [answered],
  );
  return { ask, answered };
}
