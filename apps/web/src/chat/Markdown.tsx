import {
  createContext,
  memo,
  type ComponentPropsWithoutRef,
  useContext,
  useEffect,
  useMemo,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { splitBlocks } from "./blocks.js";
import { rehypeListMarkers } from "./list-markers.js";
import { CopyButton } from "./CopyButton.js";
import { fenceClosed } from "./mermaid.js";
import { MermaidBlock } from "./MermaidBlock.js";
import { GFM_OPTIONS, type CalloutType, type Catalogued, type TextRange } from "@agentlee/shared";
import {
  CITATION_MISSING_MARK,
  catalogued,
  figureNumber,
  inOrder,
  isBreakTag,
  isVisualLang,
  keepSourcePositions,
} from "@agentlee/shared";
import { AnswerFigures, FigurePending, WebFigure } from "./WebFigure.js";
import { remarkCallouts } from "./visual/callout.js";
import { Callout, CalloutTitle, VisualFence } from "./visual/VisualBlock.js";
import { rehypeCitationMarkers, rehypeMissingMarks } from "../citations/markdown.js";
import { markEffect } from "../citations/marks.js";
import "katex/dist/katex.min.css";

/**
 * Model output → safe markdown (FR-3.2): GFM tables, code blocks with highlight + copy, KaTeX math, links in a
 * new tab. Model output is untrusted: raw HTML is shown as text (never parsed), URLs are limited to http(s),
 * mailto and in-page links, images are shown as links (no request to wherever the model points), and KaTeX
 * runs with `trust: false` (no \href / \url / \htmlClass …).
 */

type HastNode = {
  type: string;
  value?: string;
  children?: HastNode[];
  tagName?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
};

/** The markdown of the block being rendered: a code block reads its own source (fences included) from it. */
const BlockText = createContext("");
/**
 * Charts, cards and callouts (#265, R7): drawn only where they belong — an assistant's answer and a markdown artifact
 * (`on`); a user's message and a code artifact keep the code block. `live`: this block is the growing end of a reply
 * still being written (R5) — an unfinished visual block there is a placeholder, anywhere else it is code with a reason.
 */
const VisualMode = createContext<{ on: boolean; live: boolean }>({ on: false, live: false });
type MdNode = { type: string; value?: string; children?: MdNode[]; data?: object };

/**
 * remark plugin: raw HTML nodes become plain text, so `<img onerror=…>` is shown, not parsed. `<br>` in a table cell is
 * drawn as an empty `br` (#598) — not a markdown `break`, after which the renderer trims the next text, code too.
 */
function remarkHtmlAsText() {
  const walk = (node: MdNode, cell: boolean) => {
    if (node.type === "html") {
      node.type = "text";
      if (cell && isBreakTag(node.value ?? "")) node.data = { hName: "br", hChildren: [] };
    }
    node.children?.forEach((c) => walk(c, cell || node.type === "tableCell"));
  };
  return (tree: MdNode) => walk(tree, false);
}

const SAFE_URL = /^(https?:|mailto:)/i;
/** Only http(s), mailto, in-page and relative links survive; anything else (javascript:, data:, …) is dropped. */
export function safeUrl(url: string): string {
  const u = url.trim();
  // Browsers ignore tabs/newlines and leading control characters in schemes ("java\tscript:"): judge without them.
  // eslint-disable-next-line no-control-regex
  const bare = u.replace(/[\u0000- \u007f]/g, "");
  if (SAFE_URL.test(bare)) return u;
  if (/^[a-z][a-z0-9+.-]*:/i.test(bare)) return "";
  // A colon before any / ? # would make it a scheme after all ("javascript&colon;" is decoded before here).
  if (/^[^/?#]*:/.test(bare)) return "";
  return u;
}

function hastText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(hastText).join("");
}

/**
 * Whether a code block of a streaming reply is still open at the end of what has arrived (#265 reviews 4–5):
 * `block` the markdown block, `[start, end)` the code node's span. After its end only the line being written may
 * follow — the rest of its own last line blank, then (at most) the start of one more line that is still the fence's
 * own container prefix (`> ` of the same quote, a list item's indentation) so far. A complete line after it (a blank
 * one — any line break: LF, CRLF, CR — or other text), or a line that starts another container (a new top-level
 * quote after a list item's fence), has ended it.
 */
export function openEnd(block: string, start: number, end: number, known?: readonly Container[]): boolean {
  const lineStart = Math.max(block.lastIndexOf("\n", start - 1), block.lastIndexOf("\r", start - 1)) + 1;
  // The fence's containers: as the parse placed it (`rehypeFenceContainers` — a list item begun on an earlier line
  // counts, #265 review 8), else read from its opening line as markdown reads it.
  const stack = known ?? containerStack(block.slice(lineStart, start));
  let parts = block.slice(end).split(/\r\n|\r|\n/);
  if (!(end > 0 && /[\r\n]/.test(block[end - 1]!))) {
    if (/\S/.test(parts[0]!)) return false; // the rest of the block's own last line
    parts = parts.slice(1);
  }
  if (parts.length > 1) return false; // a whole line after the block
  return continues(stack, parts[0] ?? "");
}

type Container = { kind: "list"; col: number } | { kind: "quote" };

type HastEl = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastEl[];
  position?: { start: { column?: number; offset?: number } };
};

/**
 * rehype plugin (#265 review 8): each code block's containers from its ancestry in the parse — every list item it is
 * in (its content column: where the item's first child starts) and every quote (a callout is one) — as
 * `data-containers` on its `pre` (`l4,q`): what a streaming line must keep to still continue it.
 */
export function rehypeFenceContainers() {
  return () => (tree: HastEl, file: { value?: unknown }) => {
    const src = typeof file.value === "string" ? file.value : "";
    const walk = (node: HastEl, stack: Container[]) => {
      for (const c of node.children ?? []) {
        if (c.type !== "element") continue;
        let next = stack;
        if (c.tagName === "li") {
          const at = c.position?.start.offset;
          if (at !== undefined) {
            // The item's content column as markdown counts it (#265 review 9: a task item's `[x] ` is content, not
            // indentation): its marker and the 1–4 spaces after it (one when the line goes on with more, or ends),
            // from where its parents' content begins on its line.
            let lineStart = Math.max(src.lastIndexOf("\n", at - 1), src.lastIndexOf("\r", at - 1)) + 1;
            // The block's first line: a U+FEFF that begins it is the parser's byte order mark — no column (#370).
            if (lineStart === 0 && src.charCodeAt(0) === 0xfeff) lineStart = 1;
            const before = src.slice(lineStart, at);
            const parent = consumed(stack, before, false);
            const m = /^([-*+]|\d{1,9}[.)])([ \t]*)/.exec(src.slice(at));
            // A footnote's definition (shown as an item of the footnote list): its lines go on indented four columns.
            if (!m && parent !== null && parent !== Infinity && /^\[\^[^\]\s]+\]:/.test(src.slice(at)))
              next = [...stack, { kind: "list", col: before.length - parent + 4 }];
            if (m && parent !== null && parent !== Infinity) {
              const lead = before.length - parent; // the item's own indentation inside its parent (no tabs here)
              const spaces = m[2]!.length;
              const lineEnds = /^(?:[ \t]*)(?:\r|\n|$)/.test(src.slice(at + m[1]!.length));
              const gap = lineEnds || spaces < 1 || spaces > 4 ? 1 : spaces;
              next = [...stack, { kind: "list", col: lead + m[1]!.length + gap }];
            }
          }
        } else if (c.tagName === "blockquote" || (c.tagName === "aside" && c.properties?.dataCallout)) {
          next = [...stack, { kind: "quote" }];
        } else if (c.tagName === "pre") {
          (c.properties ??= {}).dataContainers = stack
            .map((k) => (k.kind === "quote" ? "q" : `l${k.col}`))
            .join(",");
        }
        walk(c, next);
      }
    };
    walk(tree, []);
  };
}

