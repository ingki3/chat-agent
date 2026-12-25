import crypto from "node:crypto";
import { PLACE_LIMITS, type CheckedPlace } from "@agentlee/shared";

/** A place list for the answer: its places as the server checked them, and when they were found. */
export type PlaceRecord = { asOf: string; places: CheckedPlace[] };

/** A candidate as the model gets it: its id (never a number of the list) and its place. */
export type FoundPlace = { id: string; place: CheckedPlace };

/** What a run chose first (#429): each place's number in the answer's list, and the id it was chosen by. */
export type ChosenPlace = { n: number; id: string };

type RunPlaces = {
  /** The tags of this run's searches so far (the part of an id before `-`). */
  tags: Set<string>;
  /** Every place its searches found, by id. */
  found: Map<string, { asOf: string; place: CheckedPlace }>;
  /** Its first choice, kept until the run ends: `take` empties `lists`, a later call is still answered with it. */
  chosen?: readonly ChosenPlace[];
  /** The lists not handed to the answer yet. */
  lists: PlaceRecord[];
};

/**
 * Runs kept at most. A run kept is never dropped before its end (`release`): its first choice would be forgotten and
 * the answer could get a second list. With all of them held, a new run's places are not kept — its answer has no list.
 */
export const RUNS_MAX = 1000;

/**
 * The places of running answers (#362, #429): kept in memory only while the run is open. A search's places are
 * candidates (`found`), shown nowhere. The model chooses among them once (`choose`), and what it chose is the answer's
 * one list (`record`): the run manager puts it into the answer as a `table` part (and so into the stored message) the
 * next time it brings the answer's server parts up to date — at the tool's end and when the answer ends, after a
 * stop's grace period too. A list is handed out once (`take`), so the two places never add it twice; all of a run's
 * places go when it ends (`release`). A restart before that moment loses the list (best effort — the answer's text
 * stays). A stopped run takes nothing new: the MCP service calls neither for a run whose tokens were revoked.
 */
export class PlaceLists {
  private readonly runs = new Map<string, RunPlaces>();

  /** `newTag`: the random part of a search's ids (tests give their own). */
  constructor(private readonly newTag: () => string = () => crypto.randomBytes(3).toString("hex")) {}

  /** The run's record, made when it has none — undefined when it has none and there is no room (`RUNS_MAX`). */
  private of(runId: string): RunPlaces | undefined {
    let run = this.runs.get(runId);
    if (!run && this.runs.size < RUNS_MAX) {
      run = { tags: new Set(), found: new Map(), lists: [] };
      this.runs.set(runId, run);
    }
    return run;
  }

  /**
   * A search's places, kept as candidates: each with an id good in this run only — `<six random characters>-<1…5>`, the
   * random part new for every search, so an id of an earlier answer does not name another place here. Undefined: no room
   * for a new run, nothing kept.
   */
  found(runId: string, asOf: string, places: readonly CheckedPlace[]): FoundPlace[] | undefined {
    const run = this.of(runId);
    if (!run) return undefined;
    let tag = this.newTag();
    while (run.tags.has(tag)) tag = this.newTag();
    run.tags.add(tag);
    return places.map((place, i) => {
      const id = `${tag}-${i + 1}`;
      run.found.set(id, { asOf, place });
      return { id, place };
    });
  }

  /**
   * The model's choice (#429): the ids of the places to show, in order. In this order: (1) one to five ids, each exactly
   * a candidate's of this run — else undefined, nothing changed; (2) a run that chose before keeps its first choice
   * (`again`); (3) else these places are the answer's list, a place chosen twice (the same name and the same address
   * as shown) once, its time the earliest of the searches of every id given.
   */
  choose(
    runId: string,
    ids: readonly string[],
  ): { again: boolean; places: readonly ChosenPlace[] } | undefined {
    const run = this.runs.get(runId);
    if (!run || ids.length < 1 || ids.length > PLACE_LIMITS.perList) return undefined;
    const picked: { id: string; place: CheckedPlace }[] = [];
    const times: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const f = run.found.get(id);
      if (!f) return undefined;
      times.push(f.asOf);
      const same = JSON.stringify([f.place.name, f.place.roadAddress || f.place.address]);
      if (seen.has(same)) continue;
      seen.add(same);
      picked.push({ id, place: f.place });
    }
    if (run.chosen) return { again: true, places: run.chosen };
    run.chosen = picked.map((p, i) => ({ n: i + 1, id: p.id }));
    // `placeAsOf`'s form, one time zone: the earliest is the first in text order.
    const asOf = times.sort()[0]!;
    this.record(runId, { asOf, places: picked.map((p) => p.place) });
    return { again: false, places: run.chosen };
  }

  /** What the run chose, if it did. */
  chosen(runId: string): readonly ChosenPlace[] | undefined {
    return this.runs.get(runId)?.chosen;
  }

  /** A list for the answer (none when there is no room for a new run). */
  record(runId: string, list: PlaceRecord): void {
    this.of(runId)?.lists.push(list);
  }

  /** The run's lists not handed out yet, in the order they were made — each only once. */
  take(runId: string): PlaceRecord[] {
    return this.runs.get(runId)?.lists.splice(0) ?? [];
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
