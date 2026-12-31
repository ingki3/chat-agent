/**
 * The talking panel (#655): it stands in the composer's place while it is open. Listening is `Dictation`'s, sending is
 * the composer's own, the reply is the server's: none of them is kept here.
 */
export const SHOW_MS = 2000;

/**
 * One turn, from 눌러서 말하기 until its words are sent or let go. Whether they may go by themselves is decided as it
 * starts and is only ever taken away: nothing here gives it back, whatever happens in whatever order.
 */
export class Turn {
  #auto: boolean;
  text: string | null = null;
  constructor(auto: boolean) {
    this.#auto = auto;
  }
  get auto(): boolean {
    return this.#auto;
  }
  byHand(): void {
    this.#auto = false;
  }
}

export type TalkState = {
  open: boolean;
  /** Its words (once heard) are exactly what the composer holds. */
  turn: Turn | null;
  /** Handed to the composer's send: until that took it, or did not. */
  going: boolean;
  /** When the outbox took the last one (the time shown while its reply is made). */
  sentAt: number | null;
  /** Said in the panel until the next start. */
  note: string | null;
};

const CLOSED: TalkState = { open: false, turn: null, going: false, sentAt: null, note: null };

export class Talk {
  #state: TalkState;
  readonly #listeners = new Set<() => void>();
  /** `from`: open already, handed over by the new chat's screen. */
  constructor(from?: { sentAt: number | null }) {
    this.#state = from ? { ...CLOSED, open: true, sentAt: from.sentAt } : CLOSED;
  }
  snapshot = (): TalkState => this.#state;
  subscribe = (fn: () => void): (() => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };
  /** The turn there was, gone or on its way, never goes by itself any more. */
  #next(s: TalkState): void {
    if (s.turn !== this.#state.turn || s.going) this.#state.turn?.byHand();
    this.#state = s;
    for (const fn of this.#listeners) fn();
  }
  open(): void {
    if (!this.#state.open) this.#next({ ...CLOSED, open: true });
  }
  begin(auto: boolean): void {
    if (this.#state.open) this.#next({ ...CLOSED, open: true, turn: new Turn(auto) });
  }
  hear(text: string): void {
    const { turn } = this.#state;
    if (!turn) return;
    turn.text = text;
    this.#next({ ...this.#state });
  }
  /** The connection was lost, at any moment of it: its words stay in the panel for 보내기. */
  byHand(): void {
    this.#state.turn?.byHand();
    this.#next({ ...this.#state });
  }
  /** 보내기 (`auto` false), or its time over: true once, and by itself only while it still may. */
  go(turn: Turn, auto: boolean): boolean {
    if (this.#state.turn !== turn || turn.text === null || this.#state.going || (auto && !turn.auto))
      return false;
    this.#next({ ...this.#state, going: true });
    return true;
  }
  /** Taken by the outbox: from here on its own rules. */
  sent(): void {
    this.#next({ ...CLOSED, open: true, sentAt: Date.now() });
  }
  /** Its reply is over: a later one, begun elsewhere, is not timed from then. */
  rest(): void {
    if (this.#state.sentAt !== null) this.#next({ ...this.#state, sentAt: null });
  }
  /** Stopped before anything was heard: the panel stays, and says so. */
  stopped(note: string): void {
    this.#next({ ...CLOSED, open: true, note });
  }
  /** 고치기, ✕, not taken, something else put in: what was heard stays in the composer. */
  close(): void {
    if (this.#state.open) this.#next(CLOSED);
  }
}
