/**
 * When someone talking has stopped (#655), told from nothing but how loud the microphone is, in the page alone. Nothing
 * ends before a sound was heard. It may be wrong to both sides, as measured on made-up sounds (docs/ops.md §59.1): over a
 * loud air conditioner (8–12 dB under the voice), or for words far softer than those before (24 dB), some pauses are taken
 * for the end; beside a television or breathing close by it ends late or never — 다 말했어요 ends it then.
 */
export const QUIET = {
  /** Looked at this often (ms): every count below is of these looks. */
  everyMs: 100,
  /** Loud: this far (dB) over the quietest of the last 8 s — never under -60 dB, a microphone that gives pure silence. */
  overDb: 8,
  floorLooks: 80,
  /** The first looks are let go: a microphone may begin with nothing at all, and the room would be loud over that. */
  skipLooks: 3,
  leastDb: -60,
  /** Shorter than this is a click, not a sound. */
  soundLooks: 2,
  /** That much quiet after a sound ends it; what is left is told once a second of it has passed. */
  endLooks: 30,
  tellLooks: 10,
  /** Nothing heard so long after the recording began: told. */
  unheardLooks: 100,
  /** The level not known for so long: told. */
  blindLooks: 10,
} as const;

/** What to show: nothing, the seconds left (0: over), no sound heard so far, or that it cannot be told here. */
export type Hush = number | "unheard" | "blind" | null;

export class Quiet {
  /** The last 8 s, look by look; Infinity: not known, or let go. */
  readonly #levels: number[] = [];
  #looks = 0;
  #loud = 0;
  #quiet = 0;
  #blind = 0;
  #heard = false;
  #skip: number = QUIET.skipLooks;

  /**
   * The level now (dB), from the recording's start on; null: not known. Every look is 0.1 s gone by, known or not: the
   * 10 s and the 8 s go on over what is not known. Only it is neither a sound nor quiet: that is counted afresh after it.
   */
  look(db: number | null): Hush {
    this.#looks++;
    const known = db !== null && Number.isFinite(db);
    this.#blind = known ? 0 : this.#blind + 1;
    this.#quiet = known ? this.#quiet + 1 : 0;
    const judged = known && this.#skip === 0;
    if (known && !judged) this.#skip--;
    this.#levels.push(judged ? Math.max(db, QUIET.leastDb) : Infinity);
    if (this.#levels.length > QUIET.floorLooks) this.#levels.shift();
    this.#loud = judged && db > Math.min(...this.#levels) + QUIET.overDb ? this.#loud + 1 : 0;
    if (this.#loud >= QUIET.soundLooks) {
      this.#heard = true;
      this.#quiet = 0;
    }
    if (this.#blind >= QUIET.blindLooks) return "blind";
    if (!this.#heard) return this.#looks >= QUIET.unheardLooks ? "unheard" : null;
    if (this.#quiet < QUIET.tellLooks) return null;
    const left = Math.max(0, Math.ceil(((QUIET.endLooks - this.#quiet) * QUIET.everyMs) / 1000));
    // Loud just now: talking on, or a click — the next look tells, and only then is it over.
    return left === 0 && this.#loud > 0 ? 1 : left;
  }
}

/** What the meter holds (dB), or null when it cannot be read. */
function level(meter: AnalyserNode, buf: Float32Array<ArrayBuffer>): number | null {
  try {
    meter.getFloatTimeDomainData(buf);
    return 10 * Math.log10(buf.reduce((sum, v) => sum + v * v, 0) / buf.length + 1e-12);
  } catch {
    return null;
  }
}

/** Watches what is recorded; returned: stop. Where a browser cannot, that is told: ended by hand, as ever. */
export function watchQuiet(stream: MediaStream, tell: (hush: Hush) => void): () => void {
  let ctx: AudioContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    clearInterval(timer);
    void ctx?.close().catch(() => {});
    ctx = undefined;
  };
  try {
    const c = (ctx = new AudioContext());
    // Without the rumble of a car, the wind, a fan: it goes up and down like a voice.
    const high = new BiquadFilterNode(c, { type: "highpass", frequency: 200 });
    const meter = new AnalyserNode(c, { fftSize: 4096 });
    c.createMediaStreamSource(stream).connect(high).connect(meter);
    const buf = new Float32Array(meter.fftSize);
    const quiet = new Quiet();
    timer = setInterval(() => {
      // Not running (not started yet, interrupted by the system): what it holds is old, or nothing.
      tell(quiet.look(c.state === "running" ? level(meter, buf) : null));
    }, QUIET.everyMs);
  } catch {
    stop();
    tell("blind");
  }
  return stop;
}
