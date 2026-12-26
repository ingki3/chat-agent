import { useState } from "react";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { ApiError } from "./api.js";
import { listsOf } from "./chat/big-upload.js";

/** The app's own word that something is gone or not for this account — no failure, nor an answer from in front of it. */
export const isClosed = (e: unknown): boolean =>
  e instanceof ApiError &&
  ((e.status === 404 && e.code === "not_found") || (e.status === 403 && e.code === "forbidden"));

/** Read again once after a failure, as everywhere — but the app's own word is taken at once (the next may be a 502). */
export const retryUnlessClosed = (failures: number, e: Error) => failures < 1 && !isClosed(e);

/**
 * Reads what `key` holds. Closed (`isClosed`): what was read of it before is dropped, with every other read that names
 * `id` (its messages, runs, files) — nothing of it can show again before a read answers with it. Read: whatever of
 * those failed with nothing to show is read again too.
 */
export async function readOpen<T>(
  qc: QueryClient,
  key: QueryKey,
  id: string,
  read: () => Promise<T>,
): Promise<T> {
  const cache = qc.getQueryCache();
  const own = cache.find({ queryKey: key, exact: true });
  const others = () => cache.getAll().filter((q) => q !== own && q.queryKey.includes(id));
  try {
    const v = await read();
    for (const q of others())
      if (q.state.status === "error" && q.state.data === undefined && q.isActive())
        void qc.refetchQueries({ queryKey: q.queryKey, exact: true });
    return v;
  } catch (e) {
    if (isClosed(e)) {
      own?.setState({ data: undefined, dataUpdatedAt: 0, status: "error", error: e as Error });
      for (const q of others())
        if (q.state.data !== undefined || q.state.fetchStatus !== "idle") cache.remove(q);
      listsOf(qc)?.drop(id);
    }
    throw e;
  }
}

/** The closed answer a screen goes by: kept while it is read again and through other failures, until a read succeeds. */
export function useClosed(q: { data: unknown; error: unknown }): unknown {
  const [closed, setClosed] = useState<unknown>(null);
  const now = isClosed(q.error) ? q.error : q.data !== undefined ? null : closed;
  if (now !== closed) setClosed(now);
  return now;
}
