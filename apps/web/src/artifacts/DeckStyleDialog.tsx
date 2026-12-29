import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DeckStyle, DeckStylesResponse } from "@agentlee/shared";
import { artifacts, errorText } from "../api.js";
import "../shares/shares.css";

export type PickedStyle = Pick<DeckStylesResponse["styles"][number], "id" | "name">;

/**
 * "발표 자료" picks its style by a sample (#591 ②): the server's list, one slide drawn in each. Nothing of the artifact
 * shows here. `ready`: the artifact is the one last confirmed. While it is being read again nothing is handed over; the
 * window and what is picked stay.
 */
export function DeckStyleDialog(props: {
  ready: boolean;
  onPick: (style: PickedStyle) => void;
  onClose: () => void;
}) {
  const { ready, onPick, onClose } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const list = useQuery({
    queryKey: ["deck-styles"],
    // Read once each time it opens: the signal ends a read still on its way when the window goes.
    queryFn: ({ signal }) => artifacts.deckStyles(signal),
    staleTime: Infinity,
    gcTime: 0,
  });
  const [chosen, setChosen] = useState<DeckStyle>("basic");
  const style = list.data?.styles.find((s) => s.id === chosen);
  useEffect(() => {
    const d = dialog.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="share-dialog deck-styles"
      data-testid="deck-styles"
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialog.current) dialog.current.close();
      }}
    >
      <form
        className="share-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (style && ready) onPick(style);
        }}
      >
        <div className="share-head">
          <h2 id={titleId}>발표 자료 스타일 고르기</h2>
          <button
            type="button"
            className="ghost small"
            aria-label="닫기"
            onClick={() => dialog.current?.close()}
          >
            ✕
          </button>
        </div>
        {!!list.data?.broken.length && (
          <p className="notice warn" data-testid="deck-styles-broken">
            스타일 파일이 잘못되어 {list.data.broken.length}개를 뺐어요: {list.data.broken.join(", ")}
          </p>
        )}
        {list.data?.styles.length !== 0 && (
          <>
            <p className="muted small">
              샘플의 내용과 숫자는 지어낸 거예요. 고르면 요청 글만 입력창에 채워지고, 보내지는 않아요.
            </p>
            {list.isError && (
              <p className="notice warn" role="alert">
                스타일을 불러오지 못했어요. {errorText(list.error)}{" "}
                <button type="button" className="small" autoFocus onClick={() => void list.refetch()}>
                  다시 시도
                </button>
              </p>
            )}
            {list.isPending && <p role="status">불러오는 중…</p>}
            <div className="deck-cards" role="radiogroup" aria-labelledby={titleId}>
              {list.data?.styles.map((s) => (
                <label key={s.id} className={s.id === chosen ? "on" : undefined}>
                  <span className="deck-shot" inert>
                    <iframe title={`${s.name} 샘플`} srcDoc={s.sample} sandbox="" />
                  </span>
                  <span className="row">
                    <input
                      type="radio"
                      name={titleId}
                      checked={s.id === chosen}
                      autoFocus={s.id === chosen}
                      onChange={() => setChosen(s.id)}
                    />
                    <strong>{s.name}</strong>
                  </span>
                  <span className="muted small">{s.description}</span>
                </label>
              ))}
            </div>
            <div className="deck-put">
              {/* Not `disabled` while it is checked again: that would drop the focus. */}
              <button
                className="primary"
                disabled={!style}
                aria-disabled={!ready}
                data-testid="deck-style-put"
              >
                {ready ? "입력창에 넣기" : "확인하는 중…"}
              </button>
            </div>
          </>
        )}
      </form>
    </dialog>
  );
}
