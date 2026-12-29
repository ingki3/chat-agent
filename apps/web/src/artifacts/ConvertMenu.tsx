import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate } from "react-router";
import type { ArtifactDetail } from "@agentlee/shared";
import type { Handover, HandoverState } from "../chat/handover.js";
import { DeckStyleDialog, type PickedStyle } from "./DeckStyleDialog.js";

type Ask = NonNullable<Handover["ask"]>;

/** The kinds with words or values to tell (#478): not code, SVG, nor a document's file. */
const CONVERT_KINDS: ReadonlySet<ArtifactDetail["kind"]> = new Set(["markdown", "html", "table", "chart"]);

const ASKS: Record<Ask, { label: string; words: string }> = {
  speech: { label: "음성", words: "음성으로 만들어 줘. 풀어서 5분 안팎으로." },
  slides: {
    label: "발표 자료",
    words: "화면에서 넘겨 보는 HTML 발표 자료로 만들어 줘. 10장 안팎으로.",
  },
};

/**
 * What it can be made into: speech while the owner's detail says so, slides for its owner — said by the detail too, the
 * answer confirmed for the page's account (#591 ②).
 */
export const convertAsks = (data: Pick<ArtifactDetail, "kind" | "speech" | "mine">, owner: boolean): Ask[] =>
  CONVERT_KINDS.has(data.kind)
    ? [...(data.speech ? ["speech" as const] : []), ...(owner && data.mine ? ["slides" as const] : [])]
    : [];

/**
 * The request filled in: the id and version on screen — never the title, which is data and not the user's words — and
 * the style picked, by its file's name and the one the tool takes.
 */
export const convertRequest = (ask: Ask, id: string, version: number, style?: PickedStyle) =>
  `아티팩트 /a/${id}?v=${version} (버전 ${version})을 ${ASKS[ask].words}${style ? ` 스타일: ${style.name}(${style.id}).` : ""}\n추가 지시: `;

/**
 * "다른 형식으로 ▾" (#478): what is picked opens the artifact's conversation with the request in its composer. Nothing is
 * sent and nothing is asked here: the user writes on and sends it.
 */
export function ConvertMenu(props: {
  data: ArtifactDetail;
  version: number;
  asks: readonly Ask[];
  /** The three above are from the detail read again (#563): until then nothing of them is offered; opened, it waits. */
  ready: boolean;
}) {
  const { data, version, ready } = props;
  /** "changed": open again, saying why the window with the styles went. */
  const [open, setOpen] = useState<boolean | "changed">(false);
  /** What that window was opened for (#591 ②): another version on screen, or slides not offered, closes it. */
  const [picking, setPicking] = useState<string>();
  const target = `${data.id}:${version}`;
  const slides = props.asks.includes("slides");
  if (picking !== undefined && (picking !== target || !slides)) {
    setPicking(undefined);
    if (slides) setOpen("changed");
  }
  const navigate = useNavigate();
  // Once: a held Enter or a double click adds no second history entry.
  const handed = useRef(false);
  const hand = (ask: Ask, style?: PickedStyle) => {
    if (handed.current) return;
    handed.current = true;
    void navigate(`/c/${encodeURIComponent(data.conversationId)}`, {
      state: {
        handover: { text: convertRequest(ask, data.id, version, style), chips: [], ask },
      } satisfies HandoverState,
    });
  };
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && ready) wrap.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [open, ready]);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const away = (e: Event) => {
      if (!wrap.current?.contains(e.target as Node)) close();
    };
    const esc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Only the menu: the page's own Escape (back to the conversation) leaves a prevented one alone.
      e.preventDefault();
      close();
      wrap.current?.querySelector("button")?.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    document.addEventListener("keydown", esc);
    // A press inside the artifact's frame is heard here only as the focus going there.
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("blur", close);
    };
  }, [open]);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    // The Enter that opened it, still held, picks nothing.
    if (e.key === "Enter" && e.repeat) e.preventDefault();
    if (!open) return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]")];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    items.at(to % items.length)?.focus();
  };
  return (
    <div className="menu-wrap" ref={wrap} onKeyDown={onKeyDown}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={!!open}
        onClick={() => setOpen((o) => !o)}
        data-testid="artifact-convert"
      >
        다른 형식으로 <span aria-hidden>▾</span>
      </button>
      {open && (
        <div className="menu">
          {open === "changed" && (
            <p className="small" role="status">
              문서가 바뀌어 창을 닫았어요. 다시 골라 주세요.
            </p>
          )}
          {!ready ? (
            <div className="muted small" role="status">
              확인하는 중…
            </div>
          ) : (
            <div role="menu" aria-label="다른 형식으로">
              {props.asks.map((ask) => (
                <button
                  key={ask}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    if (ask !== "slides") return hand(ask);
                    setOpen(false);
                    setPicking(target);
                  }}
                  data-testid={`artifact-${ask}`}
                >
                  {ASKS[ask].label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {picking === target && (
        <DeckStyleDialog
          ready={ready}
          onPick={(style) => hand("slides", style)}
          onClose={() => {
            setPicking(undefined);
            wrap.current?.querySelector("button")?.focus();
          }}
        />
      )}
    </div>
  );
}
