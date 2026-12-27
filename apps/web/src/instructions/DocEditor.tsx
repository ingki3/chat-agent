import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  docSize,
  lineDiff,
  MEMORY_DOC_FILE,
  normalizeDoc,
  VERSION_AUTHOR_LABEL,
  type InstructionDoc,
} from "@agentlee/shared";
import { errorText, type DocApi } from "../api.js";
import { rereadQuery } from "../chat/reread.js";
import { RichText } from "../chat/RichText.js";
import { isClosed, usePart } from "../closed.js";
import { useHoldReload } from "../outer-login.js";

const time = (ms: number) =>
  new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "short", timeZone: "Asia/Seoul" }).format(
    ms,
  );
const num = (n: number) => n.toLocaleString("ko-KR");

/** Lines as the server compares them (list documents: one item per line, the `- ` marker kept as written). */
const linesOf = (s: string) => normalizeDoc(s).split("\n");

/**
 * One 내 지침 document (#144): the editor with its character and byte counter (both caps, spec §1), a preview, and
 * the version list with 차이 보기 and 되돌리기 (a new version with the chosen one's content). `doc.editable` false: a
 * read-only view (AGENT for a user). `queryKey`: refreshed after a save or a restore.
 */
export function DocEditor({
  doc,
  api,
  queryKey,
  hint,
}: {
  doc: InstructionDoc;
  api: DocApi;
  queryKey: readonly unknown[];
  hint?: string;
}) {
  const qc = useQueryClient();
  const [text, setText] = useState(doc.content);
  const [base, setBase] = useState(doc.version);
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  // What is stored, as last confirmed: by a save's or a restore's answer, else by a read that brings something new. The
  // one thing the text is held against (#570).
  const [stored, setStored] = useState({ content: doc.content, version: doc.version });
  // A newer version from elsewhere (a restore, another tab) replaces the text only while it is not being edited; an
  // edit in progress keeps its base, so saving it is refused (409) instead of overwriting the newer one. Read to be the
  // very text typed (a save whose answer was lost was stored after all): gone on with from that version.
  const [loaded, setLoaded] = useState(stored);
  if (loaded.content !== doc.content || loaded.version !== doc.version) {
    if (text === stored.content || text === doc.content) {
      setText(doc.content);
      setBase(doc.version);
    }
    setLoaded({ content: doc.content, version: doc.version });
    setStored({ content: doc.content, version: doc.version });
  }
  const size = docSize(text);
  const over = doc.limit !== null && (size.chars > doc.limit.chars || size.bytes > doc.limit.bytes);
  const done = (answer: InstructionDoc, what: string) => {
    // (One of elsewhere, newer than this answer, may have been read before it.)
    const d = doc.version > answer.version ? doc : answer;
    // The document is read again after this: `loaded` stays the old one until it is.
    setStored({ content: d.content, version: d.version });
    setText(d.content);
    setBase(d.version);
    setMessage({ ok: true, text: what });
    void rereadQuery(qc, queryKey, true);
  };
  const failed = (e: unknown) => {
    setMessage({ ok: false, text: errorText(e) });
    if (isClosed(e)) void qc.invalidateQueries({ queryKey, exact: true });
  };
  const save = useMutation({
    mutationFn: () => api.save(text, base),
    onMutate: () => setMessage(undefined),
    onSuccess: (d) => done(d, "저장했어요. 다음 메시지부터 새 대화 세션에 적용돼요."),
    onError: failed,
  });
  const restore = useMutation({
    mutationFn: (v: number) => api.restore(v, base),
    onSuccess: (d) => done(d, "되돌렸어요. 고른 버전의 내용으로 새 버전을 만들었어요."),
    onError: failed,
  });
  // Locked while its answer is on its way: that answer takes the text's place.
  const busy = save.isPending || restore.isPending;
  const changed = text !== stored.content;
  useHoldReload(changed);
  const label = doc.ref ?? doc.kind;
  return (
    <div className="doc-editor" data-testid={`doc-${label}`}>
      {hint && <p className="muted small">{hint}</p>}
      {doc.source === "default" && (
        <p className="notice info small" data-testid="doc-default">
          관리자가 정한 기본값이에요. 고쳐서 저장하면 내 것으로 바뀌어요.
        </p>
      )}
      {doc.editable ? (
        <>
          <div className="segmented" role="radiogroup" aria-label="보기">
            {(
              [
                ["edit", "편집"],
                ["preview", "미리보기"],
              ] as const
            ).map(([v, l]) => (
              <label key={v} className={mode === v ? "on" : ""}>
                <input
                  type="radio"
                  name={`doc-mode-${label}`}
                  checked={mode === v}
                  onChange={() => setMode(v)}
                />
                {l}
              </label>
            ))}
          </div>
          {mode === "edit" ? (
            <textarea
              className="doc-text"
              aria-label={`${MEMORY_DOC_FILE[doc.kind]} 내용`}
              value={text}
              rows={14}
              readOnly={busy}
              aria-busy={busy}
              onChange={(e) => {
                setText(e.target.value);
                setMessage(undefined);
              }}
            />
          ) : (
            <div className="doc-preview" data-testid="doc-preview">
              <RichText text={text || "_(비어 있어요)_"} />
            </div>
          )}
          <div className="doc-bar">
            {doc.limit && (
              <span className={`small ${over ? "error" : "muted"}`} data-testid="doc-counter">
                글자 {num(size.chars)} / {num(doc.limit.chars)} · 바이트 {num(size.bytes)} /{" "}
                {num(doc.limit.bytes)}
              </span>
            )}
            <span className="spacer" />
            <button
              type="button"
              disabled={(!changed && base === stored.version) || busy}
              onClick={() => {
                setText(stored.content);
                setBase(stored.version);
                setMessage(undefined);
              }}
            >
              취소
            </button>
            <button
              type="button"
              className="primary"
              disabled={over || busy || (!changed && base === stored.version)}
              onClick={() => save.mutate()}
            >
              저장
            </button>
          </div>
          {message && (
            <p className={`small ${message.ok ? "muted" : "error"}`} role={message.ok ? "status" : "alert"}>
              {message.text}
            </p>
          )}
        </>
      ) : (
        <div className="doc-preview" data-testid="doc-readonly">
          <RichText text={doc.content || "_(비어 있어요)_"} />
        </div>
      )}
      {doc.editable && (
        <Versions
          api={api}
          queryKey={[...queryKey, "versions", doc.kind, doc.ref]}
          stored={stored}
          busy={busy}
          onRestore={(v) => restore.mutateAsync(v)}
        />
      )}
    </div>
  );
}

