import {
  getGoogleStreams,
  getGoogleTag,
  getKeyEvents,
} from "@/server/settings/google-tag.serverFn";
import { queryOptions } from "@tanstack/react-query";

export const googleTagQueries = {
  all: () => ["google-tag"] as const,
  current: () =>
    queryOptions({
      queryKey: [...googleTagQueries.all(), "current"],
      queryFn: () => getGoogleTag(),
    }),
  // Only a change made at Google makes these differ.
  streams: () =>
    queryOptions({
      queryKey: ["google-streams"],
      queryFn: () => getGoogleStreams(),
      staleTime: 60_000,
    }),
  keyEvents: (id: string) =>
    queryOptions({
      queryKey: ["google-key-events", id],
      queryFn: () => getKeyEvents({ data: { id } }),
      staleTime: 60_000,
    }),
};
