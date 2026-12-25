import type { FastifyInstance } from "fastify";
import type { Db } from "../../src/db/client.js";

/** The writes at a run's end (#280): the answer's parts, its status, the last two events, a source note, the run's row. */
export type EndWrite = "parts" | "status" | "error" | "done" | "note" | "run";

/**
 * Refuses writes the way a full disk or a locked database does, only while no run of the app is still answering (the
 * end of a run, and whatever judges it later). `left` says how many of each are still refused. `how`: SQLite undoes the
 * statement only (`abort`) or the whole transaction (`rollback`, as a full disk may).
 */
export function refuseEnd(app: FastifyInstance, db: Db, how: "abort" | "rollback" = "abort") {
  const live = (app.runs as unknown as { live: Map<string, { settled: boolean }> }).live;
  const left = new Map<EndWrite, number>();
  const refused: EndWrite[] = [];
  db.$client.function("refuse_end", { deterministic: false }, (k: unknown) => {
    const n = left.get(k as EndWrite) ?? 0;
    if (!n || [...live.values()].some((l) => !l.settled)) return 0;
    left.set(k as EndWrite, n - 1);
    refused.push(k as EndWrite);
    return 1;
  });
  const event = (type: string) => `json_extract(new.data, '$.type') = '${type}'`;
  const on: Record<EndWrite, [string, string]> = {
    parts: ["update of parts on messages", "1"],
    status: ["update of status on messages", "new.status not in ('pending', 'streaming')"],
    error: ["insert on run_events", event("error")],
    done: ["insert on run_events", event("done")],
    note: [
      "insert on run_events",
      `${event("part_update")} and json_extract(new.data, '$.part.type') = 'finance_note'`,
    ],
    run: ["update of status on runs", "new.status not in ('queued', 'running')"],
  };
  for (const [k, [what, when]] of Object.entries(on))
    db.$client.exec(
      `create temp trigger refuse_${k} before ${what} when ${when}
       begin select case when refuse_end('${k}') then raise(${how}, 'refused') end; end`,
    );
  return { left, refused };
}
