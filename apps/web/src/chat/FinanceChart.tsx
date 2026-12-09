import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import { ARTIFACT_REDACTED_NOTICE, artifactRawPath, type PublicPart } from "@agentlee/shared";
import { artifacts } from "../api.js";
import { cardLink, type ArtifactFrom } from "../artifacts/ArtifactCard.js";
import { ARTIFACT_SANDBOX, artifactErrorText, artifactKey } from "../artifacts/viewer.js";
import { useWidth } from "./visual/VisualBlock.js";
import { chartFrameHeight, chartOf } from "./finance-chart.js";

type ChartRef = NonNullable<Extract<PublicPart, { type: "table" }>["chart"]>;

/**
 * A finance table part with its chart (#306): the chart `finance_chart` made from the same numbers, drawn above —
 * "표로 보기" shows the table instead, "크게 보기" opens the chart's page. The chart is that exact version's
 * server-drawn page in the sandboxed frame (the same page as the artifact's original, its public link and PDF:
 * tooltips, 기준 and 확대 switches, sources under it). The answer holds only the ids; the version is read through the
 * artifact routes — the viewer's access and the secrets known now — and anything else (no access, a lost share, a
 * masked version) leaves a notice in its place, the table still there.
 */
export function FinanceTable({ chart, table }: { chart: ChartRef; table: React.ReactNode }) {
  const [view, setView] = useState<"chart" | "table">("chart");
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
          <Link
            className="fin-chart-open"
            data-testid="finance-chart-open"
            to={cardLink(chart.artifactId, chart.version)}
            state={{ from: pathname } satisfies ArtifactFrom}
          >
            크게 보기
          </Link>
        </span>
      </div>
      {view === "chart" ? <ChartFrame id={chart.artifactId} version={chart.version} /> : table}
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

function ChartFrame({ id, version }: { id: string; version: number }) {
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  // The same queries as the card and the artifact page (cached together; a lost share drops them all).
  const detail = useQuery({ queryKey: artifactKey(id), queryFn: () => artifacts.get(id), retry: false });
  const info = detail.data?.versions.find((v) => v.version === version);
  const readable = detail.data?.kind === "chart" && !!info && !info.redacted;
  const content = useQuery({
    queryKey: [...artifactKey(id), "v", version],
    queryFn: () => artifacts.version(id, version),
    retry: false,
    enabled: readable,
  });
  const spec = useMemo(() => (content.data ? chartOf(content.data.content) : undefined), [content.data]);
  let body: React.ReactNode;
  if (detail.error) body = <Off>{artifactErrorText(detail.error)}</Off>;
  else if (!detail.data) body = <p className="muted small fin-chart-off">차트를 불러오는 중…</p>;
  else if (info?.redacted) body = <Off>{ARTIFACT_REDACTED_NOTICE}</Off>;
  else if (!readable) body = <Off>이 차트를 볼 수 없어요.</Off>;
  else if (content.error) body = <Off>{artifactErrorText(content.error)}</Off>;
  else if (!content.data) body = <p className="muted small fin-chart-off">차트를 불러오는 중…</p>;
  else if (!spec) body = <Off>차트를 그리지 못했어요.</Off>;
  else
    body = (
      <iframe
        // A new frame per version: nothing of one version's document carries over to another.
        key={`${id}:${version}`}
        className="fin-chart-frame"
        title={info?.title ?? "차트"}
        src={artifactRawPath(id, version)}
        sandbox={ARTIFACT_SANDBOX}
        referrerPolicy="no-referrer"
        loading="lazy"
        style={{ height: `${chartFrameHeight(spec, width)}px` }}
        data-testid="finance-chart"
        data-kind={spec.type}
        data-version={version}
      />
    );
  return (
    <div ref={box} className="fin-chart-body">
      {body}
    </div>
  );
}
