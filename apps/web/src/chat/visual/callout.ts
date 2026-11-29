import { calloutMarkerLength, calloutType } from "@agentlee/shared";

/**
 * remark plugin (#265): a block quote whose first line is a callout marker (`> [!NOTE]` … — `calloutType` on the
 * quote's own source, as the server and the citation check decide) becomes `<aside class="callout callout-note">`; the
 * marker line is taken out of its first paragraph (an empty paragraph goes). Positions stay: the aside is the quote's
 * range, the paragraph keeps its own (the citation marks find them by source position).
 */

type Node = {
  type: string;
  value?: string;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hName?: string; hProperties?: Record<string, unknown> };
};

/** Takes the marker line out of the first paragraph's leading text. False when it is not where it should be. */
function dropMarker(p: Node): boolean {
  const kids = p.children ?? [];
  let k = 0;
  // The marker is plain text (`[!NOTE]`); its line ends at the first line break of a text node, or a hard break.
  while (k < kids.length) {
    const c = kids[k]!;
    if (c.type === "break") {
      kids.splice(0, k + 1);
      return true;
    }
    if (c.type !== "text") return false;
    const nl = (c.value ?? "").indexOf("\n");
    if (nl !== -1) {
      c.value = c.value!.slice(nl + 1);
      kids.splice(0, k);
      if (!c.value) kids.shift();
      return true;
    }
    k++;
  }
  // The paragraph is the marker alone.
  kids.splice(0, kids.length);
  return true;
}

export function remarkCallouts() {
  return (tree: Node, file: { value?: unknown }) => {
    const source = typeof file.value === "string" ? file.value : String(file.value ?? "");
    const walk = (node: Node) => {
      for (const c of node.children ?? []) {
        if (c.type === "blockquote") {
          const at = c.position?.start.offset;
          const type = at !== undefined ? calloutType(source.slice(at)) : null;
          const first = c.children?.[0];
          if (type && at !== undefined && first?.type === "paragraph") {
            const end = first.position?.end.offset;
            const markEnd = at + calloutMarkerLength(source.slice(at));
            const markerOnly = end !== undefined && (end <= markEnd || !source.slice(markEnd, end).trim());
            if (markerOnly || dropMarker(first)) {
              if (markerOnly) c.children!.shift();
              c.data = {
                hName: "aside",
                hProperties: { className: ["callout", `callout-${type}`], dataCallout: type },
              };
            }
          }
        }
        walk(c);
      }
    };
    walk(tree);
  };
}
