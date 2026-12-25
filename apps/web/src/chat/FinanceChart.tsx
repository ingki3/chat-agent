import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import {
  ARTIFACT_REDACTED_NOTICE,
  artifactRawPath,
  TableData,
  type ArtifactDetail,
  type ArtifactVersionContent,
  type FinanceChartSpec,
  type PublicPart,
} from "@agentlee/shared";
import { artifacts } from "../api.js";
import { artifactLink, type ArtifactFrom } from "../artifacts/ArtifactCard.js";
import { ARTIFACT_SANDBOX, artifactErrorText } from "../artifacts/viewer.js";
import { useGeneration, useRounds } from "../rounds.js";
import { useWidth } from "./visual/VisualBlock.js";
import { chartFrameHeight, chartOf, isChartReady } from "./finance-chart.js";

type TablePart = Extract<PublicPart, { type: "table" }>;
type ChartRef = NonNullable<TablePart["chart"]>;

/** How long a loaded document may take to say it is a chart page before it counts as refused. */
const READY_GRACE_MS = 2000;

/**
 * A finance table part with its chart (#306): the chart `finance_chart` made from the same numbers, drawn above —
 * "표로 보기" shows the table instead, "크게 보기" opens the chart's page at the answer's own version (`?v=`, pinned:
 * a later edit never stands in for it). The chart is that exact version's server-drawn page in the sandboxed frame
 * (the same page as the artifact's original, its public link and PDF: tooltips, 기준 and 확대 switches, sources under
 * it). The answer holds only the ids; each version is read through the artifact routes — the viewer's access and the
 * secrets known now — in confirmation rounds (`useRounds`): on mount, window focus, the tab shown again, back online,
 * the page's own re-read of the conversation (every 60 s and on focus — the same update contract as the answer's other
 * parts, #306 replan RX1) and scrolled back into view; nothing shows until that round's own request succeeded, and
 * anything refused (no access, a lost share, a masked version, an original refused when the frame loads it) leaves a
 * notice in its place and no way to another version.
 */
export function FinanceTable({
  part,
  chart,
  renderTable,
}: {
  part: TablePart;
  chart: ChartRef;
  renderTable: (t: TablePart) => React.ReactNode;
}) {
  const [view, setView] = useState<"chart" | "table">("chart");
  // Whether the chart is on screen right now (this version, read again since the screen came back, its page loaded):
  // only then does "크게 보기" lead to it. Never a past success.
  const [shown, setShown] = useState(false);
  const { pathname } = useLocation();
  return (
    <div className="vz fin-chart" data-testid="finance-chart-part">
      <div className="vz-bar">
        <span className="vz-kind">차트</span>
        <span className="vz-tools">
          <button
            type="button"
            data-testid="finance-chart-table-toggle"
            aria-pressed={view === "table"}
            onClick={() => {
              setShown(false);
              setView(view === "table" ? "chart" : "table");
            }}
          >
            {view === "table" ? "차트 보기" : "표로 보기"}
          </button>
          {shown && view === "chart" && (
            <Link
              className="fin-chart-open"
              data-testid="finance-chart-open"
              to={artifactLink(chart.artifactId, chart.version)}
              state={{ from: pathname } satisfies ArtifactFrom}
            >
              크게 보기
            </Link>
          )}
        </span>
      </div>
      {view === "chart" ? (
        <ChartFrame id={chart.artifactId} version={chart.version} onShown={setShown} />
      ) : (
        <ConfirmedTable part={part} renderTable={renderTable} />
      )}
    </div>
  );
}

function Off({ children }: { children: string }) {
  return (
    <p className="fin-chart-off muted small" role="note" data-testid="finance-chart-off">
      {children} 숫자는 "표로 보기"에서 볼 수 있어요.
    </p>
  );
}

const Checking = ({ what }: { what: string }) => (
  <p className="muted small fin-chart-off" data-testid="finance-chart-checking">
    {what}를 확인하는 중…
  </p>
);

/**
 * "표로 보기" (#306 review): the table's own version read again — through the artifact route, with the secrets known
 * now — in confirmation rounds like the chart's, and shown only while the current round's read is in; never rows the
 * answer was given before (a number masked since would show again). A table the viewer may not read any more is a
 * notice at the next round; a chart refused while the table is allowed still shows the table.
 */
