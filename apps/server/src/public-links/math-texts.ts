import { createRequire } from "node:module";

/**
 * The text nodes math has on a Markdown version's page (#362 C11, U7): the server's renderer draws it with KaTeX
 * (0.16.47, MathML only — `markdownHtml`), so the check draws it with the same KaTeX and the same options and takes the
 * text of each element (and the source, KaTeX's annotation). The KaTeX is the renderer's own package, loaded from where
 * the renderer's math extension finds it; the version is checked when this module is loaded.
 *
 * KaTeX's own work grows faster than its input on some math (a macro expanded again and again, its `##` and `#n`
 * pasted with `splice`, runs of `-`, `'` and `` ` `` joined in text). A deterministic meter, per document, counts that
 * work through five of KaTeX's own methods, wrapped once on its prototype and passing straight through unless a check is
 * running (`active`, set only for the check's own synchronous calls — the renderer's calls are never metered or
 * changed):
 * - `_getExpansion` / `consumeArgs`: the expansion a macro is about to paste is kept (a slot of one, set when
 *   `_getExpansion` returns one with arguments), and when its arguments are taken its pasting is charged before it
 *   happens — the copy, and each `splice` as KaTeX does them, from the last token back (`##` and `#n` alike,
 *   `substitutionCost`) — and the slot emptied. In 0.16.47 `expandOnce` is the one caller of `_getExpansion`, and it
 *   calls `consumeArgs` right after (nothing in between but its expansion count, whose error ends the call — and each
 *   call starts with the slot empty): so the slot is empty whenever `_getExpansion` begins, and a function macro's own
 *   `consumeArgs`, inside its `_getExpansion`, is not charged;
 * - `pushTokens` / `pushToken`: every token put back to be read (an expansion's growth);
 * - `expandNextToken`: every token the parser reads, and in text mode its ligature characters (`-`, `'`, `` ` ``):
 *   joining them costs at most as many `splice`s as there are such characters, each over at most the text's tokens.
 * Each call also costs its source's length and a constant; a unit is a token read or put back, or 32 array elements a
 * `splice` moves. Past `limit` a `MathCapped` is thrown (never a KaTeX
 * `ParseError`, so KaTeX passes it on): the document's reading stops there. While the check's KaTeX runs, the console
 * is silenced (`\message`, `\errmessage`, `\show` and KaTeX's warnings write to it).
 */

type Token = { text: string };
type Expansion = { tokens: Token[]; numArgs: number };
type Katex = { version: string; renderToString: (source: string, options: object) => string };
type Expander = { mode: string };

/** The meter's limit (units of work, above), per document — see docs/decisions/isolation.md for how it was set. */
export const MATH_WORK_LIMIT = 1_200_000;
/** What a KaTeX call costs besides its tokens: its source's length and this. */
const CALL = 64;
/** Array elements a `splice` moves per unit (a move takes a small part of what reading a token does). */
const MOVES = 32;

/** Thrown when a document's math passes its meter. */
export class MathCapped extends Error {
  constructor() {
    super("the math meter is over");
  }
}

/** A document's math meter (one per document read). */
export class MathMeter {
  work = 0;
  /** The expansion about to be pasted (see above). */
  pending: Expansion | null = null;
  /** Ligature characters and tokens read in text mode by the current call. */
  ligatures = 0;
  textTokens = 0;
  readonly cache = new Map<string, string[]>();
  constructor(readonly limit = MATH_WORK_LIMIT) {}
  add(n: number) {
    this.work += n;
    if (this.work > this.limit) throw new MathCapped();
  }
}

let active: MathMeter | null = null;

const OPTIONS = { output: "mathml", throwOnError: false, trust: false, strict: "ignore" } as const;
const VERSION = "0.16.47";

