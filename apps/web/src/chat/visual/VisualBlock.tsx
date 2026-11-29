import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  CALLOUT_ICON,
  CALLOUT_TITLE,
  CITATION_MISSING_MARK,
  UNCLOSED_REASON,
  VISUAL_NAME,
  cellText,
  chartLayout,
  chartPaints,
  chartTable,
  csvText,
  formatNumber,
  parseVisualBlock,
  svgMarkup,
  visualFailText,
  type CalloutType,
  type ChartLayout,
  type CompareBlock,
  type InlineChart,
  type Paint,
  type StatsBlock,
  type StepsBlock,
  type TimelineBlock,
  type VisualLang,
  type VzArea,
  type VzShape,
} from "@agentlee/shared";
import { CopyButton } from "../CopyButton.js";
import { useDark } from "./dark.js";
import { fileBase, saveBlob, savePng } from "./save.js";
import "./visual.css";

/**
 * Charts and cards in an answer (#265): a ```chart / stats / steps / compare / timeline block, drawn by the app from
 * its JSON (no script of the model runs — the spec is data, validated by `parseVisualBlock`, and every text is a React
 * text node). While the reply streams an unfinished block shows a placeholder; a finished block that is not valid (or
 * never closed) stays a code block with the reason. A chart is React SVG from the shared layout (the same as the
 * server's pages and the saved file), with a tooltip on hover, "표로 보기" and SVG / PNG / CSV downloads.
 */

/** A citation mark on the drawing (#202, R2): the outer wrapper is the target, whatever the view inside. */
export type VisualMark = { className?: string; target?: string };

type MarkAttrs = {
  className?: string;
  "data-cite-missing"?: string;
  "data-testid"?: string;
  tabIndex?: number;
};
function markProps(mark: VisualMark | undefined): MarkAttrs {
  if (!mark?.className?.includes("cite-missing-block")) return {};
  return {
    className: "cite-missing-block",
    ...(mark.target
      ? { "data-cite-missing": mark.target, "data-testid": "citation-missing", tabIndex: -1 }
      : {}),
  };
}

const Badge = () => (
  <span
    className="cite-missing-badge vz-badge"
    role="img"
    aria-label={CITATION_MISSING_MARK}
    title={CITATION_MISSING_MARK}
  >
    ⚠️
  </span>
);

export function VisualFence({
  lang,
  source,
  closed,
  live,
  code,
  mark,
}: {
  lang: VisualLang;
  source: string;
  closed: boolean;
  /** The block is the end of a reply still being written. */
  live: boolean;
  code: ReactNode;
  mark?: VisualMark | undefined;
}) {
  const parsed = useMemo(() => (closed ? parseVisualBlock(lang, source) : null), [closed, lang, source]);
  const m = markProps(mark);
  if (!closed && live)
    return (
      <div className="vz vz-pending" data-testid="visual" data-kind={lang} data-state="pending" role="status">
        <span className="vz-pending-dot" aria-hidden="true" />
        {VISUAL_NAME[lang]} 준비 중…
      </div>
    );
  const reason = !parsed ? UNCLOSED_REASON : parsed.ok ? null : parsed.reason;
  if (reason !== null || !parsed?.ok)
    return (
      <div
        {...m}
        className={`codeblk vz-failed ${m.className ?? ""}`.trim()}
        data-testid={m["data-testid"] ?? "visual"}
        data-visual-state="error"
        data-kind={lang}
      >
        <div className="ch">
          <span>{lang}</span>
          <CopyButton text={source} label="코드 복사" />
        </div>
        <pre>{code}</pre>
        <div className="notice warn fx small vz-notice" role="status" data-testid="visual-notice">
          {visualFailText(lang, reason ?? "")}
          {m.className && mark?.target && <Badge />}
        </div>
      </div>
    );
  const block = parsed.block;
  const inner =
    block.lang === "chart" ? (
      <ChartView spec={block.spec} source={source} badge={!!mark?.target && !!m.className} />
    ) : block.lang === "stats" ? (
      <StatsView spec={block.spec} />
    ) : block.lang === "steps" ? (
      <StepsView spec={block.spec} />
    ) : block.lang === "compare" ? (
      <CompareView spec={block.spec} />
    ) : (
      <TimelineView spec={block.spec} />
    );
  return (
    <div
      {...m}
      className={`vz vz-${block.lang} ${m.className ?? ""}`.trim()}
      data-testid={m["data-testid"] ?? "visual"}
      data-visual-state="drawn"
      data-kind={block.lang}
      {...(block.lang === "chart" ? { "data-chart": block.spec.type } : {})}
    >
      {block.lang !== "chart" && m.className && mark?.target && <Badge />}
      {inner}
    </div>
  );
}

