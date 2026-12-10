import { useEffect, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { conversations, errorText, ApiError } from "../api.js";
import { CONVERSATIONS_KEY } from "../Sidebar.js";
import { isGone, trayOf, useOutbox, type Outgoing } from "./outbox.js";
import { sendEntry } from "./send.js";

/**
 * "보내지 못한 글" (#308 RY6): every message sent with Enter that nothing on screen takes care of any more — refused
 * after its composer went (or its conversation did), held for a conversation that turned out not writable, unknown
 * for a deleted conversation or one not on screen. One place for the whole account, on every screen: each can be
 * put into the composer on screen (when it is empty), copied, thrown away, or — unknown, its conversation there —
 * sent again with its own key. Nothing leaves it by itself but an accepted send. Locked with the account.
 *
 * It also looks after what no screen looks after: held messages whose conversation's page went before the owner was
 * known (sent if it is this account's, else here), and whether the conversations of the messages here still exist.
 */
export function SendTray() {
  const outbox = useOutbox();
  const qc = useQueryClient();
  const items = useSyncExternalStore(outbox.subscribe, outbox.snapshot);
  const tray = trayOf(outbox, items);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  // What to look at: held ones off screen, and the conversations of the tray's (still there?).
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
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const again = () => {
      if (document.visibilityState !== "hidden") setTick((n) => n + 1);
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
  }, [qc]);
  useEffect(() => {
    if (!looks) return;
    for (const t of looks.split(",")) {
      void conversations.get(t).then(
        (c) => {
          if (outbox.closed) return;
          const held = outbox
            .snapshot()
            .filter((e) => e.target === t && e.state === "held" && !outbox.viewing(t));
          if (c.owned === true) for (const e of held) void sendEntry(qc, outbox, e.key);
          else outbox.refuseHeld(t, errorText(new ApiError(403, "forbidden")), "forbidden");
        },
        (err: unknown) => {
          if (outbox.closed) return;
          if (isGone(err)) outbox.targetGone(t);
          else if (err instanceof ApiError && err.status === 403)
            outbox.refuseHeld(t, errorText(err), "forbidden");
          // Anything else: looked at again on the next focus or list read.
        },
      );
    }
  }, [looks, tick, outbox, qc]);

  if (outbox.locked || !tray.length) return null;
  const slot = outbox.usableComposer();
  const reason = (e: Outgoing) =>
    e.error ||
    (e.gone
      ? "대화가 지워졌어요."
      : e.state === "unknown"
        ? "전송 여부를 확인하지 못했어요."
        : "보내지 못했어요.");
  return (
    <aside className="send-tray" aria-label="보내지 못한 글" data-testid="send-tray">
      <button type="button" className="small" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        보내지 못한 글 {tray.length}개
      </button>
      {open && (
        <ul>
          {tray.map((e) => (
            <li key={e.key} data-testid="tray-item">
              <div className="tray-text">{e.input.trim().slice(0, 80) || e.text.slice(0, 80)}</div>
              <div className="muted small">{reason(e)}</div>
              <div className="row small">
                <button
                  type="button"
                  className="small"
                  disabled={!slot}
                  title={slot ? undefined : "입력창이 비어 있는 화면에서 쓸 수 있어요"}
                  onClick={() => void slot?.take(e)}
                >
                  입력창으로
                </button>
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
                {e.state === "unknown" && !e.gone && (
                  <button type="button" className="small" onClick={() => void sendEntry(qc, outbox, e.key)}>
                    다시 보내기
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
