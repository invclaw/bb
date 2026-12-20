import type { QueryClient } from "@tanstack/react-query";
import {
  SIDEBAR_NAVIGATION_QUERY_KEY,
  THREADS_QUERY_KEY,
} from "../queries/query-keys";

export const SESSION_IMPORT_QUERY_KEY = "sessionImport";

export async function invalidateSessionImportCaches(
  queryClient: QueryClient,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: [SESSION_IMPORT_QUERY_KEY],
    }),
    queryClient.invalidateQueries({
      queryKey: [SIDEBAR_NAVIGATION_QUERY_KEY],
    }),
    queryClient.invalidateQueries({
      queryKey: [THREADS_QUERY_KEY],
    }),
    queryClient.invalidateQueries({
      queryKey: ["projects"],
    }),
    queryClient.invalidateQueries({
      queryKey: ["hostDiscoveredRepos"],
    }),
  ]);
}
