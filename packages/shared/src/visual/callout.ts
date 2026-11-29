/**
 * Callouts (#265): a block quote whose first line is exactly one of GitHub's markers — `> [!NOTE]`, `[!TIP]`,
 * `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]` (any case, nothing else on that line) — is drawn as a coloured box with
 * an icon and a title; its marker line is not shown. Anything else stays an ordinary quote. The app (remark plugin),
 * the server (micromark tokens) and the citation check (mdast) all decide with `calloutType` on the quote's own
 * source, so they always agree.
 */

export const CALLOUT_TYPES = ["note", "tip", "important", "warning", "caution"] as const;
export type CalloutType = (typeof CALLOUT_TYPES)[number];

/** The title each box shows. */
export const CALLOUT_TITLE: Record<CalloutType, string> = {
  note: "참고",
  tip: "팁",
  important: "중요",
  warning: "주의",
  caution: "경고",
};

const MARKER = /^[ \t]*>[ \t]?\[!(note|tip|important|warning|caution)\][ \t]*(?:\r\n?|\n|$)/i;

/**
 * Whether a document defines the marker as a link reference (`[!NOTE]: /details`): then `[!NOTE]` is a link there,
 * not a callout marker — in the app, on the server and in the citation check alike. `defined` says whether a label
 * (as written, e.g. `!NOTE`) has a definition.
 */
export const markerIsLink = (type: CalloutType, defined: (label: string) => boolean) =>
  defined(`!${type.toUpperCase()}`);

/** A reference label as markdown compares them: whitespace collapsed, case folded. */
export const normalizeLabel = (label: string) =>
  label
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase();

/**
 * The callout a block quote is, from its source as written (starting at its `>`, container prefixes of later lines
 * included): its first line must be `>` and a marker alone. Null for an ordinary quote.
 */
export function calloutType(quoteSource: string): CalloutType | null {
  const m = MARKER.exec(quoteSource);
  return m ? (m[1]!.toLowerCase() as CalloutType) : null;
}

/** Where a callout's marker line ends in its source (the marker and the line break): what is not shown. */
export function calloutMarkerLength(quoteSource: string): number {
  return MARKER.exec(quoteSource)?.[0].length ?? 0;
}

/** Each box's icon: one stroked path in a 16×16 box (drawn in the box's colour, no fill). */
export const CALLOUT_ICON: Record<CalloutType, string> = {
  note: "M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM8 7v4.5M8 4.6v.1",
  tip: "M6 13.5h4M6.5 11.5h3c0-1.6 2.5-2.6 2.5-5.2a4 4 0 1 0-8 0c0 2.6 2.5 3.6 2.5 5.2Z",
  important: "M2.5 2.5h11v8.5h-6l-3 2.5V11h-2ZM8 5v2.8M8 9.4v.1",
  warning: "M8 2 1.5 13.5h13ZM8 6.5v3.2M8 11.6v.1",
  caution: "M5.3 1.5h5.4l3.8 3.8v5.4l-3.8 3.8H5.3l-3.8-3.8V5.3ZM8 4.8v3.6M8 10.8v.1",
};
