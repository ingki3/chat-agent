import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate } from "react-router";
import type { ArtifactDetail } from "@agentlee/shared";
import type { Handover, HandoverState } from "../chat/handover.js";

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

/** What it can be made into: speech while the owner's detail says so, slides for its owner. */
export const convertAsks = (data: Pick<ArtifactDetail, "kind" | "speech">, owner: boolean): Ask[] =>
  CONVERT_KINDS.has(data.kind)
    ? [...(data.speech ? ["speech" as const] : []), ...(owner ? ["slides" as const] : [])]
    : [];

/** The request filled in: the id and version on screen — never the title, which is data and not the user's words. */
export const convertRequest = (ask: Ask, id: string, version: number) =>
  `아티팩트 /a/${id}?v=${version} (버전 ${version})을 ${ASKS[ask].words}\n추가 지시: `;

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
  const { ready } = props;
  const [open, setOpen] = useState(false);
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
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        data-testid="artifact-convert"
      >
        다른 형식으로 <span aria-hidden>▾</span>
      </button>
      {open && !ready && (
        <div className="menu muted small" role="status">
          확인하는 중…
        </div>
      )}
      {open && ready && (
        <div className="menu" role="menu" aria-label="다른 형식으로">
          <Items {...props} />
        </div>
      )}
    </div>
  );
}

/** What the open menu offers, from the detail as confirmed. */
function Items({ data, version, asks }: { data: ArtifactDetail; version: number; asks: readonly Ask[] }) {
  const navigate = useNavigate();
  // Once: a held Enter or a double click adds no second history entry.
  const handed = useRef(false);
  const hand = (ask: Ask) => {
    if (handed.current) return;
    handed.current = true;
    void navigate(`/c/${encodeURIComponent(data.conversationId)}`, {
      state: {
        handover: { text: convertRequest(ask, data.id, version), chips: [], ask },
      } satisfies HandoverState,
    });
  };
  return (
    <>
      {asks.map((ask) => (
        <button
          key={ask}
          type="button"
          role="menuitem"
          onClick={() => hand(ask)}
          data-testid={`artifact-${ask}`}
        >
          {ASKS[ask].label}
        </button>
      ))}
    </>
  );
}
