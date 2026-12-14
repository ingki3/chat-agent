import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useOutbox } from "./outbox.js";
import {
  bindFileDrop,
  browserTimer,
  claim,
  modalOpen,
  ownDragType,
  type Cover,
  type DropRegistry,
  type DropTake,
} from "./file-drop.js";

/**
 * Files dropped anywhere on a screen (#361, rules in file-drop.ts). The shell gives the screens one registry: the
 * composer on view claims it (`useDropTarget`), and `FileDropLayer` — outside the main column, so the open drawer's
 * `inert` main does not hide it — listens on the window and draws the cover and the notice.
 */
export const FileDropContext = createContext<DropRegistry | null>(null);

export const COVER_TEXT = "여기에 놓으면 첨부돼요";
export const NOTICE_TEXT = "파일은 대화 화면에서 놓아 주세요.";
/** How long the notice of a screen without a composer stays (C5). */
export const NOTICE_MS = 5000;

/** This page's own drags carry this type (a new one per page load): never taken for files from outside. */
const OWN = ownDragType(crypto.randomUUID().replace(/-/g, ""));

/** Makes this composer the one a drop anywhere on the screen goes to, while it is mounted. */
export function useDropTarget(take: DropTake) {
  const reg = useContext(FileDropContext);
  // The latest handler (its composer's state), set when the screen shows it.
  const latest = useRef(take);
  useLayoutEffect(() => {
    latest.current = take;
  });
  useEffect(() => (reg ? claim(reg, (d) => latest.current(d)) : undefined), [reg]);
}

export function FileDropLayer({ registry }: { registry: DropRegistry }) {
  const outbox = useOutbox();
  const [cover, setCover] = useState<Cover>("off");
  // Each drop on a screen without a composer (a new number): the notice shows for NOTICE_MS from the last one.
  const [notice, setNotice] = useState<number | null>(null);
  useEffect(
    () =>
      bindFileDrop({
        win: window,
        timer: browserTimer,
        own: OWN,
        blocked: () => outbox.locked || modalOpen(document),
        target: () => registry.current?.take ?? null,
        cover: setCover,
        notice: () => setNotice((n) => (n ?? 0) + 1),
      }),
    [outbox, registry],
  );
  useEffect(() => {
    if (notice === null) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);
  return (
    <>
      {cover !== "off" && (
        <div className={`drop-layer ${cover}`} data-testid="drop-layer" aria-hidden="true">
          {cover === "attach" && <p className="drop-note">{COVER_TEXT}</p>}
        </div>
      )}
      {notice !== null && (
        <p className="notice info drop-notice" role="status" data-testid="drop-notice">
          {NOTICE_TEXT}
        </p>
      )}
    </>
  );
}
