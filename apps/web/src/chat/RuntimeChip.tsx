import { useEffect, useRef, useState } from "react";
import type { ChangeSettingsRequest, ChatSettings, RuntimeOption } from "@agentlee/shared";
import { errorText } from "../api.js";
import {
  canChooseShared,
  chipLabel,
  modelLimit,
  readsSay,
  RUNTIME_NAME,
  runtimeLimit,
  untilText,
  type ChipRead,
} from "./chip.js";

const dotClass = (r: string | null | undefined) =>
  r === "codex" ? "codex" : r === "claude-code" ? "claude" : "none";

/**
 * The runtime chip next to the composer (#19, PRD FR-3.5): shows who answers the next message and, when pressed,
 * lets the user change the runtime, model, effort and "공용으로 쓰기" of this conversation only. `options` are only
 * what can answer now (`/api/runtimes/usable`: allowed, with a passed connection); the server checks every change
 * again (403). `notice`: "기본값을 쓸 수 없어 ○○로 시작했어요", shown once by the page.
 */
export function RuntimeChip(props: {
  settings: ChatSettings | null;
  /** Where the read of the defaults stands, if `settings` come from them (#326, #515); else "read". */
  from: ChipRead;
  /** The conversation is not read yet: the chip waits for it (#499) — the popover looks at the list alone (#515). */
  unread?: boolean | undefined;
  /** Said instead of "쓸 수 있는 런타임 없음": one is to be picked here (#480). */
  none?: string | undefined;
  options: RuntimeOption[] | undefined;
  /** Where the read of `options` stands (#515). */
  list: ChipRead;
  /** "다시 시도": those of the two reads that failed are made again (#515). */
  onReadAgain: () => void;
  onChange: (change: ChangeSettingsRequest) => Promise<void>;
  notice?: string | null | undefined;
  /** "다음 메시지부터 …": the next reply differs from the last one. */
  pending?: boolean | undefined;
  /** The popover's closing note (default: the conversation's "이 대화에만 적용되고 …"); the schedule form has its own. */
  note?: string | undefined;
  /** Nothing can be changed for now (the schedule form, while it saves): not opened, nor picked from when open. */
  locked?: boolean | undefined;
}) {
  const [open, setOpen] = useState(false);
  // When the popover was opened: usage limits are shown against it (they end on their own).
  const [now, setNow] = useState(0);
  const [changing, setChanging] = useState(false);
  const busy = changing || props.locked === true;
  const [error, setError] = useState<string | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      // Back to the chip, in view: the form it sits in may have been scrolled away from it meanwhile (#247 review).
      const chip = document.getElementById("runtime-chip");
      chip?.focus();
      chip?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const s = props.settings;
  const options = props.options;
  const option = s ? options?.find((o) => o.runtime === s.runtime) : undefined;
  const model = option?.models.find((m) => m.id === s?.model);
  const change = async (c: ChangeSettingsRequest) => {
    setChanging(true);
    setError(null);
    try {
      await props.onChange(c);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setChanging(false);
    }
  };
  const labelFrom = props.unread ? "reading" : props.from;
  const label = (!s && labelFrom === "read" && props.none) || chipLabel(s, options, labelFrom);
  const says = readsSay({ shown: s !== null, options, list: props.list, from: props.from, now });

  return (
    <span className="chipwrap" ref={wrap}>
      {props.notice && (
        <span className="chipnote warn small" role="status" data-testid="fallback-notice">
          {props.notice}
        </span>
      )}
      {!props.notice && props.pending && s && (
        <span className="chipnote small muted" data-testid="chip-pending">
          다음 메시지부터
        </span>
      )}
      <button
        type="button"
        id="runtime-chip"
        className="rtchip"
        disabled={props.locked}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`런타임·모델: ${!s && labelFrom === "failed" ? "기본값을 " : ""}${label}`}
        onClick={() => {
          setNow(Date.now());
          setOpen((o) => !o);
        }}
      >
        <span className={`dot ${dotClass(s?.runtime)}`} />
        <span className={`rt-name${!s && labelFrom === "reading" ? " reading" : ""}`}>{label}</span>
      </button>
      {open && (
        <div className="pop open small" role="dialog" aria-label="런타임·모델 선택" tabIndex={-1} ref={pop}>
          <div role="status">
            {says === "reading" && <p className="muted">불러오는 중…</p>}
            {(says === "no list" || says === "no defaults") && (
              <p>
                {says === "no list" ? "런타임 목록을" : "기본값을"} 불러오지 못했어요.{" "}
                <button
                  type="button"
                  className="small"
                  onClick={() => {
                    // The button goes while they are read: the keyboard stays in the popover.
                    pop.current?.focus();
                    props.onReadAgain();
                  }}
                >
                  다시 시도
                </button>
              </p>
            )}
          </div>
          {!options?.length ? (
            // An empty list counts once it is known to be so now.
            says === "nothing to pick" && <p>쓸 수 있는 런타임이 없어요 — 관리자에게 문의하세요.</p>
          ) : (
            <>
              <fieldset className="chipfield" disabled={busy}>
                <legend>런타임</legend>
                {options.map((o) => {
                  const lim = runtimeLimit(o, now);
                  const here = s?.runtime === o.runtime;
                  return (
                    <label key={o.runtime} className="row">
                      <input
                        type="radio"
                        name="chip-runtime"
                        checked={here}
                        disabled={lim.blocked && !here}
                        onChange={() =>
                          void change(
                            lim.viaShared ? { runtime: o.runtime, useShared: true } : { runtime: o.runtime },
                          )
                        }
                      />
                      <span className={`dot ${dotClass(o.runtime)}`} />
                      {RUNTIME_NAME[o.runtime] ?? o.runtime}
                      {lim.blocked && lim.until !== null && (
                        <span className="badge warn" data-testid="chip-limited">
                          한도 · {untilText(lim.until)}까지
                        </span>
                      )}
                    </label>
                  );
                })}
              </fieldset>
              {s && !option && (
                <p className="warn">지금 이 런타임은 쓸 수 없어요 — 다른 런타임을 고르세요.</p>
              )}
              {option && model && modelLimit(option, model.id, now).blocked && (
                <p className="warn" data-testid="chip-model-limited">
                  지금 이 모델은 사용 한도에 걸렸어요
                  {modelLimit(option, model.id, now).until !== null
                    ? ` (${untilText(modelLimit(option, model.id, now).until!)} 이후 다시 쓸 수 있어요)`
                    : ""}{" "}
                  — 다른 모델이나 런타임을 고르세요.
                </p>
              )}
              {option && (
                <label className="chipfield">
                  모델
                  <select
                    aria-label="모델"
                    disabled={busy}
                    value={model ? model.id : ""}
                    onChange={(e) =>
                      void change(
                        modelLimit(option, e.target.value, now).viaShared
                          ? { model: e.target.value, useShared: true }
                          : { model: e.target.value },
                      )
                    }
                  >
                    {/* No model yet: a runtime picked before anything was known, being computed (#312). */}
                    {!model && (
                      <option value="">{s?.model ? "(지금은 쓸 수 없는 모델)" : "불러오는 중…"}</option>
                    )}
                    {option.models.map((m) => {
                      const lim = modelLimit(option, m.id, now);
                      return (
                        <option key={m.id} value={m.id} disabled={lim.blocked && m.id !== model?.id}>
                          {m.label}
                          {lim.blocked && lim.until !== null ? ` (한도 · ${untilText(lim.until)}까지)` : ""}
                        </option>
                      );
                    })}
                  </select>
                </label>
              )}
              {model && model.efforts.length > 0 && (
                <label className="chipfield">
                  추론 강도
                  <select
                    aria-label="추론 강도"
                    disabled={busy}
                    value={s?.effort ?? ""}
                    onChange={(e) => void change({ effort: e.target.value })}
                  >
                    {!s?.effort || !model.efforts.includes(s.effort) ? <option value="">-</option> : null}
                    {model.efforts.map((x) => (
                      <option key={x} value={x}>
                        {x}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {canChooseShared(option) && (
                <label className="row chipfield">
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={s?.useShared ?? false}
                    onChange={(e) => void change({ useShared: e.target.checked })}
                  />
                  공용으로 쓰기
                </label>
              )}
              <p className="muted">
                {props.note ?? "이 대화에만 적용되고, 다음 메시지부터 바뀌어요. 기본값은 설정에서 바꿔요."}
              </p>
            </>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </span>
  );
}