// ---- charts ----

const AREA_PROPS = { className: "vz-hit", fill: "transparent" } as const;

function Area({ a, ...rest }: { a: VzArea } & Record<string, unknown>) {
  if (a.k === "rect") return <rect x={a.x} y={a.y} width={a.w} height={a.h} {...AREA_PROPS} {...rest} />;
  if (a.k === "circle") return <circle cx={a.cx} cy={a.cy} r={a.r} {...AREA_PROPS} {...rest} />;
  return <path d={a.d} {...AREA_PROPS} {...rest} />;
}

function Shape({ s, paint }: { s: VzShape; paint: (p: Paint) => string }) {
  switch (s.k) {
    case "path":
      return (
        <path
          d={s.d}
          fill={s.fill ? paint(s.fill) : "none"}
          fillOpacity={s.fo}
          stroke={s.stroke ? paint(s.stroke) : undefined}
          strokeWidth={s.stroke ? s.sw : undefined}
          strokeLinejoin={s.stroke ? "round" : undefined}
          strokeLinecap={s.stroke ? "round" : undefined}
        />
      );
    case "line":
      return (
        <line
          x1={s.x1}
          y1={s.y1}
          x2={s.x2}
          y2={s.y2}
          stroke={paint(s.stroke)}
          strokeWidth={s.sw}
          shapeRendering="crispEdges"
        />
      );
    case "circle":
      return (
        <circle
          cx={s.cx}
          cy={s.cy}
          r={s.r}
          fill={paint(s.fill)}
          stroke={s.ring ? paint("panel") : undefined}
          strokeWidth={s.ring}
        />
      );
    case "text":
      return (
        <text
          x={s.x}
          y={s.y}
          fontSize={s.size}
          textAnchor={s.anchor}
          fontWeight={s.weight}
          fill={paint(s.fill)}
        >
          {s.t}
        </text>
      );
  }
}

/** The width the chart is laid out at: its column's, followed as it changes. */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(640);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const cw = Math.floor(el.clientWidth);
      if (cw > 0) setW(cw);
    };
    read();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

/**
 * Where a tooltip of `size` goes for a point at `at` (#265 review 7: eight series at 360px ran past the card's bottom):
 * inside the drawing whatever it holds — above the point when there is room, else below it when there is, else
 * wherever it fits; a tooltip taller than the drawing scrolls inside its own box (`maxH`).
 */
export function tipPlacement(
  at: { x: number; y: number },
  size: { w: number; h: number },
  layout: { width: number; height: number },
): { left: number; top: number; maxH: number } {
  const maxH = Math.max(40, layout.height - 4);
  const h = Math.min(size.h, maxH);
  const left = Math.max(4, Math.min(layout.width - size.w - 4, at.x - size.w / 2));
  const above = at.y - h - 10;
  const below = at.y + 14;
  const top =
    above >= 2
      ? above
      : below + h <= layout.height - 2
        ? below
        : Math.max(2, Math.min(layout.height - h - 2, above));
  return { left, top, maxH };
}