/** `data-containers` read back (`l4,q` → a list item at column 4, then a quote). */
function parseContainers(s: unknown): Container[] | undefined {
  if (typeof s !== "string") return undefined;
  return s
    .split(",")
    .filter(Boolean)
    .map((t): Container => (t === "q" ? { kind: "quote" } : { kind: "list", col: Number(t.slice(1)) }));
}

/**
 * The containers an opening line's prefix opens (#265 review 7): a list item (`-`, `10.` …) whose content starts at
 * column `col`, a quote (`>` after at most three spaces, one space after it its own) — in order, nested as written.
 */
function containerStack(prefix: string): Container[] {
  const out: Container[] = [];
  let i = 0;
  for (;;) {
    let j = i;
    while (prefix[j] === " " && j - i < 3) j++;
    const list = /^([-*+]|\d{1,9}[.)])( {1,4}|$)/.exec(prefix.slice(j));
    if (list) {
      // The content column relative to where this container began (its parents' content).
      out.push({ kind: "list", col: j - i + list[0].length });
      i = j + list[0].length;
    } else if (prefix[j] === ">") {
      i = j + 1;
      if (prefix[i] === " ") i++;
      out.push({ kind: "quote" });
    } else return out;
  }
}

/**
 * Whether the line being written (`line`, possibly unfinished) still continues those containers: a list item's
 * indentation, then each quote's `>` (after at most three spaces) — so far, with nothing else. A line that leaves a
 * container (a top-level `> ` after a list item's fence) or holds other text does not.
 */
