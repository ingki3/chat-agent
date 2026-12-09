import { ChartSpec, chartShapeOk, textWidth, type PublicPart } from "@agentlee/shared";

/**
 * The finance chart in an answer (#306): `finance_chart`'s table part names the chart artifact the same call made
 * (`chart`, its id and exact version only). The screen shows that version's server-drawn page (`/a/:id/v/:n/raw`, the
 * same page as the artifact's original, public link and PDF) in the sandboxed frame above the table. These are the
 * pure parts of it: which artifacts are finance ones (never opened by themselves), and how tall the frame is.
 */

/** Our MCP server's `finance_chart`, by its bare or prefixed name (`mcp__agentlee__finance_chart`). */
const FINANCE_CHART = /(^|__)finance_chart$/;

/**
 * The artifacts the answer's `finance_chart` calls made: those its results name (the table and the chart, there from
 * the first card on — the result comes before the cards), and those its table parts name.
 */
export function financeArtifactIds(parts: readonly PublicPart[]): Set<string> {
  const calls = new Set(
    parts.flatMap((p) => (p.type === "tool_call" && FINANCE_CHART.test(p.name) ? [p.id] : [])),
  );
  const ids = new Set<string>();
  for (const p of parts) {
    if (p.type === "table") {
      if (p.artifactId) ids.add(p.artifactId);
      if (p.chart) ids.add(p.chart.artifactId);
      continue;
    }
    if (p.type !== "tool_result" || p.isError || !calls.has(p.callId)) continue;
    let out: unknown = p.output;
    if (typeof out === "string")
      try {
        out = JSON.parse(out);
      } catch {
        continue;
      }
    for (const key of ["table", "chartArtifact"]) {
      const id = (out as Record<string, { artifactId?: unknown } | undefined> | null)?.[key]?.artifactId;
      if (typeof id === "string") ids.add(id);
    }
  }
  return ids;
}

/**
 * The artifact a run started here opens by itself (#172): the first card of the answer that is not a finance one —
 * a finance table and chart are shown in the answer itself (#306), so the chat stays.
 */
export function autoShowRef(
  parts: readonly PublicPart[],
): Extract<PublicPart, { type: "artifact_ref" }> | undefined {
  const finance = financeArtifactIds(parts);
  return parts.find(
    (p): p is Extract<PublicPart, { type: "artifact_ref" }> =>
      p.type === "artifact_ref" && !finance.has(p.artifactId),
  );
}

/** A chart version's stored content as a chart, or undefined (not a chart any more — e.g. a masked value). */
export function chartOf(content: string): ChartSpec | undefined {
  try {
    const spec = ChartSpec.safeParse(JSON.parse(content));
    return spec.success && chartShapeOk(spec.data) ? spec.data : undefined;
  } catch {
    return undefined;
  }
}

/** Lines a text takes at `size` px in `width` px (estimated, generous). */
const lines = (s: string, size: number, width: number) =>
  Math.max(1, Math.ceil(textWidth(s, size) / Math.max(40, width)));

/**
 * The frame's height for the chart page at `width` px (`serve.ts` `chartPage`: 16px padding, the 기준·확대 switches,
 * the 760×420 drawing scaled to the width, the sources list and the notes). Estimated from the spec — the frame's
 * document is sandboxed and cannot be measured — and rounded up rather than down.
 */
export function chartFrameHeight(spec: ChartSpec, width: number): number {
  const inner = Math.max(120, width - 32);
  const switches = !!spec.views?.length || (spec.type !== "bar" && spec.labels.length >= 30);
  // Two switch groups side by side need about 430px; narrower, they stack.
  const controls = switches ? (inner < 430 && spec.views?.length ? 68 : 34) : 0;
  const drawing = Math.ceil((inner * 420) / 760);
  const sources = spec.sources?.length
    ? 8 + spec.sources.reduce((n, s) => n + lines(s, 12, inner - 18) * 18, 0)
    : 0;
  const notes = (spec.notes ?? []).reduce((n, s) => n + 4 + lines(s, 12, inner) * 18, 0);
  return 32 + controls + drawing + sources + notes + 12;
}