function ChartSvg({ layout, paint }: { layout: ChartLayout; paint: (p: Paint) => string }) {
  const [hover, setHover] = useState<number | null>(null);
  const hit = hover === null ? null : layout.hits[hover];
  // Tooltip placement: above the point, kept inside the drawing.
  const tipRef = useRef<HTMLDivElement>(null);
  const [tipSize, setTipSize] = useState({ w: 160, h: 60 });
  useLayoutEffect(() => {
    const el = tipRef.current;
    if (el) setTipSize({ w: el.offsetWidth, h: el.offsetHeight });
  }, [hover]);
  const { left, top, maxH } = hit
    ? tipPlacement(hit.at, tipSize, layout)
    : { left: 0, top: 0, maxH: layout.height - 4 };
  // A touch shows the value until another touch: a touch pointer "leaves" as soon as the finger lifts, so only a
  // touch somewhere else on the page closes it.
  const plot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (hover === null) return;
    const away = (e: PointerEvent) => {
      if (!plot.current?.contains(e.target as Node)) setHover(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [hover]);
  return (
    <div
      ref={plot}
      className="vz-plot"
      style={{ width: layout.width, height: layout.height }}
      onPointerLeave={(e) => e.pointerType !== "touch" && setHover(null)}
    >
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label={layout.label}
        data-testid="chart-svg"
        className="vz-svg"
      >
        {hit?.band && (
          <rect
            x={hit.band.x}
            y={hit.band.y}
            width={hit.band.w}
            height={hit.band.h}
            rx={4}
            fill={paint("hover")}
            opacity={0.7}
            data-testid="chart-band"
          />
        )}
        {layout.shapes.map((s, i) => (
          <Shape key={i} s={s} paint={paint} />
        ))}
        {hit?.guide && (
          <line
            x1={hit.guide.x1}
            y1={hit.guide.y1}
            x2={hit.guide.x2}
            y2={hit.guide.y2}
            stroke={paint("muted")}
            strokeWidth={1}
            shapeRendering="crispEdges"
            pointerEvents="none"
          />
        )}
        <g aria-hidden="true">
          {layout.hits.map((h, i) => (
            <Area
              key={i}
              a={h.area}
              data-testid="chart-hit"
              onPointerEnter={() => setHover(i)}
              onPointerDown={() => setHover(i)}
            />
          ))}
        </g>
      </svg>
      {hit && (
        <div
          ref={tipRef}
          className="vz-tip"
          role="tooltip"
          data-testid="chart-tooltip"
          style={{ left, top, maxHeight: maxH, overflowY: "auto" }}
        >
          <div className="vz-tip-title">{hit.tip.title}</div>
          {hit.tip.rows.map((r, i) => (
            <div key={i} className="vz-tip-row">
              {r.paint ? (
                <span className="vz-key" style={{ background: paint(r.paint) }} aria-hidden="true" />
              ) : (
                <span className="vz-key none" />
              )}
              <span className="vz-tip-name">{r.name}</span>
              <span className="vz-tip-value">{r.value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ChartView({ spec, source, badge }: { spec: InlineChart; source: string; badge: boolean }) {
  const dark = useDark();
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const layout = useMemo(() => chartLayout(spec, width), [spec, width]);
  const paints = useMemo(() => chartPaints(dark), [dark]);
  const paint = (p: Paint) => paints[p] ?? "#888888";
  const table = useMemo(() => chartTable(spec), [spec]);
  const [view, setView] = useState<"chart" | "table" | "source">("chart");
  const [pngFailed, setPngFailed] = useState(false);
  const name = fileBase(spec.title, "chart");
  const fileSvg = () => svgMarkup(layout, paint, { background: paints.panel });
  const blobUrl = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (blobUrl.current) URL.revokeObjectURL(blobUrl.current);
    },
    [],
  );
  const toggle = (v: "table" | "source") => setView(view === v ? "chart" : v);
  return (
    <>
      <div className="vz-bar">
        <span className="vz-kind">
          {badge && <Badge />}
          차트
        </span>
        <span className="vz-tools">
          <button
            type="button"
            data-testid="chart-table-toggle"
            aria-pressed={view === "table"}
            onClick={() => toggle("table")}
          >
            {view === "table" ? "차트 보기" : "표로 보기"}
          </button>
          <button
            type="button"
            data-testid="chart-save-svg"
            onClick={() => saveBlob(new Blob([fileSvg()], { type: "image/svg+xml" }), `${name}.svg`)}
          >
            SVG 저장
          </button>
          <button
            type="button"
            data-testid="chart-save-png"
            onClick={() => {
              if (blobUrl.current) URL.revokeObjectURL(blobUrl.current);
              blobUrl.current = URL.createObjectURL(new Blob([fileSvg()], { type: "image/svg+xml" }));
              void savePng(blobUrl.current, layout, paints.panel, `${name}.png`).then((ok) =>
                setPngFailed(!ok),
              );
            }}
          >
            {pngFailed ? "PNG 저장 실패" : "PNG 저장"}
          </button>
          <button
            type="button"
            data-testid="chart-save-csv"
            onClick={() =>
              saveBlob(
                new Blob([csvText(table.columns, table.rows)], { type: "text/csv;charset=utf-8" }),
                `${name}.csv`,
              )
            }
          >
            CSV 저장
          </button>
          <button
            type="button"
            data-testid="chart-source-toggle"
            aria-pressed={view === "source"}
            onClick={() => toggle("source")}
          >
            {view === "source" ? "차트 보기" : "원본"}
          </button>
        </span>
      </div>
      <div ref={box} className="vz-body">
        {view === "chart" ? (
          <ChartSvg layout={layout} paint={paint} />
        ) : view === "table" ? (
          <div className="tablewrap vz-table" data-testid="chart-table">
            <table>
              <caption className="sr-only">{layout.label}</caption>
              <thead>
                <tr>
                  {table.columns.map((c, i) => (
                    <th key={i} scope="col" className={table.numeric[i] ? "num" : undefined}>
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((r, ri) => (
                  <tr key={ri}>
                    {r.map((v, ci) => (
                      <td key={ci} className={table.numeric[ci] ? "num" : undefined}>
                        {cellText(v)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="codeblk vz-source">
            <div className="ch">
              <span>chart</span>
              <CopyButton text={source} label="코드 복사" />
            </div>
            <pre>
              <code>{source}</code>
            </pre>
          </div>
        )}
      </div>
    </>
  );
}

// ---- cards ----

const CardTitle = ({ t }: { t: string | undefined }) => (t ? <div className="vz-title">{t}</div> : null);
const Foot = ({ source, note }: { source?: string | undefined; note?: string | undefined }) =>
  source || note ? (
    <div className="vz-foot">
      {source && <div>출처: {source}</div>}
      {note && <div>{note}</div>}
    </div>
  ) : null;

const TREND = { up: "▲", down: "▼", flat: "–" } as const;
const TREND_NAME = { up: "증가", down: "감소", flat: "변화 없음" } as const;

function StatsView({ spec }: { spec: StatsBlock }) {
  return (
    <>
      <CardTitle t={spec.title} />
      <dl className={`vz-stat-grid n${spec.items.length}`}>
        {spec.items.map((it, i) => (
          <div key={i} className="vz-stat">
            <dt>{it.label}</dt>
            <dd className="vz-stat-value">
              {typeof it.value === "number" ? formatNumber(it.value) : it.value}
              {it.unit && (
                <span className="vz-stat-unit">
                  {/^[%‰°\p{Script=Hangul}]/u.test(it.unit) ? "" : " "}
                  {it.unit}
                </span>
              )}
            </dd>
            {(it.delta || it.trend) && (
              <dd className={`vz-stat-delta tone-${it.tone ?? "neutral"}`}>
                {it.trend && (
                  <span aria-label={TREND_NAME[it.trend]} role="img">
                    {TREND[it.trend]}
                  </span>
                )}{" "}
                {it.delta}
              </dd>
            )}
            {it.note && <dd className="vz-stat-note">{it.note}</dd>}
          </div>
        ))}
      </dl>
      <Foot source={spec.source} note={spec.note} />
    </>
  );
}

function StepsView({ spec }: { spec: StepsBlock }) {
  return (
    <>
      <CardTitle t={spec.title} />
      <ol className="vz-step-list">
        {spec.steps.map((s, i) => (
          <li key={i}>
            <span className="vz-step-n" aria-hidden="true">
              {i + 1}
            </span>
            <div className="vz-step-body">
              <div className="vz-step-title">{s.title}</div>
              {s.detail && <div className="vz-step-detail">{s.detail}</div>}
            </div>
          </li>
        ))}
      </ol>
      <Foot note={spec.note} />
    </>
  );
}

function List({
  title,
  items,
  kind,
}: {
  title: string;
  items: string[] | undefined;
  kind: "pro" | "con" | "point";
}) {
  if (!items?.length) return null;
  return (
    <div className={`vz-list vz-${kind}`}>
      <div className="vz-list-title">{title}</div>
      <ul>
        {items.map((t, i) => (
          <li key={i}>{t}</li>
        ))}
      </ul>
    </div>
  );
}

function CompareView({ spec }: { spec: CompareBlock }) {
  return (
    <>
      <CardTitle t={spec.title} />
      <div className={`vz-compare-grid n${spec.columns.length}`}>
        {spec.columns.map((c, i) => (
          <section key={i} className="vz-col" aria-label={c.title}>
            <div className="vz-col-title">{c.title}</div>
            {c.summary && <p className="vz-col-summary">{c.summary}</p>}
            <List title="장점" items={c.pros} kind="pro" />
            <List title="단점" items={c.cons} kind="con" />
            <List title="특징" items={c.points} kind="point" />
            {c.note && <p className="vz-col-note">{c.note}</p>}
          </section>
        ))}
      </div>
      <Foot source={spec.source} note={spec.note} />
    </>
  );
}

function TimelineView({ spec }: { spec: TimelineBlock }) {
  return (
    <>
      <CardTitle t={spec.title} />
      <ol className="vz-tl-list">
        {spec.events.map((e, i) => (
          <li key={i}>
            <span className="vz-tl-dot" aria-hidden="true" />
            <time className="vz-tl-date">{e.date}</time>
            <div className="vz-tl-title">{e.title}</div>
            {e.detail && <div className="vz-tl-detail">{e.detail}</div>}
          </li>
        ))}
      </ol>
      <Foot source={spec.source} note={spec.note} />
    </>
  );
}

// ---- callouts ----

/** A callout box (`remarkCallouts`): its title (`CalloutTitle`), then the quote's content. */
export function Callout({
  type,
  children,
  rest,
}: {
  type: CalloutType;
  children: ReactNode;
  rest: Record<string, unknown>;
}) {
  return (
    <aside
      {...rest}
      className={`callout callout-${type}`}
      data-callout={type}
      data-testid="callout"
      role="note"
      aria-label={CALLOUT_TITLE[type]}
    >
      {children}
    </aside>
  );
}

/**
 * A callout's title: icon and word. It may be the target of a missing-citation mark (an older note's range of the
 * marker paragraph, #265 review) — its mark props and ⚠️ come through.
 */
export function CalloutTitle({
  type,
  children,
  rest,
}: {
  type: CalloutType;
  children: ReactNode;
  rest: Record<string, unknown>;
}) {
  const className = typeof rest.className === "string" ? rest.className : "callout-title";
  return (
    <div {...rest} className={className}>
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" className="callout-icon">
        <path d={CALLOUT_ICON[type]} />
      </svg>
      {children}
    </div>
  );
}