function continues(stack: readonly Container[], line: string): boolean {
  return consumed(stack, line) !== null;
}

/**
 * The column after `line` has passed through `stack`'s containers (a list item: its content column, counted from its
 * parent's content, tabs to the next multiple of four; a quote: `>` after at most three spaces and one space after
 * it) — `Infinity` when the line ends while still on them (still being written), null when it leaves one or holds
 * other text.
 */
function consumed(stack: readonly Container[], line: string, rest = true): number | null {
  let i = 0;
  let col = 0;
  const adv = () => {
    col = line[i] === "\t" ? col + 4 - (col % 4) : col + 1;
    i++;
  };
  for (const c of stack) {
    const base = col;
    if (c.kind === "list") {
      while (i < line.length && col - base < c.col && (line[i] === " " || line[i] === "\t")) adv();
      // Still inside its indentation (#265 review 10: an indentation consumed exactly goes on to the next container).
      if (col - base < c.col) return i === line.length ? Infinity : null;
    } else {
      while (i < line.length && line[i] === " " && col - base < 3) adv();
      if (i === line.length) return Infinity;
      if (line[i] !== ">") return null;
      adv();
      if (line[i] === " " || line[i] === "\t") adv();
    }
  }
  if (rest && /\S/.test(line.slice(i))) return null;
  return col;
}

/**
 * rehype plugin (#307): a top-level paragraph that is only a figure marker (`[그림 N]`) gets `data-figure` — where the
 * answer's own picture N stands (`FigureSlot`). Nothing inside a list, a quote, a table or code is one.
 */
export function rehypeFigureMarks() {
  return (tree: HastEl) => {
    for (const c of tree.children ?? []) {
      if (c.type !== "element" || c.tagName !== "p" || c.children?.length !== 1) continue;
      const t = c.children[0] as HastNode;
      if (t.type !== "text") continue;
      const n = figureNumber(t.value ?? "");
      if (n !== undefined) (c.properties ??= {}).dataFigure = n;
    }
  };
}

/**
 * A marked paragraph (#307): the answer's picture N (its own `file_ref` figure — never another answer's, never an
 * address in the text), a placeholder while the answer is still being written, or the paragraph as it is.
 */
function FigureSlot({ n, children, ...rest }: { n: number } & ComponentPropsWithoutRef<"p">) {
  const ctx = useContext(AnswerFigures);
  const fig = ctx?.figures.get(n);
  if (fig) return <WebFigure fig={fig} />;
  if (ctx?.pending) return <FigurePending n={n} />;
  return <p {...rest}>{children}</p>;
}

