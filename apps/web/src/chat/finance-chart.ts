import {
  ARTIFACT_CHART_READY_MESSAGE,
  CHART_PANE_HEIGHT,
  chartIndicators,
  chartShapeOk,
  FinanceChartSpec,
  textWidth,
  type PublicPart,
} from "@agentlee/shared";

/**
 * The finance chart in an answer (#306): `finance_chart`'s table part names the chart artifact the same call made
 * (`chart`, its id and exact version only). The screen shows that version's server-drawn page (`/a/:id/v/:n/raw`, the
 * same page as the artifact's original, public link and PDF) in the sandboxed frame above the table. These are the
 * pure parts of it: which cards never open by themselves, the frame's height, its ready message.
 */

/**
 * The artifact a run started here opens by itself (#172): the first card of the answer that is no finance one and
 * no moving picture (#758, played in the answer) — a finance table and chart (`finance`, marked by the server from their first card on, whatever tool ends first) are
 * shown in the answer itself (#306), so the chat stays.
 */
export function autoShowRef(
  parts: readonly PublicPart[],
): Extract<PublicPart, { type: "artifact_ref" }> | undefined {
  return parts.find(
    (p): p is Extract<PublicPart, { type: "artifact_ref" }> =>
      p.type === "artifact_ref" && !p.finance && !p.motion,
  );
}

/** The message the chart page sends its frame's parent once it has loaded (#306, `serve.ts` `CHART_READY`). */
export const isChartReady = (data: unknown) =>
  !!data &&
  typeof data === "object" &&
  Object.keys(data).length === 1 &&
  (data as { type?: unknown }).type === ARTIFACT_CHART_READY_MESSAGE;

/** A chart version's stored content as a chart, or undefined (not a chart any more — e.g. a masked value). */
export function chartOf(content: string): FinanceChartSpec | undefined {
  try {
    const spec = FinanceChartSpec.safeParse(JSON.parse(content));
    return spec.success && chartShapeOk(spec.data) ? spec.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Lines a text takes at `size` px in `width` px (estimated, generous): 8% wider than the estimate, as the system font
 * of another device may be — a long note (#402: how four indicators were computed) took one line more on Linux.
 */
const lines = (s: string, size: number, width: number) =>
  Math.max(1, Math.ceil((textWidth(s, size) * 1.08) / Math.max(40, width)));

/**
 * Height of the chart page's row of indicator buttons (#402, `serve.ts` `INDICATOR_STYLE`) at `inner` px: lines of
 * 36px, 8px under each. A button is its name at 13px and 38px of ✓, padding and border, 4px after what is before it.
 */
function indicatorRows(names: readonly string[], inner: number): number {
  if (!names.length) return 0;
  let rows = 1;
  let used = 28; // "지표"
  for (const name of names) {
    const button = 38 + textWidth(name, 13) * 1.08;
    if (used + 4 + button > inner) {
      rows++;
      used = button;
    } else used += 4 + button;
  }
  return rows * 44;
}

/**
 * The frame's height for the chart page at `width` px (`serve.ts` `chartPage`: 16px padding, the 기준·확대 switches and the
 * indicator buttons,
 * the 760×420 drawing and its panels (#402) scaled to the width, the sources list and the notes). Estimated from the spec — the frame's
 * document is sandboxed and cannot be measured — and rounded up rather than down.
 */
export function chartFrameHeight(spec: FinanceChartSpec, width: number): number {
  const inner = Math.max(120, width - 32);
  const switches = !!spec.views?.length || (spec.type !== "bar" && spec.labels.length >= 30);
  // Two switch groups side by side need about 430px; narrower, they stack.
  const controls = switches ? (inner < 430 && spec.views?.length ? 68 : 34) : 0;
  const drawing = Math.ceil((inner * (420 + (spec.panes?.length ?? 0) * CHART_PANE_HEIGHT)) / 760);
  const sources = spec.sources?.length
    ? 8 + spec.sources.reduce((n, s) => n + lines(s, 12, inner - 18) * 18, 0)
    : 0;
  const notes = (spec.notes ?? []).reduce((n, s) => n + 4 + lines(s, 12, inner) * 18, 0);
  return 32 + controls + indicatorRows(chartIndicators(spec), inner) + drawing + sources + notes + 12;
}
