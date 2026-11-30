import { useSyncExternalStore } from "react";
import { isStaleBuild, subscribeStaleBuild } from "./build-version.js";

/**
 * 새 버전 안내 (#262): this tab runs another build than the server. A thin strip above everything — the shell below
 * it shrinks (styles.css `.app-frame`), so the composer stays on screen — and only the user's click reloads: a draft
 * or a reply being written is never thrown away by it. No close button: the mismatch stays until the reload.
 */
export function StaleBuildBanner() {
  const stale = useSyncExternalStore(subscribeStaleBuild, isStaleBuild, () => false);
  if (!stale) return null;
  return (
    <div className="build-banner" role="status" data-testid="build-banner">
      <span>새 버전이 있어요</span>
      <span aria-hidden="true">·</span>
      <button type="button" onClick={() => window.location.reload()}>
        새로고침
      </button>
    </div>
  );
}