function Versions({
  api,
  queryKey,
  stored,
  busy,
  onRestore,
}: {
  api: DocApi;
  queryKey: readonly unknown[];
  stored: { content: string; version: number };
  busy: boolean;
  onRestore: (version: number) => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<number>();
  const qc = useQueryClient();
  // Kept no longer than they are shown: gone with the document. One list whichever version is stored, read again when
  // that changes, so that a read that fails leaves the one before. A read still on its way then, the first one too, is
  // from before it: not taken.
  const list = usePart({ queryKey, queryFn: api.versions, enabled: open, gcTime: 0 });
  const readAgain = useEffectEvent(() => void rereadQuery(qc, queryKey, true));
  useEffect(() => readAgain(), [stored.version]);
  const detail = usePart({
    queryKey: [...queryKey, "v", chosen],
    queryFn: () => api.version(chosen!),
    enabled: chosen !== undefined,
    gcTime: 0,
  });
  const diff = useMemo(
    () => (detail.data ? lineDiff(linesOf(stored.content), linesOf(detail.data.content)) : []),
    [detail.data, stored.content],
  );
  return (
    <details
      className="doc-versions"
      open={open}
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary>버전 ({stored.version})</summary>
      {list.isError && <p className="error small">{errorText(list.error)}</p>}
      {list.note}
      {list.data && list.data.length === 0 && <p className="muted small">아직 저장한 버전이 없어요.</p>}
      <ul className="version-list">
        {list.data?.map((v) => (
          <li key={v.version} className={chosen === v.version ? "on" : ""}>
            <button type="button" className="link" onClick={() => setChosen(v.version)}>
              v{v.version}
            </button>
            <span className="small muted">
              {" "}
              {time(v.createdAt)} · {VERSION_AUTHOR_LABEL[v.author]}
              {v.restoredFrom !== null ? ` · v${v.restoredFrom}에서 되돌림` : ""} · {num(v.chars)}자
            </span>
            {v.version === stored.version && <span className="small"> (지금)</span>}
          </li>
        ))}
      </ul>
      {chosen !== undefined && detail.isError && <p className="error small">{errorText(detail.error)}</p>}
      {detail.note}
      {chosen !== undefined && detail.data && (
        <div className="version-diff" data-testid="version-diff">
          <p className="small muted">지금 내용 → v{chosen} (빨강: 빠짐, 초록: 생김)</p>
          <pre className="diff">
            {diff.map((d, i) => (
              <span key={i} className={`diff-${d.op}`}>
                {d.op === "add" ? "+ " : d.op === "del" ? "− " : "  "}
                {d.text}
                {"\n"}
              </span>
            ))}
          </pre>
          <button
            type="button"
            disabled={chosen === stored.version || busy}
            onClick={() =>
              void onRestore(chosen).then(
                () => setChosen(undefined),
                () => {},
              )
            }
          >
            v{chosen}으로 되돌리기
          </button>
        </div>
      )}
    </details>
  );
}
