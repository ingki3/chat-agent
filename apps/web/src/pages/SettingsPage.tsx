import { useState } from "react";
import { Link } from "react-router";
import type { AuthState } from "@agentlee/shared";
import { ChangePassword } from "../auth-screens.js";
import {
  FIGURE_SIZE,
  getFigureSize,
  parseFigureSize,
  resetFigureSize,
  setFigureSize,
} from "../figure-size.js";
import { nextStepsOn, setNextStepsOn } from "../chat/next-steps.js";
import { TopBar } from "../Shell.js";
import { getTheme, setTheme, type ThemeChoice } from "../theme.js";
import { DefaultsPanel } from "./DefaultsPanel.js";
import { NotificationSettings } from "./NotificationSettings.js";
import { RuntimeConnections } from "./RuntimeConnections.js";
import { MyUsagePanel } from "./Usage.js";

export function SettingsPage({
  onChanged,
  isAdmin,
  viaAccess,
}: {
  onChanged: (s: AuthState) => void;
  isAdmin: boolean;
  /** Reached through Cloudflare Access: sign-in is the Access email (#178), so no password to change here (#229). */
  viaAccess: boolean;
}) {
  const [theme, set] = useState<ThemeChoice>(getTheme());
  const [changed, setChanged] = useState(false);
  return (
    <>
      <TopBar title="⚙️ 설정" />
      <div className="page">
        <section className="panel">
          <h2>화면</h2>
          <div className="segmented" role="radiogroup" aria-label="테마">
            {(
              [
                ["system", "시스템"],
                ["light", "밝게"],
                ["dark", "어둡게"],
              ] as const
            ).map(([v, label]) => (
              <label key={v} className={theme === v ? "on" : ""}>
                <input
                  type="radio"
                  name="theme"
                  value={v}
                  checked={theme === v}
                  onChange={() => {
                    setTheme(v);
                    set(v);
                  }}
                />
                {label}
              </label>
            ))}
          </div>
          <FigureSizeForm />
          <NextStepsSwitch />
        </section>
        <section className="panel" aria-labelledby="instructions-h">
          <h2 id="instructions-h">내 지침</h2>
          <p className="muted small">
            말투(SOUL), 나에 대한 정보(USER), 오래 기억할 것(MEMORY)을 적어 두면 새 대화마다 들어가요.
          </p>
          <Link to="/settings/instructions" className="btnlink" data-testid="open-instructions">
            내 지침 열기
          </Link>
        </section>
        <DefaultsPanel />
        <RuntimeConnections isAdmin={isAdmin} />
        <MyUsagePanel />
        <NotificationSettings />
        {!viaAccess && (
          <section className="panel">
            {changed ? (
              <p role="status">비밀번호를 바꿨어요. 다른 기기의 로그인은 끊겼어요.</p>
            ) : (
              <ChangePassword
                embedded
                onDone={(s) => {
                  onChanged(s);
                  setChanged(true);
                }}
              />
            )}
          </section>
        )}
      </div>
    </>
  );
}

/** 이어서 할 일 (#668): this browser's — it moves only once it is kept. */
function NextStepsSwitch() {
  const [on, setOn] = useState(nextStepsOn);
  const [failed, setFailed] = useState(false);
  return (
    <div data-testid="next-steps-setting">
      <h3>이어서 할 일</h3>
      <label className="row">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => {
            const want = e.target.checked;
            const kept = setNextStepsOn(want);
            setFailed(!kept);
            if (kept) setOn(want);
          }}
        />{" "}
        답 아래에 이어서 할 일 추천 보기
      </label>
      <p className="muted small">
        답이 끝나면 이어서 부탁할 만한 일을 단추로 보여 줘요. 누르면 단추에 적힌 글이 그대로 보내져요. 끄면
        다음 답부터 만들지 않고, 이 브라우저에만 저장돼요.
      </p>
      {failed && (
        <p className="error small" role="alert">
          이 브라우저에 저장하지 못했어요.
        </p>
      )}
    </div>
  );
}

/** "200~1,600" */
const range = `${FIGURE_SIZE.min}~${FIGURE_SIZE.max.toLocaleString("ko-KR")}`;

/**
 * 답변 그림 최대 크기 (#332): this browser's limits for an answer's pictures — taken by '적용' or Enter only (never while
 * typing: "2000" passes through "200" on its way), whole numbers within 200–1,600, else nothing changes.
 */
function FigureSizeForm() {
  const [width, setWidth] = useState(() => String(getFigureSize().width));
  const [height, setHeight] = useState(() => String(getFigureSize().height));
  const [note, setNote] = useState<{ text: string; error?: boolean }>();
  return (
    <form
      className="figure-size"
      noValidate
      aria-labelledby="figure-size-h"
      data-testid="figure-size"
      onSubmit={(e) => {
        e.preventDefault();
        const size = parseFigureSize(width, height);
        if (size && setFigureSize(size)) setNote({ text: "적용했어요." });
        else
          setNote({
            error: true,
            text: `너비와 높이는 ${range} 사이의 숫자로, 소수점 없이 적어 주세요. 바꾸지 않았어요.`,
          });
      }}
    >
      <h3 id="figure-size-h">답변 그림 최대 크기</h3>
      <p className="muted small">
        답변에 들어간 그림을 이 크기 안에 맞춰 보여 줘요. 작은 그림은 키우지 않아요. 너비와 높이는 각각{" "}
        {range}px로 정할 수 있고, 이 브라우저에만 저장돼요.
      </p>
      <div className="row wrap">
        <label className="field">
          <span>너비(px)</span>
          <input
            type="number"
            inputMode="numeric"
            min={FIGURE_SIZE.min}
            max={FIGURE_SIZE.max}
            step={1}
            value={width}
            onChange={(e) => setWidth(e.target.value)}
            data-testid="figure-max-width"
          />
        </label>
        <label className="field">
          <span>높이(px)</span>
          <input
            type="number"
            inputMode="numeric"
            min={FIGURE_SIZE.min}
            max={FIGURE_SIZE.max}
            step={1}
            value={height}
            onChange={(e) => setHeight(e.target.value)}
            data-testid="figure-max-height"
          />
        </label>
      </div>
      <div className="row wrap">
        <button type="submit" className="primary" data-testid="figure-size-apply">
          적용
        </button>
        <button
          type="button"
          data-testid="figure-size-reset"
          onClick={() => {
            resetFigureSize();
            setWidth(String(FIGURE_SIZE.default.width));
            setHeight(String(FIGURE_SIZE.default.height));
            setNote({
              text: `기본값(너비 ${FIGURE_SIZE.default.width}px, 높이 ${FIGURE_SIZE.default.height}px)으로 되돌렸어요.`,
            });
          }}
        >
          기본값으로
        </button>
      </div>
      {note && (
        <p
          className={note.error ? "error" : "small"}
          role={note.error ? "alert" : "status"}
          data-testid="figure-size-note"
        >
          {note.text}
        </p>
      )}
    </form>
  );
}
