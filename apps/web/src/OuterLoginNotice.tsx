import { useSyncExternalStore, type ReactNode } from "react";
import { isOuterExpired, subscribeOuter } from "./outer-login.js";

export const useOuterExpired = () => useSyncExternalStore(subscribeOuter, isOuterExpired, () => false);
export const OUTER_EXPIRED_TEXT =
  "로그인이 만료됐어요. 쓰던 글은 그대로 있어요. 새 창에서 로그인한 뒤 돌아오세요.";

/**
 * The ways back in: a window of its own (this page keeps what is typed) and, back from it, `check`; or this page loaded
 * again, which does not keep it.
 */
export function OuterLoginActions({ check }: { check: ReactNode }) {
  return (
    <>
      <a className="btnlink primary" href="/" target="_blank" rel="noopener">
        새 창에서 로그인
      </a>
      {check}
      <button type="button" className="ghost" onClick={() => window.location.reload()}>
        새로 고치기(쓰던 글은 사라져요)
      </button>
    </>
  );
}

/** The strip above every screen while the login in front is over and something typed is held (#499). */
export function OuterLoginNotice({ onCheck }: { onCheck: () => void }) {
  if (!useOuterExpired()) return null;
  return (
    <div className="build-banner" role="status" data-testid="outer-login">
      <span>{OUTER_EXPIRED_TEXT}</span>
      <OuterLoginActions
        check={
          <button type="button" className="ghost" onClick={onCheck}>
            다시 확인
          </button>
        }
      />
    </div>
  );
}
