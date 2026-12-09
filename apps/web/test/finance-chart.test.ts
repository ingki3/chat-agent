import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_REDACTED_NOTICE,
  type ArtifactDetail,
  type ChartSpec,
  type PublicPart,
} from "@agentlee/shared";
import { Parts } from "../src/chat/Parts.js";
import { autoShowRef, chartFrameHeight, chartOf, financeArtifactIds } from "../src/chat/finance-chart.js";
import { artifactKey } from "../src/artifacts/viewer.js";

/**
 * The finance chart in an answer (#306): the table part names the chart `finance_chart` made (ids only); the screen
 * shows that exact version's server-drawn page in the sandboxed frame above the table, and the run never leaves the
 * chat for these two artifacts.
 */

const SPEC: ChartSpec = {
  type: "candle",
  title: "NVDA 3개월 캔들 차트",
  unit: "USD",
  labels: ["2026-11-12", "2026-11-13"],
  series: [
    {
      name: "NVDA",
      values: [11, 10],
      ohlc: [
        [10, 12, 9, 11],
        [11, 11, 9, 10],
      ],
      volume: [5, 0],
    },
  ],
  sources: ["NVDA: Yahoo Finance · 2026-11-12 ~ 2026-11-13 16:00 ET 종가"],
};

const finance = (output: unknown): PublicPart[] => [
  { type: "text", text: "표와 차트를 만들게요. " },
  { type: "tool_call", id: "c1", name: "mcp__agentlee__finance_chart", input: {} },
  { type: "tool_result", callId: "c1", output },
  { type: "artifact_ref", artifactId: "T", version: 1 },
  { type: "artifact_ref", artifactId: "C", version: 1 },
];
const OUT = { table: { artifactId: "T", version: 1 }, chartArtifact: { artifactId: "C", version: 1 } };

describe("finance artifacts never open by themselves (#306 review P1)", () => {
  it("the table and chart a finance_chart result names are finance ones, from the first card on", () => {
    expect([...financeArtifactIds(finance(OUT))].sort()).toEqual(["C", "T"]);
    // The output as JSON text (a runtime that reports text), and the bare tool name.
    const text = finance(JSON.stringify(OUT)).map((p) =>
      p.type === "tool_call" ? { ...p, name: "finance_chart" } : p,
    );
    expect([...financeArtifactIds(text)].sort()).toEqual(["C", "T"]);
    expect(autoShowRef(finance(OUT))).toBeUndefined();
  });

  it("an ordinary artifact of the same run still opens by itself; one of another tool is never mistaken", () => {
    const parts: PublicPart[] = [
      ...finance(OUT),
      { type: "tool_call", id: "c2", name: "mcp__agentlee__artifact_create", input: {} },
      { type: "tool_result", callId: "c2", output: { table: { artifactId: "X" } } },
      { type: "artifact_ref", artifactId: "X", version: 1 },
    ];
    expect(autoShowRef(parts)).toEqual({ type: "artifact_ref", artifactId: "X", version: 1 });
    // Without any finance call: the first card, as before (#172).
    expect(autoShowRef(parts.slice(5))).toEqual({ type: "artifact_ref", artifactId: "X", version: 1 });
    // A failed finance call names nothing.
    const failed = finance(OUT).map((p) => (p.type === "tool_result" ? { ...p, isError: true } : p));
    expect(autoShowRef(failed)).toEqual({ type: "artifact_ref", artifactId: "T", version: 1 });
  });
});