type Fence = {
  lang: string | undefined;
  text: string;
  /** Its own markdown, fences included, and the block of the answer it stands in. */
  md: string;
  block: string;
  visual: { on: boolean; live: boolean };
  node: HastNode | undefined;
  mark: { className?: string; target?: string } | undefined;
  children: ReactNode;
};
/** The blocks drawn from a fence (#608): the first that takes it draws it, else it is code. A new one goes in here. */
const BLOCKS: readonly Catalogued<(f: Fence) => ReactElement | undefined>[] = [
  catalogued("visual", ({ lang, text, md, block, visual, node, mark, children }) => {
    if (!visual.on || !isVisualLang(lang)) return undefined;
    const at = node?.position;
    return (
      <VisualFence
        lang={lang}
        source={text}
        closed={fenceClosed(md, text)}
        // Live only while nothing after it has ended it (#265 review): after the block's end only whitespace and no
        // blank line — a single line break inside a quote may still be followed by its next `> ` line; a blank line or
        // any other text after it means the quote (and the fence in it) is over.
        live={
          visual.live &&
          at?.start.offset !== undefined &&
          at.end.offset !== undefined &&
          openEnd(
            block,
            at.start.offset,
            at.end.offset,
            parseContainers((node as HastEl | undefined)?.properties?.dataContainers),
          )
        }
        code={children}
        mark={mark}
      />
    );
  }),
  // Drawn only once the closing fence has arrived (a streaming reply shows the code until then, #182).
  catalogued("mermaid", ({ lang, text, md, children }) =>
    lang === "mermaid" ? (
      <MermaidBlock source={text} closed={fenceClosed(md, text)} code={children} />
    ) : undefined,
  ),
];

function CodeBlock({
  children,
  node,
  mark,
}: {
  children?: ReactNode;
  node: HastNode | undefined;
  /** A missing-citation mark on this block (`rehypeMissingMarks`: a drawn chart or card, #265 R2). */
  mark?: { className?: string; target?: string } | undefined;
}) {
  const code = node?.children?.find((c) => c.tagName === "code") as
    (HastNode & { properties?: { className?: unknown } }) | undefined;
  const classes = code?.properties?.className;
  const lang = (Array.isArray(classes) ? classes : [])
    .map(String)
    .find((c) => c.startsWith("language-"))
    ?.slice("language-".length);
  const text = hastText(code).replace(/\n$/, "");
  const block = useContext(BlockText);
  const visual = useContext(VisualMode);
  const at = node?.position;
  const md =
    at?.start.offset !== undefined && at.end.offset !== undefined
      ? block.slice(at.start.offset, at.end.offset)
      : "";
  const fence: Fence = { lang, text, md, block, visual, node, mark, children };
  for (const { item: view } of BLOCKS) {
    const drawn = view(fence);
    if (drawn) return drawn;
  }
  return (
    <div className="codeblk">
      <div className="ch">
        <span>{lang ?? "code"}</span>
        <CopyButton text={text} label="코드 복사" />
      </div>
      <pre>{children}</pre>
    </div>
  );
}

