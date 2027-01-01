import type { Message } from "@agentlee/shared";

/**
 * 이어서 할 일 (#668): what this screen knows of the suggestions under the last answer — the one place that decides.
 * They are kept nowhere else: gone with the screen, with the next thing said, with a page loaded again; an answer that
 * had its turn is never asked for again. Pressing one is the composer's business (`ComposerSlot.say`).
 */

/** Asked for this long at most: what comes later is not shown. */
export const NEXT_WAIT_MS = 15_000;
const KEY = "agentlee.nextSteps";

/** On unless turned off in this browser (설정 → 화면); a page already open may follow only once it is loaded again. */
export function nextStepsOn(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

/** False: this browser did not keep it, and nothing changed. */
export function setNextStepsOn(on: boolean): boolean {
  try {
    if (on) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, "off");
    return true;
  } catch {
    return false;
  }
}

/**
 * `waiting`: the answer ended here, something is in the composer or the window is out of sight; `asking`: the server was
 * asked; `shown`: these (the screen hides them while something is in the composer).
 */
export type NextAt =
  | { phase: "none" }
  | { phase: "waiting" | "asking"; messageId: string }
  | { phase: "shown"; messageId: string; items: readonly string[] };
const NONE: NextAt = { phase: "none" };

export class NextSteps {
  #at: NextAt = NONE;
  /** Runs the server said, at the time, were going — while this screen was there. */
  readonly #seen = new Set<string>();
  #asked: { abort: AbortController; timer: ReturnType<typeof setTimeout> } | null = null;
  readonly #listeners = new Set<() => void>();

  constructor(private readonly ask: (messageId: string, signal: AbortSignal) => Promise<readonly string[]>) {}

  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  };
  snapshot = (): NextAt => this.#at;

  #set(at: NextAt) {
    if (this.#at === at) return;
    this.#at = at;
    if (this.#asked) clearTimeout(this.#asked.timer);
    this.#asked?.abort.abort();
    this.#asked = null;
    for (const fn of [...this.#listeners]) fn();
  }

  saw(runId: string) {
    this.#seen.add(runId);
  }

  /** A run's end is settled: `last`, the last thing said by then. */
  ended(runId: string, messageId: string, last: Message | undefined) {
    if (!this.#seen.delete(runId)) return;
    const wanted = last?.id === messageId && last.status === "complete" && nextStepsOn();
    this.#set(wanted ? { phase: "waiting", messageId } : NONE);
  }

  /** The screen as it is now: the last thing said, whether another is on its way, whether the user is free to look. */
  look(now: { last: string | undefined; said: boolean; free: boolean }) {
    const at = this.#at;
    if (at.phase === "none") return;
    if (now.said || now.last !== at.messageId) this.#set(NONE);
    else if (at.phase === "waiting" && now.free) this.#go(at.messageId);
  }

  /** The screen goes. */
  close() {
    this.#set(NONE);
  }

  #go(messageId: string) {
    const at: NextAt = { phase: "asking", messageId };
    this.#set(at);
    const over = (items: readonly string[]) => {
      if (this.#at === at) this.#set(items.length ? { phase: "shown", messageId, items } : NONE);
    };
    const abort = new AbortController();
    this.#asked = { abort, timer: setTimeout(() => over([]), NEXT_WAIT_MS) };
    this.ask(messageId, abort.signal).then(over, () => over([]));
  }
}
