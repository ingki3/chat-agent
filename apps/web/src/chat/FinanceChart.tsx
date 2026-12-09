import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import { ARTIFACT_REDACTED_NOTICE, type PublicPart } from "@agentlee/shared";
import { artifacts } from "../api.js";
import { artifactLink, type ArtifactFrom } from "../artifacts/ArtifactCard.js";
import { ARTIFACT_SANDBOX, artifactErrorText, artifactKey } from "../artifacts/viewer.js";
import { useWidth } from "./visual/VisualBlock.js";
import { chartFrameHeight, chartFrameSrc, chartOf, isChartReady } from "./finance-chart.js";

type ChartRef = NonNullable<Extract<PublicPart, { type: "table" }>["chart"]>;

/** How long a loaded frame may take to say it is a chart page before it counts as refused. */
const READY_GRACE_MS = 2000;

/**
 * A finance table part with its chart (#306): the chart `finance_chart` made from the same numbers, drawn above —
 * "표로 보기" shows the table instead, "크게 보기" opens the chart's page at the answer's own version (`?v=`, pinned:
 * a later edit never stands in for it). The chart is that exact version's server-drawn page in the sandboxed frame
 * (the same page as the artifact's original, its public link and PDF: tooltips, 기준 and 확대 switches, sources under
 * it). The answer holds only the ids; the version is read through the artifact routes — the viewer's access and the
 * secrets known now — and anything else (no access, a lost share, a masked version, an original refused when the
 * frame loads it) leaves a notice in its place, the table still there and no way to another version.
 */
export function FinanceTable({ chart, table }: { chart: ChartRef; table: React.ReactNode }) {
  const [view, setView] = useState<"chart" | "table">("chart");
  // Whether the chart was last seen on screen: only then does "크게 보기" lead to it.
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
            onClick={() => setView(view === "table" ? "chart" : "table")}
          >
            {view === "table" ? "차트 보기" : "표로 보기"}
          </button>
          {shown && (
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
        table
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
  // The same detail query as the card and the artifact page (cached together; a lost share drops them all). Read
  // again on focus: a rescrub since changes the version's hash, and with it the frame.
  const detail = useQuery({ queryKey: artifactKey(id), queryFn: () => artifacts.get(id), retry: false });
  const info = detail.data?.versions.find((v) => v.version === version);
  const readable = detail.data?.kind === "chart" && !!info && !info.redacted;
  const hash = info?.contentHash ?? "";
  const content = useQuery({
    queryKey: [...artifactKey(id), "v", version, hash],
    queryFn: () => artifacts.version(id, version),
    retry: false,
    enabled: readable,
  });
  const spec = useMemo(() => (content.data ? chartOf(content.data.content) : undefined), [content.data]);
  const ok = readable && !content.error && !!spec;
  useEffect(() => {
    if (!ok) onShown(false);
  }, [ok, onShown]);
  let body: React.ReactNode;
  if (detail.error) body = <Off>{artifactErrorText(detail.error)}</Off>;
  else if (!detail.data) body = <p className="muted small fin-chart-off">차트를 불러오는 중…</p>;
  else if (info?.redacted) body = <Off>{ARTIFACT_REDACTED_NOTICE}</Off>;
  else if (!readable) body = <Off>이 차트를 볼 수 없어요.</Off>;
  else if (content.error) body = <Off>{artifactErrorText(content.error)}</Off>;
  else if (!content.data) body = <p className="muted small fin-chart-off">차트를 불러오는 중…</p>;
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
        onShown={onShown}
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
 * The sandboxed frame of one checked version. Hidden until its page says it is the chart page
 * (`ARTIFACT_CHART_READY_MESSAGE`, from this frame only): a refused original (403, 404, 409 — e.g. a rescrub between
 * the check and the load) never says so and becomes the notice, never its error text.
 */
function Frame({
  src,
  title,
  height,
  kind,
  version,
  onShown,
}: {
  src: string;
  title: string;
  height: number;
  kind: string;
  version: number;
  onShown: (shown: boolean) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== null && e.source === frame.current?.contentWindow && isChartReady(e.data))
        setState((s) => (s === "loading" ? "ready" : s));
    };
    window.addEventListener("message", on);
    return () => {
      window.removeEventListener("message", on);
      clearTimeout(timer.current);
    };
  }, []);
  useEffect(() => onShown(state === "ready"), [state, onShown]);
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
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setState((s) => (s === "ready" ? s : "failed")), READY_GRACE_MS);
      }}
      style={{ height: `${height}px`, visibility: state === "ready" ? "visible" : "hidden" }}
      data-testid="finance-chart"
      data-state={state}
      data-kind={kind}
      data-version={version}
    />
  );
}
