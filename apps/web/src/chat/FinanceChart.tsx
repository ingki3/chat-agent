import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import { ARTIFACT_REDACTED_NOTICE, SHARE_REVOKE_NOTICE, TableData, type PublicPart } from "@agentlee/shared";
import { artifacts } from "../api.js";
import { onStreamOpen } from "../build-version.js";
import { artifactLink, type ArtifactFrom } from "../artifacts/ArtifactCard.js";
import { ARTIFACT_SANDBOX, artifactErrorText, artifactKey, useRevalidated } from "../artifacts/viewer.js";
import { useWidth } from "./visual/VisualBlock.js";
import { chartFrameHeight, chartFrameSrc, chartOf, isChartReady } from "./finance-chart.js";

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
 * secrets known now — again whenever the window or tab comes back, and nothing of it shows until that read is in;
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
 * "표로 보기" (#306 review): the table's own version read again now — through the artifact route, with the secrets
 * known now — and shown only once that read is in; never rows the answer was given before (a number masked since
 * would show again). A table the viewer may not read is a notice; a chart refused while the table is allowed still
 * shows the table.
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
  const q = useQuery({
    queryKey: [...artifactKey(id), "v", version, "rows"],
    queryFn: () => artifacts.version(id, version),
    retry: false,
    staleTime: 0,
    enabled: !!id && version > 0,
  });
  const confirmed = useRevalidated(q, !!id && version > 0);
  const data = useMemo(() => {
    if (!q.data) return undefined;
    try {
      const t = TableData.safeParse(JSON.parse(q.data.content));
      return t.success ? t.data : undefined;
    } catch {
      return undefined;
    }
  }, [q.data]);
  if (!id || version < 1) return <Off>표를 확인할 수 없어요.</Off>;
  if (q.isError) return <Off>{artifactErrorText(q.error)}</Off>;
  if (!confirmed) return <Checking what="표" />;
  if (!data) return <Off>표를 읽지 못했어요.</Off>;
  return renderTable({
    ...part,
    columns: data.columns.map((label, i) => ({ key: `c${i}`, label })),
    rows: data.rows.map((r) => Object.fromEntries(r.map((cell, i) => [`c${i}`, cell]))),
  });
}

// ---- one access watch per chart on screen, at most a few at a time --------------------------------------------

/**
 * A shared viewer follows the access to each chart's exact version live (#29, `/api/artifacts/:id/access?version=`,
 * like the artifact page). Bounded (#306 review): only charts on screen watch (one off screen cannot show anything —
 * it is read again when it comes back into view, and the stream checks the version as it opens), at most
 * `MAX_WATCHES` at a time, and never again for an artifact the stream said the viewer owns (that stream ends at once).
 * A chart over the cap is still read again on every window or tab return.
 */
const MAX_WATCHES = 3;
const owned = new Set<string>();
let active = 0;
/** Charts waiting for a free watch: tried again whenever one is given back. */
const waiting = new Set<() => void>();
const freed = () => {
  for (const fn of [...waiting]) fn();
};

/** Whether `el` is on screen (no IntersectionObserver: always). */
function useOnScreen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [on, setOn] = useState(() => typeof IntersectionObserver !== "function");
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((es) => setOn(es.some((e) => e.isIntersecting)));
    io.observe(el);
    return () => io.disconnect();
  }, [ref]);
  return on;
}

