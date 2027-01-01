import { useLayoutEffect, useRef } from "react";

/** A tap's click is given to whatever is there by then: not taken from a button this new without its own press. */
const NEW_MS = 1000;

/**
 * 이어서 할 일 (#668): each is sent as it stands on its button, whole. After the thread's column, in the same scroll: the
 * column keeps its size as they come, so the thread does not move (scroll.ts).
 */
export function NextSteps({ items, onPress }: { items: readonly string[]; onPress: (text: string) => void }) {
  const since = useRef(0);
  const pressed = useRef(false);
  useLayoutEffect(() => void (since.current = performance.now()), []);
  return (
    <div
      className="next-steps"
      role="group"
      aria-label="이어서 할 일"
      data-testid="next-steps"
      data-after-panel
      onPointerDown={() => (pressed.current = true)}
    >
      <p className="muted small" aria-hidden>
        이어서 해 볼까요?
      </p>
      {items.map((text) => (
        <button
          key={text}
          type="button"
          // (`detail` 0: a key's, a screen reader's.)
          onClick={(e) => {
            if (e.detail && !pressed.current && performance.now() - since.current < NEW_MS) return;
            onPress(text);
          }}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
