import {
  ARTIFACT_CHART_READY_MESSAGE,
  ChartSpec,
  artifactRawPath,
  chartShapeOk,
  textWidth,
  type PublicPart,
} from "@agentlee/shared";

/**
 * The finance chart in an answer (#306): `finance_chart`'s table part names the chart artifact the same call made
 * (`chart`, its id and exact version only). The screen shows that version's server-drawn page (`/a/:id/v/:n/raw`, the
 * same page as the artifact's original, public link and PDF) in the sandboxed frame above the table. These are the
 * pure parts of it: which cards never open by themselves, the frame's address and height, its ready message.
 */

/**
 * The artifact a run started here opens by itself (#172): the first card of the answer that is not a finance one —
 * a finance table and chart (`finance`, marked by the server from their first card on, whatever tool ends first) are
 * shown in the answer itself (#306), so the chat stays.
 */
export function autoShowRef(
  parts: readonly PublicPart[],
): Extract<PublicPart, { type: "artifact_ref" }> | undefined {
  return parts.find(
    (p): p is Extract<PublicPart, { type: "artifact_ref" }> => p.type === "artifact_ref" && !p.finance,
  );
}

/**
 * A short fingerprint of a version as last checked (#306 review): its content hash and its title — the served page
 * shows the title too, and a rescrub may change only the title. FNV-1a, never the title itself: nothing of it is put
 * in an address.
 */
export function versionMark(contentHash: string, title: string): string {
  let h = 0x811c9dc5;
  for (const ch of `${contentHash}\u0000${title}`) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${contentHash.slice(0, 16)}${h.toString(16).padStart(8, "0")}`;
}

/**
 * The frame's address for a version as last checked (#306): its sandboxed original, with the mark of the content and
 * title it reads as now. A rescrub that changes either changes the address, so the frame is a new one — the page it
 * showed before is never kept on screen.
 */
export const chartFrameSrc = (id: string, version: number, contentHash: string, title = "") =>
  `${artifactRawPath(id, version)}?h=${encodeURIComponent(versionMark(contentHash, title))}`;

/** The message the chart page sends its frame's parent once it has loaded (#306, `serve.ts` `CHART_READY`). */
export const isChartReady = (data: unknown) =>
  !!data &&
  typeof data === "object" &&
  Object.keys(data).length === 1 &&
  (data as { type?: unknown }).type === ARTIFACT_CHART_READY_MESSAGE;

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
