import { sentenceSpans, unitSentences } from "@agentlee/shared";
import type { EvalCase } from "./eval-run.js";
import { plainText } from "./report.js";

/**
 * What code can count of a report (#749), from the report as the app stores it. Its own rules on purpose: nothing of
 * the product's checks is used, so a version that changes them is not measured by itself. But one: whether anything is
 * said beside a marker is asked of the app's `plainText`, as only what is shown tells; it scores nothing, it leaves out.
 */
const KOREAN = { 천: 1e3, 만: 1e4, 백만: 1e6, 천만: 1e7, 억: 1e8, 조: 1e12 };
const ENGLISH = { thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 };
const UNIT: Record<string, number> = { ...KOREAN, ...ENGLISH };
const NUMBER = /(\d+(?:\.\d+)?)\s*(천만|백만|천|만|억|조|thousand|million|billion|trillion)?/gi;

/** The amounts a text names: `1만 2,000` and `12,000` are one, `1.2 million` and `120만` too. */
export function amounts(text: string): Set<number> {
  const plain = norm(text).replace(/\[\d{1,3}\]|\d+분의 ?\d+/g, " ");
  const t = plain.replace(/(\d),(?=\d{3})/g, "$1");
  const out = new Set<number>();
  let end = -1;
  let unit = 0;
  let sum = 0;
  for (const m of t.matchAll(NUMBER)) {
    const u = m[2] ? UNIT[m[2].toLowerCase()]! : 1;
    const v = Number(m[1]) * u;
    // `3억 2천만`, `1만 2000`: a smaller part right after a larger one is of the same amount.
    const joined = end >= 0 && u < unit && Number(m[1]) < unit / u && /^ ?$/.test(t.slice(end, m.index));
    if (joined) out.delete(sum);
    sum = Math.round((joined ? sum + v : v) * 1e6) / 1e6;
    out.add(sum);
    unit = u;
    end = m.index + m[0].length;
  }
  return out;
}

const norm = (t: string) => t.normalize("NFKC");

/**
 * Whether a text has one of these words (patterns, `Words` of eval-run.ts). Where what is found begins or ends with a
 * digit, that number only whole: not `27%` in `127%` or `0.27%`. So the space before a number stays when a number or a
 * period is before it (`2025. 27%`); nothing else of where a sentence begins matters.
 */
export function hits(words: { any: string[] }, text: string): boolean {
  const bare = norm(text.toLowerCase()).replace(/\[\d{1,3}\]|[,`*_]+/g, "");
  const flat = bare.replace(/(?<![\d.])\s+|\s+(?!\d)/g, "");
  return words.any.some((w) => new RegExp(`(?!(?<=\\d\\.?)\\d)(?:${w})(?!(?<=\\d)\\.?\\d)`).test(flat));
}

export type Counted = NonNullable<ReturnType<typeof countReport>>;

type Read = { body: string; sources: Map<number, string>; passages: Map<number, string[]> };
/**
 * The body, and the line and the passages of each numbered source; undefined when the report does not read as expected,
 * has no sentence with a source (one with nothing to count is not one without errors), or has a line or a sentence of
 * markers alone: whose they are cannot be told.
 */
export function readReport(md: string): Read | undefined {
  const [head, at, end] = [md.indexOf("\n> "), md.lastIndexOf("\n## 출처\n"), md.lastIndexOf("\n## 한계\n")];
  if (head < 0 || at < head || end < at) return undefined;
  const [sources, passages] = [new Map<number, string>(), new Map<number, string[]>()];
  let k = 0;
  for (const line of md.slice(at, end).split("\n")) {
    const head = /^(\d+)\. /.exec(line);
    if (head) {
      k = Number(head[1]);
      sources.set(k, line);
      passages.set(k, []);
    } else if (/^\s+- /.test(line) && k) passages.get(k)!.push(line.replace(/^\s+- `+ ?| ?`+$/g, ""));
  }
  const body = md.slice(md.indexOf("\n\n", head), at).trim();
  const known = markersOf(body).every((n) => passages.get(n)?.length);
  const cited = sentencesOf(body).filter((s) => markersOf(s).length);
  const marked = [...cited, ...body.split("\n").filter((l) => markersOf(l).length)];
  const shown = (s: string) => plainText(s).replace(/\[\d{1,3}\]/g, "");
  const alone = marked.some((s) => !/[\p{L}\p{N}]/u.test(shown(s)));
  return known && cited.length && !alone ? { body, sources, passages } : undefined;
}

/**
 * A body's sentences (headings are none) and the sources one cites: what is counted is what is judged. Each line by
 * itself, cut as the app cuts it: a marker after the period, with a space between too, is that sentence's.
 */
export const sentencesOf = (body: string) =>
  body.split("\n").flatMap((l) => {
    const line = l.startsWith("#") ? "" : unitSentences(l).join(" ");
    return sentenceSpans(line, true).map((r) => line.slice(r.start, r.end));
  });
export const markersOf = (s: string) => [...s.matchAll(/\[(\d{1,3})\]/g)].map((m) => Number(m[1]));

export function countReport(c: EvalCase, report: string) {
  const r = readReport(report);
  if (!r) return undefined;
  const sentences = sentencesOf(r.body);
  const cited = sentences.map(markersOf);
  const flat = (t: string) => norm(t).replace(/\s+/g, "");
  // Whose passages they are is told by the address, as the app's list links it.
  const pageOf = (line: string) => Object.keys(c.pages).find((p) => line.includes(`](<${c.pages[p]!.url}>)`));
  const quoted = [...r.sources].map(([k, line]) => ({
    page: pageOf(line),
    of: r.passages.get(k)!.map(flat),
  }));
  const used = (page: string, quote: string) =>
    quoted.some((s) => s.page === page && s.of.some((p) => p.includes(quote) || quote.includes(p)));
  return {
    sentences: sentences.length,
    /** Notes no passage of their own source is of, whole or a part; undefined when a source is no page of the case. */
    unused: quoted.every((s) => s.page)
      ? c.notes.filter((n) => !used(n.page, flat(n.quote))).length
      : undefined,
    /** Sentences naming an amount none of their cited passages has. */
    offNumbers: sentences.filter((s, i) => {
      const known = amounts(cited[i]!.flatMap((n) => r.passages.get(n)!).join(" | "));
      return [...amounts(s)].some((v) => !known.has(v));
    }),
    missing: c.must.filter((f) => !hits(f, r.body)).map((f) => f.id),
    caught: c.mustNot.filter((f) => hits(f, r.body)).map((f) => f.id),
  };
}
