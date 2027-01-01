import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { conversations, errorText, ApiError } from "../api.js";
import { isClosed } from "../closed.js";
import { CONVERSATIONS_KEY } from "../Sidebar.js";
import { ASKED_AS } from "./discussion.js";
import { isGone, restorable, trayOf, useOutbox, type Outgoing } from "./outbox.js";
import { sendEntry } from "./send.js";

/**
 * "보내지 못한 글" (#308 RY6): every message sent with Enter that nothing on screen takes care of — refused after its
 * composer went (or its conversation did), held for a conversation not writable, unknown for a deleted conversation or
 * one not on screen, still on its way or waiting for its owner with nothing showing it. One place for the whole
 * account, on every screen: each can be put into the composer on screen (when it is empty), copied, thrown away, or —
 * unknown, its conversation found there just now — sent again with its own key. Put into a composer, it stays here
 * folded ("입력창에 있음") until that composer sends again; the composer gone (or emptied), it shows again. Nothing
 * leaves by itself but an accepted send. Locked with the account.
 *
 * It also looks after what no screen looks after: held messages whose conversation's page is not on screen (sent if
 * it is this account's, else kept here), and whether the conversations of the messages here still exist — when the
 * tray is opened, when the tab comes back, when the conversation list is read again.
 */
export function SendTray() {
  const outbox = useOutbox();
  const qc = useQueryClient();
  const items = useSyncExternalStore(outbox.subscribe, outbox.snapshot);
  const tray = trayOf(outbox, items);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  /** Conversations found there since the tray was last opened (only those offer 다시 보내기). */
  const [alive, setAlive] = useState<ReadonlySet<string>>(new Set());
  /** Held ones whose owner check failed (looked at again on 다시 확인, focus or the list read). */
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set());

  const looks = [
    ...new Set(
      items.flatMap((e) =>
        e.target &&
        !e.confirmed &&
        !e.gone &&
        ((e.state === "held" && !outbox.viewing(e.target)) || (tray.includes(e) && e.state !== "held"))
          ? [e.target]
          : [],
      ),
    ),
  ].join(",");
  // Opened, the list takes only the room above the composer on screen (or the bottom of the window): the composer and
  // its send button are never under it, however short the window.
  const list = useRef<HTMLUListElement>(null);
  const [room, setRoom] = useState<number | null>(null);
  const shown = open && !outbox.locked && tray.length > 0;
  useLayoutEffect(() => {
    if (!shown) return;
    const measure = () => {
      const ul = list.current;
      if (!ul) return;
      const below = document.querySelector(".composer")?.getBoundingClientRect().top ?? window.innerHeight;
      const next = Math.max(
        0,
        Math.floor(Math.min(below, window.innerHeight) - ul.getBoundingClientRect().top - 8),
      );
      setRoom((r) => (r === next ? r : next));
    };
    measure();
    window.addEventListener("resize", measure);
    const watch = new ResizeObserver(measure);
    const composer = document.querySelector(".composer");
    if (composer) watch.observe(composer);
    return () => {
      window.removeEventListener("resize", measure);
      watch.disconnect();
    };
  });
  const [tick, setTick] = useState(0);
  const latest = useRef(new Map<string, number>());
  const lookAgain = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    const again = () => {
      if (document.visibilityState !== "hidden") lookAgain();
    };
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    const stop = qc.getQueryCache().subscribe((ev) => {
      if (
        ev.type === "updated" &&
        ev.action.type === "success" &&
        ev.query.queryKey[0] === CONVERSATIONS_KEY[0]
      )
        again();
    });
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
      stop();
    };
  }, [qc, lookAgain]);
  useEffect(() => {
    if (!looks) return;
    for (const t of looks.split(",")) {
      // Only the latest read of a conversation counts (one started before the tray was opened answers late: ignored).
      const n = (latest.current.get(t) ?? 0) + 1;
      latest.current.set(t, n);
      const current = () => latest.current.get(t) === n;
      void conversations.get(t).then(
        (c) => {
          if (outbox.closed || !current()) return;
          setAlive((s) => new Set(s).add(t));
          setUnchecked((s) => {
            const n = new Set(s);
            n.delete(t);
            return n;
          });
          const held = outbox
            .snapshot()
            .filter((e) => e.target === t && e.state === "held" && !outbox.viewing(t));
          // Each still held right now (one taken into a composer meanwhile is that composer's to send).
          if (c.owned !== true) {
            // A reader of a shared conversation cannot send there: never sent — kept here, with the reason (a held one
            // cancelled before it was known, too — r13).
            const why = errorText(new ApiError(403, "forbidden"));
            outbox.refuseHeld(t, why, "forbidden");
            outbox.markForbidden(t, why);
            return;
          }
          for (const e of held) if (outbox.get(e.key)?.state === "held") void sendEntry(qc, outbox, e.key);
        },
        (err: unknown) => {
          if (outbox.closed) return;
          if (isGone(err)) outbox.targetGone(t);
          else if (!current()) return;
          else if (isClosed(err)) {
            outbox.refuseHeld(t, errorText(err), "forbidden");
            outbox.markForbidden(t, errorText(err));
          }
          // Anything else: looked at again on 다시 확인, the next focus or list read.
          else setUnchecked((s) => new Set(s).add(t));
        },
      );
    }
  }, [looks, tick, outbox, qc]);

  if (outbox.locked || !tray.length) return null;
  const slot = outbox.usableComposer();
  const status = (e: Outgoing): { head: string; detail: string | null } => {
    if (e.gone) return { head: "대화가 지워졌어요.", detail: e.error };
    if (e.state === "sending") return { head: "보내는 중…", detail: null };
    if (e.state === "held")
      return {
        head: "대화 확인을 기다리는 중이에요.",
        detail: e.target && unchecked.has(e.target) ? "대화를 확인하지 못했어요." : null,
      };
    if (e.research === "pending")
      return { head: `${ASKED_AS[e.asked ?? "research"]} 보내는 중…`, detail: null };
    if (e.research === "unknown")
      return {
        head: `${ASKED_AS[e.asked ?? "research"]} 보냈는지 확인하지 못했어요.`,
        detail: "복사해서 확인한 뒤 다시 써 주세요.",
      };
    if (e.state === "unknown") return { head: "전송 여부를 확인하지 못했어요.", detail: e.error };
    return { head: e.error || "보내지 못했어요.", detail: null };
  };
  return (
    <aside className="send-tray" aria-label="보내지 못한 글" data-testid="send-tray">
      <button
        type="button"
        className="small"
        aria-expanded={open}
        onClick={() => {
          // Opened: whether their conversations are still there is looked at again now.
          if (!open) {
            // Reads already on their way count no more: only the ones started now say what is there.
            for (const [t, n] of latest.current) latest.current.set(t, n + 1);
            setAlive(new Set());
            lookAgain();
          }
          setOpen((o) => !o);
        }}
      >
        보내지 못한 글 {tray.length}개
      </button>
      {open && (
        <ul ref={list} style={room === null ? undefined : { maxHeight: room }}>
          {tray.map((e) => {
            const holder = outbox.composerSlot(e.restoredTo);
            if (holder && !holder.empty)
              return (
                <li key={e.key} data-testid="tray-item" data-folded="true">
                  <div className="muted small">
                    입력창에 있음 — {e.input.trim().slice(0, 30) || e.text.slice(0, 30)}
                  </div>
                  <button type="button" className="small" onClick={() => outbox.remove(e.key)}>
                    버리기
                  </button>
                </li>
              );
            const st = status(e);
            return (
              <li key={e.key} data-testid="tray-item">
                <div className="tray-text">{e.input.trim().slice(0, 80) || e.text.slice(0, 80)}</div>
                <div className="small" data-testid="tray-status">
                  {st.head}
                </div>
                {st.detail && <div className="muted small">{st.detail}</div>}
                <div className="row small">
                  {/* Possibly stored already (#308 r11): never put into a composer — 다시 보내기 (same key) or 복사. */}
                  {restorable(e) && (
                    <button
                      type="button"
                      className="small"
                      disabled={!slot}
                      title={slot ? undefined : "입력창이 비어 있는 화면에서 쓸 수 있어요"}
                      onClick={() => void slot?.take(e)}
                    >
                      입력창으로
                    </button>
                  )}
                  <button
                    type="button"
                    className="small"
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(e.input || e.text)
                        .then(() => setCopied(e.key))
                        .catch(() => undefined)
                    }
                  >
                    {copied === e.key ? "복사됨" : "복사"}
                  </button>
                  <button type="button" className="small" onClick={() => outbox.remove(e.key)}>
                    버리기
                  </button>
                  {e.state === "unknown" && !e.gone && !!e.target && alive.has(e.target) && (
                    <button type="button" className="small" onClick={() => void sendEntry(qc, outbox, e.key)}>
                      다시 보내기
                    </button>
                  )}
                  {e.state === "held" && e.target && unchecked.has(e.target) && (
                    <button type="button" className="small" onClick={lookAgain}>
                      다시 확인
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
