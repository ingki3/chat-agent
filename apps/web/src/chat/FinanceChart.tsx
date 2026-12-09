import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import { ARTIFACT_REDACTED_NOTICE, SHARE_REVOKE_NOTICE, type PublicPart } from "@agentlee/shared";
import { artifacts } from "../api.js";
import { artifactLink, type ArtifactFrom } from "../artifacts/ArtifactCard.js";
import { ARTIFACT_SANDBOX, artifactErrorText, artifactKey, useAccessWatch } from "../artifacts/viewer.js";
import { useWidth } from "./visual/VisualBlock.js";
import { chartFrameHeight, chartFrameSrc, chartOf, isChartReady } from "./finance-chart.js";

type ChartRef = NonNullable<Extract<PublicPart, { type: "table" }>["chart"]>;

/** How long a loaded document may take to say it is a chart page before it counts as refused. */
const READY_GRACE_MS = 2000;

/**
 * A finance table part with its chart (#306): the chart `finance_chart` made from the same numbers, drawn above —
 * "표로 보기" shows the table instead, "크게 보기" opens the chart's page at the answer's own version (`?v=`, pinned:
 * a later edit never stands in for it). The chart is that exact version's server-drawn page in the sandboxed frame
 * (the same page as the artifact's original, its public link and PDF: tooltips, 기준 and 확대 switches, sources under
 * it). The answer holds only the ids; the version is read through the artifact routes — the viewer's access and the
 * secrets known now, checked again whenever the tab comes back and followed live for a shared viewer — and anything
 * else (no access, a lost share, a masked version, an original refused when the frame loads it) leaves a notice in
 * its place, the table still there and no way to another version.
 */
export function FinanceTable({ chart, table }: { chart: ChartRef; table: React.ReactNode }) {
  const [view, setView] = useState<"chart" | "table">("chart");
  // Whether the chart is on screen right now (this version, checked, its page loaded): only then does "크게 보기"
  // lead to it. Never a past success: the table view, a failed check or a revalidation clear it.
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

/** Reads the detail again whenever the tab is shown again (focus alone misses a tab switch without a focus). */
function useOnVisible(refetch: () => unknown) {
  const ref = useRef(refetch);
  useEffect(() => {
    ref.current = refetch;
  });
  useEffect(() => {
    const on = () => {
      if (document.visibilityState === "visible") void ref.current();
    };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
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
  const [lost, setLost] = useState(false);
  // The same detail query as the card and the artifact page (cached together; a lost share drops them all), but
  // never trusted from the cache: read again on every focus and tab return (staleTime 0, review #309 r2) — the frame
  // stays hidden until that check is done, so a page from before a rescrub or a narrowed share is never shown again.
  const detail = useQuery({
    queryKey: artifactKey(id),
    queryFn: () => artifacts.get(id),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: "always",
    enabled: !lost,
  });
  useOnVisible(() => !lost && detail.refetch());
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
  const checking = detail.isFetching || content.isFetching;
  const [loaded, setLoaded] = useState(false);
  // A shared viewer follows the access to this exact version live (#29, like the artifact page): a narrowed share
  // resets the queries (the frame goes until the check says otherwise), a revoked one drops it for good.
  useAccessWatch(id, { shown: loaded, version, lost, onLost: () => setLost(true) });
  const ok = readable && !content.isError && !!spec;
  useEffect(() => onShown(ok && !checking && loaded), [ok, checking, loaded, onShown]);
  useEffect(() => () => onShown(false), [onShown]);
  let body: React.ReactNode;
  if (lost) body = <Off>{`공유가 꺼졌거나 더 이상 나에게 공유되지 않아요. ${SHARE_REVOKE_NOTICE}`}</Off>;
  else if (detail.isError) body = <Off>{artifactErrorText(detail.error)}</Off>;
  else if (!detail.data) body = <p className="muted small fin-chart-off">차트를 불러오는 중…</p>;
  else if (info?.redacted) body = <Off>{ARTIFACT_REDACTED_NOTICE}</Off>;
  else if (!readable) body = <Off>이 차트를 볼 수 없어요.</Off>;
  else if (content.isError) body = <Off>{artifactErrorText(content.error)}</Off>;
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
        hidden={checking}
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
 * reload refused by the server (403, 404, 409) becomes the notice, never its error text — and while no check of the
 * version is running (`hidden`).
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
