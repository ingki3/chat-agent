/**
 * How wide a numbered list's markers are (#261): each `ol` gets `--marker-digits`, the digits of the largest number
 * it shows (`start` + items − 1: "2026." four, a list resumed at "3." one). `styles.css` gives the list that much room
 * for its marker — no more than a short list's indent when one digit fits — and the missing-citation bar sits just
 * outside it. Only a style variable is added: the list's content, numbering and text are unchanged.
 */

type Hast = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: Hast[];
};

/** The digits of the largest number an ordered list with `items` items starting at `start` shows. */
export function markerDigits(start: unknown, items: number): number {
  const first = typeof start === "number" && Number.isFinite(start) ? Math.trunc(start) : 1;
  return String(Math.max(first + Math.max(items, 1) - 1, 0)).length;
}

function walk(node: Hast) {
  for (const k of node.children ?? []) {
    if (k.type !== "element") continue;
    if (k.tagName === "ol") {
      const props = (k.properties ??= {});
      const items = (k.children ?? []).filter((c) => c.type === "element" && c.tagName === "li").length;
      const digits = markerDigits(props.start, items);
      const style = typeof props.style === "string" && props.style ? `${props.style};` : "";
      props.style = `${style}--marker-digits:${digits}`;
    }
    walk(k);
  }
}

export function rehypeListMarkers() {
  return (tree: Hast) => walk(tree);
}
