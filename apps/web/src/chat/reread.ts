import type { QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * Reads a query again with a request sent from now on (#103). `invalidateQueries` alone joins a first read still on
 * its way (TanStack only cancels an in-flight refetch when the query already has data): opened just before a run
 * ended, the chat screen took that read — sent while the reply was still streaming — as the one after the end, let
 * the live reply go and showed "streaming" for good. Whatever is in flight is cancelled first, so the answer
 * describes the server as it is after this call. `exact`: that query alone, not those whose key goes on from it (#570).
 * True when the list of this very key was read by then (#645). A read that failed, was cut off by another one or waits
 * offline is not: TanStack may settle it like a success, with the old data.
 */
export async function rereadQuery(qc: QueryClient, queryKey: QueryKey, exact = false): Promise<boolean> {
  await qc.cancelQueries({ queryKey, exact });
  const count = () => qc.getQueryState(queryKey)?.dataUpdateCount ?? 0;
  const before = count();
  await qc.invalidateQueries({ queryKey, exact });
  return count() > before;
}
