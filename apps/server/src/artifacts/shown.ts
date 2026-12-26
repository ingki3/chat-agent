import type { ArtifactKind } from "@agentlee/shared";
import { readHtml, type HtmlSink } from "../public-links/html-links.js";
import { readMarkdown } from "../public-links/markdown-links.js";
import { readSvg } from "../public-links/svg-links.js";
import { knownSecrets } from "../secrets/known.js";

/**
 * Whether a document would show a registered value once its character references (Markdown: its backslashes too) are
 * read (#423) — what the scrub of its text cannot see. `content` is what the scrub left: a value it does see is masked
 * and the document saved, as before. The text is read by its own kind's one reader, the page's (public-links/), and the
 * answer is yes only when a whole registered value stands, character by character, inside one text or one attribute's
 * value it hands out. No other reading is tried and no two pieces are joined: a document that holds no whole value is
 * never refused. The other kinds hold no references a page would read, and are never judged.
 */
export function showsKnown(kind: ArtifactKind | undefined, content: string): boolean {
  if (kind !== "html" && kind !== "svg" && kind !== "markdown") return false;
  if (!knownSecrets.size() || !(kind === "markdown" ? /[&\\]/ : /&/).test(content)) return false;
  // Each piece once: a page repeats some (a Markdown reference's address, an SVG's default attributes).
  const pieces = new Set<string>();
  const take = (piece: string) => void pieces.add(piece);
  const sink: HtmlSink = { attribute: () => {}, value: take, text: take };
  if (kind === "html") readHtml(content, sink);
  else if (kind === "svg") readSvg(content, sink);
  else readMarkdown(content, { link: take, text: take, html: (h) => void readHtml(h, sink) });
  // One look over all of them, then — for a value found there — whether one piece holds it whole.
  const all = [...pieces].join("\n");
  return knownSecrets.wholes().some((v) => all.includes(v) && [...pieces].some((p) => p.includes(v)));
}

/** What `versionShowsKnown` answered since a value was last registered or forgotten, by kind and the text's hash. */
const judged = new Map<string, boolean>();
let judgedAt = -1;

/**
 * `showsKnown` of a stored version (#423), asked at every read of it: remembered, so a text is read by its parser once
 * until the registered values change. In memory only — nothing is stored of it, and a value forgotten opens the version
 * again. `v` is what the scrub left, its hash with it.
 */
export function versionShowsKnown(
  kind: ArtifactKind | undefined,
  v: { content: string; contentHash: string },
): boolean {
  if (judgedAt !== knownSecrets.generation || judged.size > 4096) {
    judged.clear();
    judgedAt = knownSecrets.generation;
  }
  const key = `${kind}:${v.contentHash}`;
  let shows = judged.get(key);
  if (shows === undefined) judged.set(key, (shows = showsKnown(kind, v.content)));
  return shows;
}