/** The renderer's KaTeX, its `MacroExpander` methods wrapped (above) — or undefined where it is not what was checked. */
const katex = ((): Katex | undefined => {
  const require = createRequire(import.meta.url);
  const k = createRequire(require.resolve("micromark-extension-math"))("katex") as Katex;
  if (k.version !== VERSION) return undefined;
  // A function macro is handed the call's MacroExpander: its prototype is the class's.
  let proto: Record<string, unknown> | undefined;
  k.renderToString("\\probe", {
    ...OPTIONS,
    macros: {
      "\\probe": (expander: object) => {
        proto = Object.getPrototypeOf(expander) as Record<string, unknown>;
        return "x";
      },
    },
  });
  const names = ["_getExpansion", "consumeArgs", "pushTokens", "pushToken", "expandNextToken"] as const;
  if (!proto || names.some((m) => typeof proto![m] !== "function")) return undefined;
  const p = proto as {
    _getExpansion: (this: Expander, name: string) => unknown;
    consumeArgs: (this: Expander, n: number, delimiters?: unknown) => Token[][];
    pushTokens: (this: Expander, tokens: Token[]) => void;
    pushToken: (this: Expander, token: Token) => void;
    expandNextToken: (this: Expander) => Token;
  };
  const { _getExpansion, consumeArgs, pushTokens, pushToken, expandNextToken } = p;
  p._getExpansion = function (name) {
    if (!active) return _getExpansion.call(this, name);
    const meter = active;
    const expansion = _getExpansion.call(this, name);
    const e = expansion as Partial<Expansion> | undefined;
    meter.pending = e && Array.isArray(e.tokens) && (e.numArgs ?? 0) > 0 ? (e as Expansion) : null;
    return expansion;
  };
  p.consumeArgs = function (n, delimiters) {
    const args = consumeArgs.call(this, n, delimiters);
    if (active?.pending) {
      const expansion = active.pending;
      active.pending = null;
      active.add(Math.ceil(substitutionCost(expansion.tokens, args) / MOVES));
    }
    return args;
  };
  p.pushTokens = function (tokens) {
    active?.add(tokens.length);
    pushTokens.call(this, tokens);
  };
  p.pushToken = function (token) {
    active?.add(1);
    pushToken.call(this, token);
  };
  p.expandNextToken = function () {
    const token = expandNextToken.call(this);
    const meter = active;
    if (meter) {
      meter.add(1);
      if (this.mode === "text") {
        // Joining ligatures: at most one `splice` per ligature character, each over at most the text's tokens.
        const before = Math.floor((meter.ligatures * meter.textTokens) / MOVES);
        meter.textTokens++;
        if (token.text === "-" || token.text === "'" || token.text === "`") meter.ligatures++;
        meter.add(Math.floor((meter.ligatures * meter.textTokens) / MOVES) - before);
      }
    }
    return token;
  };
  return k;
})();

/**
 * What pasting an expansion's arguments costs (KaTeX's `expandOnce`): the copy of its `T` tokens, then from the last
 * token back, each `##` (`splice(i + 1, 1)`: the tokens after it move) and each `#n` (`splice(i, 2, …argument)`: the
 * tokens after it move, the argument's go in). Where KaTeX would throw (a `#` first, or not before `#` or a digit) it
 * stops, as KaTeX does. The tokens are in KaTeX's order (reversed).
 */
export function substitutionCost(tokens: readonly Token[], args: readonly (readonly Token[])[]): number {
  let cost = tokens.length;
  let len = tokens.length;
  for (let i = tokens.length - 1; i >= 0; --i) {
    if (tokens[i]!.text !== "#") continue;
    if (i === 0) break;
    const next = tokens[--i]!.text;
    if (next === "#") {
      cost += len - (i + 2);
      len -= 1;
    } else if (/^[1-9]$/.test(next)) {
      const a = args[+next - 1]?.length ?? 0;
      cost += len - (i + 2) + a;
      len += a - 2;
    } else break;
  }
  return cost;
}

const ESCAPED: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
};
const CONSOLE = ["log", "error", "warn", "info", "debug", "trace", "dir"] as const;

/**
 * What the renderer hands KaTeX for an inline math (#362 review round 7, micromark-extension-math's `mathText`): its
 * text between the dollar runs as written — its line ends kept (KaTeX ends a `%` comment at `\n` only, so a lone `\r`
 * goes on in the comment) — less one space or line end at each end when both ends are one and something else is
 * between (its padding). A math block's text is its lines with their line ends, the last one's dropped. Here `between`
 * has every line end as `\n` (a line end of any kind is one to the padding); `markdown-links.ts` puts each back as it
 * was written (#362 review round 8, `asWritten`).
 */
export function inlineMathSource(between: string): string {
  const pad = (c: string | undefined) => c === " " || c === "\n";
  return between.length > 2 && pad(between[0]) && pad(between.at(-1)) && /[^ \n]/.test(between)
    ? between.slice(1, -1)
    : between;
}

/**
 * The text nodes of one math on the page (its MathML's texts, its annotation — the source — among them), counted on
 * `meter` (`MathCapped` past it). Math with no command is its source (its other nodes are single characters and digit
 * runs, no address among them); math KaTeX throws on otherwise (the renderer fails then too) is its source.
 */
export function mathTexts(source: string, display: boolean, meter: MathMeter): string[] {
  if (!source.includes("\\") || !katex) return [source];
  const key = `${display ? "d" : "i"}${source}`;
  const kept = meter.cache.get(key);
  if (kept) return kept;
  meter.add(CALL + source.length);
  const saved = CONSOLE.map((m) => console[m]);
  active = meter;
  meter.pending = null;
  meter.ligatures = meter.textTokens = 0;
  let page: string;
  try {
    for (const m of CONSOLE) console[m] = () => {};
    page = katex.renderToString(source, { ...OPTIONS, displayMode: display });
  } catch (e) {
    if (e instanceof MathCapped) throw e;
    page = "";
  } finally {
    active = null;
    CONSOLE.forEach((m, k) => (console[m] = saved[k]!));
  }
  const texts = page
    ? [...page.matchAll(/>([^<]+)</g)].map((m) =>
        m[1]!.replace(/&(?:amp|lt|gt|quot|#x27);/g, (r) => ESCAPED[r]!),
      )
    : [source];
  meter.cache.set(key, texts);
  return texts;
}
