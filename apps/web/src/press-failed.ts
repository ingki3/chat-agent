import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { isClosed, readOpen } from "./closed.js";

/** A press refused without the card, or its answer lost: read again. Refused as closed: closed at once, as by a read. */
export async function pressFailed(qc: QueryClient, queryKey: QueryKey, e: unknown): Promise<void> {
  if (!isClosed(e)) return qc.invalidateQueries({ queryKey, exact: true });
  await qc.cancelQueries({ queryKey, exact: true });
  await readOpen(qc, queryKey, null, () => Promise.reject(e as Error)).catch(() => {});
}