const components: Components = {
  // A figure marker's paragraph (#307, `rehypeFigureMarks`): the answer's picture in its place.
  p: ({ node, children, ...props }) => {
    const n = (node as HastEl | undefined)?.properties?.dataFigure;
    if (typeof n !== "number") return <p {...props}>{children}</p>;
    const rest: Record<string, unknown> = { ...props };
    delete rest["data-figure"];
    return (
      <FigureSlot n={n} {...(rest as ComponentPropsWithoutRef<"p">)}>
        {children}
      </FigureSlot>
    );
  },
  a: ({ href, children }) =>
    href ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span className="badlink">{children}</span>
    ),
  img: ({ src, alt }) =>
    typeof src === "string" && src ? (
      <a href={src} target="_blank" rel="noopener noreferrer" className="imglink">
        🖼 {alt || "그림"}
      </a>
    ) : (
      <span className="badlink">🖼 {alt || "그림"}</span>
    ),
  pre: ({ node, children, ...props }) => {
    const p = props as Record<string, unknown>;
    const target = p["data-cite-missing"];
    return (
      <CodeBlock
        node={node as HastNode | undefined}
        mark={
          typeof p.className === "string"
            ? { className: p.className, ...(typeof target === "string" ? { target } : {}) }
            : undefined
        }
      >
        {children}
      </CodeBlock>
    );
  },
  // A callout (#265, `remarkCallouts` — only where visual blocks are on): icon and title, then its content.
  aside: ({ node, children, ...props }) => {
    void node;
    const p = props as Record<string, unknown>;
    const type = p["data-callout"];
    const { className, ...rest } = p;
    void className;
    return typeof type === "string" ? (
      <Callout type={type as CalloutType} rest={rest}>
        {children}
      </Callout>
    ) : (
      <aside>{children}</aside>
    );
  },
  // A callout's title (#265, `remarkCallouts`).
  header: ({ node, children, ...props }) => {
    void node;
    const p = props as Record<string, unknown>;
    const type = p["data-callout-title"];
    return typeof type === "string" ? (
      <CalloutTitle type={type as CalloutType} rest={p}>
        {children}
      </CalloutTitle>
    ) : (
      <header>{children}</header>
    );
  },
  table: ({ children, ...props }) => {
    // A table without a citation (#202, `rehypeMissingMarks`): marked as a whole, the ⚠️ above it when it is
    // its range's focus target (a table continuing a range from an earlier part only gets the bar).
    const p = props as Record<string, unknown>;
    const target = p["data-cite-missing"];
    return String(p.className ?? "").includes("cite-missing-block") ? (
      <div
        className="cite-missing-block cite-missing-table"
        {...(typeof target === "string"
          ? { "data-cite-missing": target, "data-testid": "citation-missing", tabIndex: -1 }
          : {})}
      >
        {typeof target === "string" && (
          <span
            className="cite-missing-badge"
            role="img"
            aria-label={CITATION_MISSING_MARK}
            title={CITATION_MISSING_MARK}
          >
            ⚠️
          </span>
        )}
        <div className="tablewrap">
          <table>{children}</table>
        </div>
      </div>
    ) : (
      <div className="tablewrap">
        <table>{children}</table>
      </div>
    );
  },
};

/**
 * remark plugin (#370): a block that begins with U+FEFF — which the parser skips as a byte order mark — keeps its
 * source's positions, by the rule the server's citation check uses (`keepSourcePositions`): its chips, marked
 * paragraphs, code blocks and callouts are found where they are written. First, before anything reads a position.
 */
function remarkSourcePositions() {
  return (tree: Parameters<typeof keepSourcePositions>[0], file: { value?: unknown }) =>
    keepSourcePositions(tree, typeof file.value === "string" ? file.value : "");
}

type Plugin = NonNullable<ComponentProps<typeof ReactMarkdown>["rehypePlugins"]>[number];
/**
 * The steps that read a text, in order, each by the name of what it shows (#608): a new mark's step goes in here. Only
 * the lists with the names have a name of their own; the library's arrays, which it wants writable, are made where it
 * takes them.
 */
const remarkSteps: readonly Catalogued<Plugin>[] = [
  catalogued("md.positions", remarkSourcePositions),
  catalogued("md.base", [remarkGfm, GFM_OPTIONS]),
  catalogued("md.math", remarkMath),
  catalogued("md.html", remarkHtmlAsText),
];
const remarkVisualSteps: readonly Catalogued<Plugin>[] = [
  ...remarkSteps,
  catalogued("visual", remarkCallouts),
];
const rehypeSteps: readonly Catalogued<Plugin>[] = [
  // While every element still has its source position (#265 review 8).
  catalogued("visual", rehypeFenceContainers()),
  // Figure markers (#307): top-level paragraphs only.
  catalogued("picture", rehypeFigureMarks),
  catalogued("md.math", [
    rehypeKatex,
    { throwOnError: false, trust: false, strict: "ignore", output: "htmlAndMathml" },
  ]),
  catalogued("md.highlight", [rehypeHighlight, { detect: false }]),
  // Each numbered list's marker width as a style variable (#261): only `ol` gets `--marker-digits`.
  catalogued("md.base", rehypeListMarkers),
];

/**
 * Citation markers of a finished answer (#25): which `[n]` are citations, and how one is drawn. Without it the
 * text renders exactly as before. `missing` (#202): the note's ranges of paragraphs without a citation (in the
 * answer text), marked in place with the answer's `markId`.
 */
