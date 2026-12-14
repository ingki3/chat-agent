import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useOutbox } from "./outbox.js";
import {
  bindFileDrop,
  browserTimer,
  claim,
  modalOpen,
  newDrag,
  ownDragType,
  type Cover,
  type DragState,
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

/**
 * Makes this composer the one a drop anywhere on the screen goes to, exactly while it is on screen: claimed in the
 * commit that shows it and let go in the commit that removes it (layout effects). Never in `useEffect` — React runs
 * those in a later task, and a drop in between (right after a switch of screens) would reach the screen just left: the
 * conversation left behind, or a screen without a composer taking a file (#361 review 1).
 */
export function useDropTarget(take: DropTake) {
  const reg = useContext(FileDropContext);
  // The latest handler (its composer's state), set in the same commit.
  const latest = useRef(take);
  useLayoutEffect(() => {
    latest.current = take;
  });
  useLayoutEffect(() => (reg ? claim(reg, (d) => latest.current(d)) : undefined), [reg]);
}

export function FileDropLayer({ registry }: { registry: DropRegistry }) {
  const outbox = useOutbox();
  const [cover, setCover] = useState<Cover>("off");
  // Each drop on a screen without a composer (a new number): the notice shows for NOTICE_MS from the last one.
  const [notice, setNotice] = useState<number | null>(null);
  // The drag in progress, this cover's: listeners put on again (StrictMode, a change of what they read) carry it on.
  const drag = useRef<DragState | null>(null);
  // On the window from the commit that shows the shell to the one that takes it away, like the composers' claims: a
  // file dropped on the first screen at once is never left to the browser.
  useLayoutEffect(
    () =>
      bindFileDrop(
        {
          win: window,
          timer: browserTimer,
          own: OWN,
          blocked: () => outbox.locked || modalOpen(document),
          target: () => registry.current?.take ?? null,
          cover: setCover,
          notice: () => setNotice((n) => (n ?? 0) + 1),
        },
        (drag.current ??= newDrag()),
      ),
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
