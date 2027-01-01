/**
 * The talking panel (#655): it stands in the composer's place while it is open. Listening is `Dictation`'s, sending is
 * the composer's own — only ever by a press of 보내기 — and the reply is the server's: none of them is kept here.
 */
export type TalkState = {
  open: boolean;
  /** What was heard: exactly what the composer holds. Null: nothing (yet). */
  heard: string | null;
  /** 보내기 was pressed: until the outbox took it, or did not. */
  going: boolean;
  /** Said in the panel until the next start. */
  note: string | null;
};

const CLOSED: TalkState = { open: false, heard: null, going: false, note: null };
const TURN: TalkState = { ...CLOSED, open: true };

export class Talk {
  #state: TalkState;
  readonly #listeners = new Set<() => void>();
  /** `open`: already, handed over by the new chat's screen. */
  constructor(open = false) {
    this.#state = open ? TURN : CLOSED;
  }
  snapshot = (): TalkState => this.#state;
  subscribe = (fn: () => void): (() => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };
  #set(s: TalkState): void {
    this.#state = s;
    for (const fn of this.#listeners) fn();
  }
  open(): void {
    if (!this.#state.open) this.#set(TURN);
  }
  /** Its turn (again): as it starts to listen, and once the outbox took what was heard. */
  turn(): void {
    if (this.#state.open) this.#set(TURN);
  }
  hear(heard: string): void {
    this.#set({ ...this.#state, heard });
  }
  /** 보내기: false when nothing heard is there any more. */
  go(): boolean {
    if (this.#state.heard === null) return false;
    this.#set({ ...this.#state, going: true });
    return true;
  }
  /** Stopped before anything was heard: the panel stays, and says so. */
  stopped(note: string): void {
    this.#set({ ...TURN, note });
  }
  /** 고치기, ✕, not taken, something else put in: what was heard stays in the composer. */
  close(): void {
    if (this.#state.open) this.#set(CLOSED);
  }
}