export type MarkdownCite = {
  numbers: ReadonlySet<number>;
  render: (ns: number[]) => ReactNode;
  missing?: readonly TextRange[];
  markId?: string;
  /** The server's marker positions in the answer text (#202 review 3차): only these `[n]` become chips. */
  markers?: readonly { start: number; n: number }[];
};

/** One block; memoised on its text, so finished blocks are not parsed again while the reply streams. */
export const MarkdownBlock = memo(function MarkdownBlock({
  text,
  cite,
  offset = 0,
  visual = false,
  live = false,
}: {
  text: string;
  cite?: MarkdownCite;
  /** Where this block starts in the answer text (the note's ranges point into it). */
  offset?: number;
  /** Charts, cards and callouts drawn (#265: answers and markdown artifacts only). */
  visual?: boolean;
  /** The growing end of a reply being written (#265 R5). */
  live?: boolean;
}) {
  const withCite = useMemo(
    (): { rehype: readonly Catalogued<Plugin>[]; components: Components } | undefined =>
      cite
        ? {
            rehype: [
              // First, while every element still has its source position (#202 review 2차).
              ...(cite.missing?.length && cite.markId
                ? [
                    catalogued(
                      "md.missing",
                      rehypeMissingMarks(cite.missing, offset, offset + text.length, cite.markId),
                    ),
                  ]
                : []),
              ...rehypeSteps,
              catalogued(
                "md.citation",
                rehypeCitationMarkers(
                  cite.numbers,
                  cite.markers ? { offset, markers: cite.markers, source: text } : undefined,
                ),
              ),
            ],
            components: {
              ...components,
              sup: ({ node, children }: { node?: unknown; children?: ReactNode }) => {
                const n = (node as { properties?: { dataCiteN?: unknown } } | undefined)?.properties
                  ?.dataCiteN;
                // One chip for markers side by side (#150): "1,3".
                return typeof n === "string" && /^\d+(,\d+)*$/.test(n) ? (
                  cite.render(n.split(",").map(Number))
                ) : (
                  <sup>{children}</sup>
                );
              },
            } as Components,
          }
        : undefined,
    [cite, offset, text],
  );
  // Its marks are drawn — or gone again (review 2차): the answer's summary line checks for them either way.
  const marked = !!(cite?.missing?.length && cite.markId);
  useEffect(() => markEffect(marked), [marked, withCite]);
  const mode = useMemo(() => ({ on: visual, live }), [visual, live]);
  return (
    <BlockText.Provider value={text}>
      <VisualMode.Provider value={mode}>
        <ReactMarkdown
          remarkPlugins={useMemo(() => inOrder(...(visual ? remarkVisualSteps : remarkSteps)), [visual])}
          rehypePlugins={useMemo(() => inOrder(...(withCite?.rehype ?? rehypeSteps)), [withCite])}
          components={withCite?.components ?? components}
          urlTransform={safeUrl}
          skipHtml={false}
        >
          {text}
        </ReactMarkdown>
      </VisualMode.Provider>
    </BlockText.Provider>
  );
});

const Markdown = memo(function Markdown({
  text,
  cite,
  offset = 0,
  visual = false,
  live = false,
}: {
  text: string;
  cite?: MarkdownCite;
  /** Where this text starts in the answer text (text parts joined, #202). */
  offset?: number;
  /** Charts, cards and callouts drawn (#265, R7). */
  visual?: boolean;
  /** This text is still growing (the last text part of a streaming reply): its last block is live (R5). */
  live?: boolean;
}) {
  const blocks = splitBlocks(text);
  // Where each block starts in the answer text: one pass.
  const starts: number[] = [];
  for (let i = 0, at = offset; i < blocks.length; at += blocks[i]!.length, i++) starts.push(at);
  return (
    <div className="md">
      {blocks.map((b, i) => (
        <MarkdownBlock
          key={i}
          text={b}
          offset={starts[i]!}
          visual={visual}
          live={live && i === blocks.length - 1}
          {...(cite ? { cite } : {})}
        />
      ))}
    </div>
  );
});

export default Markdown;
