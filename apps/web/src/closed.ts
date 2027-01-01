import { createElement, useState } from "react";
import {
  useQuery,
  useQueryClient,
  type Query,
  type QueryClient,
  type QueryFunctionContext,
  type QueryKey,
  type UseQueryOptions,
} from "@tanstack/react-query";
import { ApiError } from "./api.js";
import { listsOf } from "./chat/big-upload.js";

/** The app's own word that something is gone or not for this account — no failure, nor an answer from in front of it. */
export const isClosed = (e: unknown): boolean =>
  e instanceof ApiError &&
  ((e.status === 404 && e.code === "not_found") || (e.status === 403 && e.code === "forbidden"));

/** Read again once after a failure, as everywhere — but the app's own word is taken at once (the next may be a 502). */
export const retryUnlessClosed = (failures: number, e: Error) => failures < 1 && !isClosed(e);

/** Reads in the order they were asked for, and of each query the newest one that succeeded. */
let asked = 0;
const newest = new WeakMap<Query, number>();

/**
 * Reads what `key` holds. Closed (`isClosed`): what was read of it before is dropped, with every other read that names
 * `id` (its messages, runs, files; null: a piece read on its own) — nothing of it can show again before a read answers
 * with it. A read asked for later that already succeeded: which of the two holds now is not known — on screen it is
 * read again and that answer decides; with no screen (nothing typed to lose) it is dropped. Read: whatever of `rest`
 * (what the screen cannot do without; none: every other read goes by its own rules) has nothing to show and failed — or
 * was on its way by now and fails yet — is read once more.
 */
export async function readOpen<T>(
  qc: QueryClient,
  key: QueryKey,
  id: string | null,
  read: () => Promise<T>,
  rest: QueryKey[] = [],
): Promise<T> {
  const at = ++asked;
  const cache = qc.getQueryCache();
  const find = (queryKey = key) => cache.find({ queryKey, exact: true });
  try {
    const v = await read();
    const own = find();
    if (own) newest.set(own, Math.max(at, newest.get(own) ?? 0));
    const empty = (q: Query) => q.state.status === "error" && q.state.data === undefined;
    for (const queryKey of rest)
      if (find(queryKey)?.state.data === undefined)
        void Promise.resolve(find(queryKey)?.promise)
          .catch(() => {})
          .then(() => qc.refetchQueries({ queryKey, exact: true, type: "active", predicate: empty }));
    return v;
  } catch (e) {
    if (isClosed(e)) {
      const own = find();
      if (own?.isActive() && own.state.data !== undefined && at < (newest.get(own) ?? 0))
        void qc.invalidateQueries({ queryKey: key, exact: true });
      else {
        own?.setState({ data: undefined, dataUpdatedAt: 0, status: "error", error: e as Error });
        for (const q of cache.getAll().filter((q) => id && q !== own && q.queryKey.includes(id)))
          if (q.state.data !== undefined || q.state.fetchStatus !== "idle") cache.remove(q);
        if (id) listsOf(qc)?.drop(id);
      }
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

/**
 * A piece of a screen (a card, a list) read on its own. `error`: what stands in its place — its refusal, or its first
 * read's failure; a later failure leaves it, with `note` beside it. `at`: when the
 * data came.
 */
export function usePart<T>(
  o: Omit<UseQueryOptions<T>, "queryFn"> & { queryFn: (c: QueryFunctionContext) => Promise<T> },
) {
  const qc = useQueryClient();
  const queryFn = (c: QueryFunctionContext) => readOpen(qc, o.queryKey, null, () => o.queryFn(c));
  const q = useQuery({ retry: retryUnlessClosed, ...o, queryFn });
  const error = useClosed(q) ?? (q.data === undefined ? q.error : null);
  const note = q.isError && !error && createElement("p", NOTE, "최신 내용을 읽지 못했어요.");
  return { data: q.data, at: q.dataUpdatedAt, error, isError: !!error, note };
}
const NOTE = { className: "muted small", role: "status", "data-testid": "part-read-failed" };