function useChartAccess(id: string, version: number, watch: boolean, onLost: () => void) {
  const qc = useQueryClient();
  const lostRef = useRef(onLost);
  useEffect(() => {
    lostRef.current = onLost;
  });
  useEffect(() => {
    if (!watch || owned.has(id) || typeof EventSource === "undefined") return;
    let es: EventSource | undefined;
    let held = false;
    const release = () => {
      if (!held) return;
      held = false;
      active--;
      freed();
    };
    const open = () => {
      if (es || held || owned.has(id) || active >= MAX_WATCHES) return;
      held = true;
      active++;
      waiting.delete(open);
      const s = new EventSource(`/api/artifacts/${encodeURIComponent(id)}/access?version=${version}`);
      es = s;
      s.addEventListener("open", onStreamOpen);
      let owner = false;
      let had = false;
      s.addEventListener("ready", () => {
        had = true;
      });
      s.addEventListener("owner", () => {
        owner = true;
        owned.add(id);
        s.close();
        release();
      });
      s.addEventListener("scope", () => {
        s.close();
        release();
        void qc.resetQueries({ queryKey: artifactKey(id) });
      });
      const gone = () => {
        s.close();
        release();
        lostRef.current();
        qc.removeQueries({ queryKey: artifactKey(id) });
      };
      s.addEventListener("revoked", gone);
      s.onerror = () => {
        if (had && !owner && s.readyState === EventSource.CLOSED) gone();
      };
    };
    waiting.add(open);
    open();
    return () => {
      waiting.delete(open);
      es?.close();
      release();
    };
  }, [watch, id, version, qc]);
}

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
  const visible = useOnScreen(box);
  const [lost, setLost] = useState(false);
  // The same detail query as the card and the artifact page (cached together; a lost share drops them all), but
  // never trusted from the cache: read again on mount, window focus and tab return, and nothing of the version shows
  // until that read is in (`confirmed` — also not while it is paused offline).
  const detail = useQuery({
    queryKey: artifactKey(id),
    queryFn: () => artifacts.get(id),
    retry: false,
    staleTime: 0,
    enabled: !lost,
  });
  const confirmed = useRevalidated(detail, !lost);
  useChartAccess(id, version, visible && !lost, () => setLost(true));
  // Coming back into view: read again (a stream that was not open then could not tell).
  const refetch = useRef(detail.refetch);
  useEffect(() => {
    refetch.current = detail.refetch;
  });
  useEffect(() => {
    if (visible && !lost) void refetch.current();
  }, [visible, lost]);
  const info = detail.data?.versions.find((v) => v.version === version);
  const readable = !lost && !detail.isError && detail.data?.kind === "chart" && !!info && !info.redacted;
  const hash = info?.contentHash ?? "";
  const content = useQuery({
    queryKey: [...artifactKey(id), "v", version, hash],
    queryFn: () => artifacts.version(id, version),
    retry: false,
    enabled: readable,
  });
  const spec = useMemo(() => (content.data ? chartOf(content.data.content) : undefined), [content.data]);
  const [loaded, setLoaded] = useState(false);
  const ok = readable && confirmed && !content.isError && !content.isFetching && !!spec;
  useEffect(() => onShown(ok && loaded), [ok, loaded, onShown]);
  useEffect(() => () => onShown(false), [onShown]);
  let body: React.ReactNode;
  if (lost) body = <Off>{`공유가 꺼졌거나 더 이상 나에게 공유되지 않아요. ${SHARE_REVOKE_NOTICE}`}</Off>;
  else if (detail.isError) body = <Off>{artifactErrorText(detail.error)}</Off>;
  else if (!detail.data) body = <Checking what="차트" />;
  else if (info?.redacted) body = <Off>{ARTIFACT_REDACTED_NOTICE}</Off>;
  else if (!readable) body = <Off>이 차트를 볼 수 없어요.</Off>;
  else if (content.isError) body = <Off>{artifactErrorText(content.error)}</Off>;
  else if (!content.data) body = <Checking what="차트" />;
  else if (!spec) body = <Off>차트를 그리지 못했어요.</Off>;
  else {
    const src = chartFrameSrc(id, version, hash);
    body = (
      <Frame
        // A new frame per version and content hash: a page shown before a rescrub never stays on screen.
        key={src}
        src={src}
        title={info?.title ?? "차트"}
        height={chartFrameHeight(spec, width)}
        kind={spec.type}
        version={version}
        hidden={!ok}
        onLoaded={setLoaded}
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
  onLoaded,
}: {
  src: string;
  title: string;
  height: number;
  kind: string;
  version: number;
  hidden: boolean;
  onLoaded: (loaded: boolean) => void;
}) {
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