describe("the chart above the finance table (#306)", () => {
  const table: PublicPart = {
    type: "table",
    columns: [{ key: "c0", label: "날짜" }],
    rows: [{ c0: "2026-11-13" }],
    artifactId: "T",
    artifactVersion: 1,
    chart: { artifactId: "C", version: 1 },
  };
  const detail = (o: Partial<ArtifactDetail["versions"][number]> = {}): ArtifactDetail => ({
    id: "C",
    conversationId: "conv",
    messageId: "m",
    runId: "r",
    kind: "chart",
    title: SPEC.title!,
    language: null,
    latestVersion: 1,
    createdAt: 1,
    updatedAt: 1,
    versions: [
      {
        version: 1,
        contentHash: "h",
        bytes: 1,
        title: SPEC.title!,
        language: null,
        runId: "r",
        revertedFrom: null,
        createdAt: 1,
        ...o,
      },
    ],
  });
  const render = (d: ArtifactDetail | undefined, content?: string) => {
    const qc = new QueryClient();
    if (d) qc.setQueryData(artifactKey("C"), d);
    if (content !== undefined)
      qc.setQueryData([...artifactKey("C"), "v", 1], { version: 1, kind: "chart", content });
    return renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(QueryClientProvider, { client: qc }, createElement(Parts, { parts: [table] })),
      ),
    );
  };

  it("the exact version's server page in the sandboxed frame, a table switch and the way to its page", () => {
    const html = render(detail(), JSON.stringify(SPEC));
    expect(html).toContain('data-testid="finance-chart"');
    expect(html).toContain('src="/a/C/v/1/raw"');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('data-kind="candle"');
    expect(html).toContain("표로 보기");
    expect(html).toContain('href="/a/C?cv=1"');
    // The chart is shown first; the table is one switch away (never both at once).
    expect(html).not.toContain('data-testid="table-part"');
    // No chart data in the page around the frame: the frame draws it.
    expect(html).not.toContain("Yahoo Finance");
  });

  it("a version it may not read leaves a notice in the chart's place — never a frame", () => {
    const cases: [string, ArtifactDetail, string | undefined, string][] = [
      ["redacted", detail({ redacted: true }), undefined, ARTIFACT_REDACTED_NOTICE],
      ["not visible", { ...detail(), versions: [] }, undefined, "이 차트를 볼 수 없어요."],
      ["not a chart", { ...detail(), kind: "table" }, undefined, "이 차트를 볼 수 없어요."],
      ["masked into no chart", detail(), JSON.stringify({ ...SPEC, labels: [] }), "차트를 그리지 못했어요."],
    ];
    for (const [label, d, content, text] of cases) {
      const html = render(d, content);
      expect(html, label).toContain('data-testid="finance-chart-off"');
      expect(html, label).toContain(text);
      expect(html, label).not.toContain("<iframe");
    }
    // Still loading: nothing of the frame yet either.
    expect(render(undefined)).not.toContain("<iframe");
  });

  it("a table part without a chart is the plain table, as before (#31)", () => {
    const { chart: _chart, ...plain } = table as Extract<PublicPart, { type: "table" }>;
    void _chart;
    const html = renderToStaticMarkup(createElement(Parts, { parts: [plain] }));
    expect(html).toContain('data-testid="table-part"');
    expect(html).not.toContain("finance-chart");
  });

  it("chartOf reads only a chart that fits its labels; the frame's height grows with the width and the lines", () => {
    expect(chartOf(JSON.stringify(SPEC))).toEqual(SPEC);
    expect(chartOf("{")).toBeUndefined();
    expect(
      chartOf(JSON.stringify({ ...SPEC, series: [{ ...SPEC.series[0]!, volume: [1] }] })),
    ).toBeUndefined();
    const narrow = chartFrameHeight(SPEC, 360);
    const wide = chartFrameHeight(SPEC, 760);
    expect(wide).toBeGreaterThan(narrow);
    // The drawing (760×420 scaled) fits: at least its height plus the page's padding.
    expect(wide).toBeGreaterThanOrEqual(Math.ceil(((760 - 32) * 420) / 760) + 32);
    const more = { ...SPEC, notes: ["가".repeat(200)] };
    expect(chartFrameHeight(more, 360)).toBeGreaterThan(narrow + 18 * 3);
  });
});
