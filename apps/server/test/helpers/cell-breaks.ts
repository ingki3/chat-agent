import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";

/** A table whose last body cell holds `text` (#598). */
export const inCell = (text: string) => `| a | b |\n|---|---|\n| x | ${text} |`;

/** Random whole numbers below `n`, the same ones for the same seed. */
export function rng(seed: number): (n: number) => number {
  return (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/**
 * The page's texts, without what the page adds of its own: the footnotes' heading, numbers and links back. `letters`
 * takes a formula's one-letter texts, each as often as it is there, which are then not among the others.
 */
export function textsOf(html: string, letters?: string[]): string[] {
  const out: string[] = [];
  const own = (node: DefaultTreeAdapterTypes.ChildNode | undefined) =>
    !!node && "attrs" in node && node.attrs.some((a) => a.name === "data-footnote-backref");
  const walk = (parent: DefaultTreeAdapterTypes.ParentNode, math: boolean) => {
    for (const [k, node] of parent.childNodes.entries()) {
      if ("value" in node) {
        const letter = node.value.trim();
        if (letters && math && [...letter].length === 1) letters.push(letter);
        else out.push(own(parent.childNodes[k + 1]) ? node.value.replace(/ $/, "") : node.value);
      } else if ("tagName" in node) {
        const label = node.attrs.some((a) => a.value === "footnote-label");
        if (!own(node) && !label && node.tagName !== "sup") walk(node, math || node.tagName === "math");
      }
    }
  };
  walk(parseFragment(html), false);
  return shown(out);
}
export const shown = (texts: string[]) => texts.map((s) => s.replace(/^\n|\n$/g, "")).filter((s) => s.trim());