function ConfirmedTable({
  part,
  renderTable,
}: {
  part: TablePart;
  renderTable: (t: TablePart) => React.ReactNode;
}) {
  const id = part.artifactId ?? "";
  const version = part.artifactVersion ?? 0;
  const box = useRef<HTMLDivElement>(null);
  const r = useRounds(() => artifacts.version(id, version), {
    enabled: !!id && version > 0,
    el: box,
    key: `${id}:${version}`,
  });
  const data = useMemo(() => {
    if (!r.data) return undefined;
    try {
      const t = TableData.safeParse(JSON.parse(r.data.content));
      return t.success ? t.data : undefined;
    } catch {
      return undefined;
    }
  }, [r.data]);
  let body: React.ReactNode;
  if (!id || version < 1) body = <Off>표를 확인할 수 없어요.</Off>;
  else if (r.error) body = <Off>{artifactErrorText(r.error)}</Off>;
  else if (!data) body = r.data ? <Off>표를 읽지 못했어요.</Off> : <Checking what="표" />;
  else
    // Kept mounted while a round checks the same version again — its sort and scroll stay — but hidden until that
    // round's own read is in (#306 review).
    body = (
      <>
        {!r.confirmed && <Checking what="표" />}
        <div
          style={r.confirmed ? undefined : { display: "none" }}
          data-state={r.confirmed ? "ready" : "checking"}
        >
          {renderTable({
            ...part,
            columns: data.columns.map((label, i) => ({ key: `c${i}`, label })),
            rows: data.rows.map((row) => Object.fromEntries(row.map((cell, i) => [`c${i}`, cell]))),
          })}
        </div>
      </>
    );
  return (
    <div ref={box} className="fin-chart-body" data-testid="finance-table-confirmed">
      {body}
    </div>
  );
}

/** One round's read of the chart: its detail (access, hash, masked or not) and, when readable, its content. */
type ChartRead = {
  detail: ArtifactDetail;
  content: ArtifactVersionContent | undefined;
};

