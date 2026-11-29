import { CALLOUT_TITLE, calloutMarkerLength, calloutType, type CalloutType } from "@agentlee/shared";

/**
 * remark plugin (#265): a block quote whose first line is a callout marker (`> [!NOTE]` … — `calloutType` on the
 * quote's own source, as the server and the citation check decide) becomes `<aside class="callout callout-note">` with
 * a title (`<header data-callout-title>`); the marker line is taken out of its first paragraph — a paragraph that is
 * only the marker becomes the title. Positions stay: the aside is the quote's range, the paragraph (or the title made
 * of it) keeps its own (the citation marks find them by source position).
 */

type Node = {
  type: string;
  value?: string;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hName?: string; hProperties?: Record<string, unknown> };
};

/**
 * Takes the marker line out of the first paragraph's leading text. False when it is not where it should be. The text
 * that goes on keeps its place: its source position moves past the marker line too (#265 review 11 — a chip is
 * mapped through it, `&#91;2&#93;` beside a real `[1]` included).
 */
function dropMarker(p: Node, source: string): boolean {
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
    const nl = /\r\n?|\n/.exec(c.value ?? "");
    if (nl) {
      c.value = c.value!.slice(nl.index + nl[0].length);
      const at = c.position?.start.offset;
      if (at !== undefined) {
        // The source line break the value's own stands for: the first one from the node's start.
        const br = /\r\n?|\n/.exec(source.slice(at));
        if (br) c.position!.start = { ...c.position!.start, offset: at + br.index + br[0].length };
      }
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

/** The title of a box: `<header class="callout-title" data-callout-title>`, drawn with its icon by the renderer. */
const titleNode = (type: CalloutType): Pick<Node, "children" | "data"> => ({
  children: [{ type: "text", value: CALLOUT_TITLE[type] }],
  data: { hName: "header", hProperties: { className: ["callout-title"], dataCalloutTitle: type } },
});

export function remarkCallouts() {
  return (tree: Node, file: { value?: unknown }) => {
    const source = typeof file.value === "string" ? file.value : String(file.value ?? "");
    const walk = (node: Node) => {
      for (const c of node.children ?? []) {
        if (c.type === "blockquote") {
          const at = c.position?.start.offset;
          const type = at !== undefined ? calloutType(source.slice(at)) : null;
          const first = c.children?.[0];
          // The marker must be text: with a `[!NOTE]: …` definition it is a link, and no callout (#265 review).
          if (
            type &&
            at !== undefined &&
            first?.type === "paragraph" &&
            first.children?.[0]?.type === "text"
          ) {
            const end = first.position?.end.offset;
            const markEnd = at + calloutMarkerLength(source.slice(at));
            const markerOnly = end !== undefined && (end <= markEnd || !source.slice(markEnd, end).trim());
            if (markerOnly || dropMarker(first, source)) {
              // The title: the marker paragraph itself when it is only the marker — so a range an older note
              // (`units: 2`) stored for that paragraph still has its place to mark and move to (#265 review) — or a
              // node of its own before the paragraph that goes on.
              if (markerOnly) Object.assign(first, titleNode(type));
              else c.children!.unshift({ type: "calloutTitle", ...titleNode(type) });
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
