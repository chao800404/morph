import {
  getSetupTasks,
  getStoreSetup,
} from "@/server/store-setup/store-setup.serverFn";
import { queryOptions } from "@tanstack/react-query";

export const storeSetupQueries = {
  all: () => ["store-setup"] as const,
  current: () =>
    queryOptions({
      queryKey: [...storeSetupQueries.all(), "current"],
      queryFn: () => getStoreSetup(),
    }),
  tasks: () =>
    queryOptions({
      queryKey: [...storeSetupQueries.all(), "tasks"],
      queryFn: () => getSetupTasks(),
      // Tasks are done on other pages; coming back shows it.
      refetchOnMount: "always",
    }),
};
