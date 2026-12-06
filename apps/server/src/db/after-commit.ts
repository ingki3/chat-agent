import type Database from "better-sqlite3";

/**
 * #287 RE3: tell of a write only once it is committed. Outside a transaction: now. Inside a caller's transaction
 * (synchronous in better-sqlite3): once it is over — and only when `committed()` still finds the write (a rolled-back
 * transaction drops the notice). A listener's failure never undoes the write.
 */
export function afterCommit(client: Database.Database, notify: () => void, committed: () => boolean): void {
  const safe = () => {
    try {
      notify();
    } catch {
      // a listener's failure never undoes the write
    }
  };
  if (!client.inTransaction) return safe();
  queueMicrotask(() => {
    let ok: boolean;
    try {
      ok = !client.inTransaction && committed();
    } catch {
      ok = false;
    }
    if (ok) safe();
  });
}
