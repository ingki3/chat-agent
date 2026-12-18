import type { CheckedPlace } from "@agentlee/shared";

/**
 * One place search of a run, as the server checked it (`SkillSpec.placeList`), and when it was made — or `masked`: a
 * mask sat where a coordinate was, so the answer shows the mask in the list's place (#362 C15).
 */
export type PlaceRecord = { asOf: string; places: CheckedPlace[] } | { asOf: string; masked: true };

/** Runs kept at most — the oldest goes first should a run's end never come (it always does: `release`). */
const RUNS_MAX = 1000;

/**
 * The place lists of running answers (#362; 계획 승인 세부 ②): kept in memory only while the run is open — the run
 * manager puts each one into the answer as a `table` part (and so into the stored message) the next time it brings
 * the answer's server parts up to date: at the tool's end and when the answer ends, after a stop's grace period too.
 * Each list is handed out once (`take`), so the two places never add it twice; a run's lists go when it ends
 * (`release`). A restart between a search and that moment loses the list (best effort — the answer's text stays).
 * A stopped run takes no new list: the MCP service does not record for a run whose tokens were revoked.
 */
export class PlaceLists {
  private readonly runs = new Map<string, PlaceRecord[]>();

  record(runId: string, list: PlaceRecord): void {
    let lists = this.runs.get(runId);
    if (!lists) {
      lists = [];
      this.runs.set(runId, lists);
      if (this.runs.size > RUNS_MAX) this.runs.delete(this.runs.keys().next().value!);
    }
    lists.push(list);
  }

  /** The run's lists not handed out yet, in the order they were made — each only once. */
  take(runId: string): PlaceRecord[] {
    const lists = this.runs.get(runId);
    return lists?.length ? lists.splice(0) : [];
  }

  /** The run ended: whatever it still holds goes. */
  release(runId: string): void {
    this.runs.delete(runId);
  }

  /** Runs held (tests). */
  get size(): number {
    return this.runs.size;
  }
}