function ChartFrame({
  id,
  version,
  onShown,
}: {
  id: string;
  version: number;
  onShown: (shown: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  // The content of a version is the same for the same hash: read again only when the hash changed.
  const contents = useRef(new Map<string, ArtifactVersionContent>());
  const r = useRounds<ChartRead>(
    async ({ current }) => {
      const detail = await artifacts.get(id);
      // The round ended meanwhile (replaced, or the chart gone): no read of the content for it.
      if (!current()) throw new DOMException("round over", "AbortError");
      const info = detail.versions.find((v) => v.version === version);
      if (detail.kind !== "chart" || !info || info.redacted) return { detail, content: undefined };
      let content = contents.current.get(info.contentHash);
      if (!content) {
        content = await artifacts.version(id, version);
        contents.current.set(info.contentHash, content);
      }
      return { detail, content };
    },
    { el: box, key: `${id}:${version}` },
  );
  const info = r.data?.detail.versions.find((v) => v.version === version);
  const hash = info?.contentHash ?? "";
  const content = r.data?.content;
  const spec: FinanceChartSpec | undefined = useMemo(
    () => (content ? chartOf(content.content) : undefined),
    [content],
  );
  const [loaded, setLoaded] = useState(false);
  // The round in which a refused frame's load **started**: no new try in that round; a newer round loads the
  // original again in a new frame at once (#306 review — access may be back).
  const [failedRound, setFailedRound] = useState<number | undefined>(undefined);
  // A refusal of a reload whose start is not known: the detail and the original are checked once more first.
  const [recheck, setRecheck] = useState(0);
  const ok = r.confirmed && !!spec;
  // A new frame whenever the version's content hash or title changes as confirmed (compared in memory; nothing of
  // them goes into the address — the original is `no-store`); none before the first confirmation.
  const generation = useGeneration(
    info ? `${id}:${version}\u0000${hash}\u0000${info.title}` : "",
    r.confirmed && !!info,
  );
  useEffect(() => onShown(ok && loaded), [ok, loaded, onShown]);
  useEffect(() => () => onShown(false), [onShown]);
  let body: React.ReactNode;
  if (r.error) body = <Off>{artifactErrorText(r.error)}</Off>;
  else if (!r.data) body = <Checking what="차트" />;
  else if (info?.redacted) body = <Off>{ARTIFACT_REDACTED_NOTICE}</Off>;
  else if (r.data.detail.kind !== "chart" || !info) body = <Off>이 차트를 볼 수 없어요.</Off>;
  else if (!spec) body = <Off>차트를 그리지 못했어요.</Off>;
  else if (failedRound === r.round) body = <Off>이 차트를 볼 수 없어요.</Off>;
  else if (!generation) body = <Checking what="차트" />;
  else {
    body = (
      <Frame
        // A new frame per version, confirmed content and title (a page shown before a rescrub never stays on screen),
        // and per refused try (a newer round loads it again).
        key={`${id}:${version}:${generation}:${failedRound ?? 0}:${recheck}`}
        src={artifactRawPath(id, version)}
        round={r.round}
        title={info.title}
        height={chartFrameHeight(spec, width)}
        kind={spec.type}
        version={version}
        hidden={!ok}
        onLoaded={setLoaded}
        onFailed={(at) => {
          if (at !== undefined) return setFailedRound(at);
          setRecheck((c) => c + 1);
          r.next("resume");
        }}
      />
    );
  }
  return (
    <div ref={box} className="fin-chart-body">
      {body}
    </div>
  );
}

/**
 * The sandboxed frame of one checked version. Shown only while its current document said it is the chart page
 * (`ARTIFACT_CHART_READY_MESSAGE`, from this frame only) — judged again for every document the frame loads, so a
 * reload refused by the server (403, 404, 409) becomes the notice, never its error text — and while the version is
 * confirmed (`hidden` otherwise: a check running, paused or not yet made since the screen came back).
 */
function Frame({
  src,
  title,
  height,
  kind,
  version,
  hidden,
  round,
  onLoaded,
  onFailed,
}: {
  src: string;
  /** The round this frame's load starts in: a refusal is that round's. */
  round: number;
  title: string;
  height: number;
  kind: string;
  version: number;
  hidden: boolean;
  onLoaded: (loaded: boolean) => void;
  onFailed: (round: number | undefined) => void;
}) {
  // The first load starts with the frame, in `round`. A later one (the document reloaded on its own) started at a
  // moment not known here: its refusal is reported without a round (checked again once before any notice).
  const [loadRound, setLoadRound] = useState<number | undefined>(round);
  const loads = useRef(0);
  const frame = useRef<HTMLIFrameElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The current document's ready message came before its load event (`said`), or its load event came first and the
  // message is awaited (`awaiting`) — each document on its own, never a past one's.
  const said = useRef(false);
  const awaiting = useRef(false);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source === null || e.source !== frame.current?.contentWindow || !isChartReady(e.data)) return;
      if (awaiting.current) {
        awaiting.current = false;
        clearTimeout(timer.current);
      } else said.current = true;
      setState((s) => (s === "failed" ? s : "ready"));
    };
    window.addEventListener("message", on);
    return () => {
      window.removeEventListener("message", on);
      clearTimeout(timer.current);
    };
  }, []);
  useEffect(() => {
    onLoaded(state === "ready");
    return () => onLoaded(false);
  }, [state, onLoaded]);
  const failedRef = useRef(onFailed);
  useEffect(() => {
    failedRef.current = onFailed;
  });
  useEffect(() => {
    if (state === "failed") failedRef.current(loadRound);
  }, [state, loadRound]);
  if (state === "failed") return <Off>이 차트를 볼 수 없어요.</Off>;
  return (
    <iframe
      ref={frame}
      className="fin-chart-frame"
      title={title}
      src={src}
      sandbox={ARTIFACT_SANDBOX}
      referrerPolicy="no-referrer"
      onLoad={() => {
        // Every document on its own: this one counts only if it said so itself.
        clearTimeout(timer.current);
        if (loads.current++ > 0) setLoadRound(undefined);
        if (said.current) {
          said.current = false;
          return;
        }
        awaiting.current = true;
        setState((s) => (s === "failed" ? s : "loading"));
        timer.current = setTimeout(() => {
          if (!awaiting.current) return;
          awaiting.current = false;
          setState("failed");
        }, READY_GRACE_MS);
      }}
      style={{
        height: `${height}px`,
        visibility: state === "ready" && !hidden ? "visible" : "hidden",
      }}
      data-testid="finance-chart"
      data-state={hidden && state === "ready" ? "checking" : state}
      data-kind={kind}
      data-version={version}
    />
  );
}
