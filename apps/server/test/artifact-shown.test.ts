import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactKind } from "@agentlee/shared";
import { parse } from "parse5";
import { SaxesParser } from "saxes";
import { markdownHtml } from "../src/artifacts/markdown.js";
import { callShown, readRecorded, showsKnown as judged, versionShowsKnown } from "../src/artifacts/shown.js";
import { OUR_TOOL_PREFIX } from "../src/runtime/lockdown.js";
import { knownMasks, knownSecrets, MAX_KNOWN_LENGTH, scrubKnown } from "../src/secrets/known.js";

/**
 * #423: which documents `showsKnown` finds a whole registered value in once their references are read, and — as many —
 * which it does not. Every value here is made up for the test.
 */
afterEach(() => knownSecrets.clear());

/** As both callers ask: of what the scrub left. */
const showsKnown = (kind: ArtifactKind, content: string) => judged(kind, scrubKnown(content));

type Case = [kind: ArtifactKind, name: string, content: string];
const VALUES = ["Synth&Val_9<x>\"q'z", "Plain_Synth*Value-77", "Ab&copy2Synthetic&lt99"];
const register = (...values: string[]) => values.forEach((v) => knownSecrets.add(v));

const each = (s: string, f: (c: string) => string) => s.replace(/[^A-Za-z0-9]/g, f);
const decimal = (s: string) => each(s, (c) => `&#${c.charCodeAt(0)};`);
const hex = (s: string) => each(s, (c) => `&#x${c.charCodeAt(0).toString(16)};`);
const letters = (s: string) => decimal(s).replace("S", "&#83;").replace("A", "&#x41;");
const slashes = (s: string) => each(s, (c) => `\\${c}`);
const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`;

const shown: Case[] = [];
const notShown: Case[] = [];
VALUES.forEach((s, n) => {
  for (const [how, write] of [
    ["decimal", decimal],
    ["hex", hex],
    ["letters", letters],
  ] as const) {
    const v = write(s);
    const at = `${how} ${n}`;
    shown.push(
      ["html", `text ${at}`, `<p>키 ${v}</p>`],
      ["html", `attribute ${at}`, `<i data-k="${v}">키</i>`],
      ["html", `title ${at}`, `<title>${v}</title>`],
      ["html", `a table's text ${at}`, `<table>${v}<tr><td>칸</table>`],
      ["svg", `text ${at}`, svg(`<text>${v}</text>`)],
      ["svg", `attribute ${at}`, svg(`<g id="${v}"/>`)],
      // XML reads the references of a script and a style too.
      ["svg", `style ${at}`, svg(`<style>/* ${v} */</style>`)],
      ["svg", `script ${at}`, svg(`<script>// ${v}</script>`)],
      ["markdown", `text ${at}`, `키 ${v} 끝`],
      ["markdown", `cell ${at}`, `| 키 |\n|---|\n| ${v} |`],
      ["markdown", `heading ${at}`, `# ${v}`],
    );
    const half = write(s.slice(0, -1));
    const cut = write(s.slice(0, 8));
    const rest = write(s.slice(8));
    notShown.push(
      ["html", `all but its last character ${at}`, `<p>${half}</p>`],
      ["html", `split by a tag ${at}`, `<p>${cut}<b>${rest}</b></p>`],
      ["html", `in two attributes ${at}`, `<i a="${cut}" b="${rest}"></i>`],
      ["html", `references of references ${at}`, `<p>${v.replaceAll("&", "&amp;")}</p>`],
      ["html", `script ${at}`, `<script>const a = '${v}';</script>`],
      ["html", `style ${at}`, `<style>/* ${v} */</style>`],
      ["html", `comment ${at}`, `<!-- ${v} --><p>&amp;</p>`],
      ["svg", `CDATA ${at}`, svg(`<text><![CDATA[${v}]]>&amp;</text>`)],
      ["svg", `comment ${at}`, svg(`<!-- ${v} --><text>&amp;</text>`)],
      ["svg", `split by a tag ${at}`, svg(`<text>${cut}<tspan>${rest}</tspan></text>`)],
      ["markdown", `code ${at}`, `\`${v}\` &amp;`],
      ["markdown", `fence ${at}`, `\`\`\`\n${v}\n\`\`\`\n\n&amp;`],
      ["markdown", `all but its last character ${at}`, half],
      ["code", `code ${at}`, `<p>${v}</p>`],
      ["table", `table ${at}`, JSON.stringify({ columns: ["키"], rows: [[v]] })],
    );
  }
  shown.push(["markdown", `backslashes ${n}`, `키 ${slashes(s)} 끝`]);
  notShown.push(
    ["markdown", `backslashes in code ${n}`, `\`\`\`\n${slashes(s)}\n\`\`\``],
    ["markdown", `backslashes, all but its last character ${n}`, slashes(s.slice(0, -1))],
    // A backslash is only Markdown's: a page shows it.
    ["html", `backslashes ${n}`, `<p>${slashes(s).replaceAll("\\<", "\\&lt;")} &amp;</p>`],
  );
});
// The renderer writes an address with some characters percent-encoded: a value without them is in it as it is.
shown.push(["markdown", "an address", `[키](https://a.example/?k=${decimal(VALUES[1]!)})`]);
// The same letters, each place by its own rule: a text reads `&copy2` and `&lt99`, an attribute keeps them.
const BARE = "Cd©2Synthetic<99";
shown.push(["html", "a text's bare references", "<p>Cd&copy2Synthetic&lt99</p>"]);
notShown.push(["html", "an attribute's bare references", '<a href="?Cd&copy2Synthetic&lt99">키</a>']);

// Each kind by its own reader: XML reads the entities a document declares, and stops at a name it does not have.
shown.push(
  ["html", "a name of HTML's", "<p>Plain&lowbar;Synth&ast;Value-77</p>"],
  [
    "svg",
    "a declared entity",
    `<!DOCTYPE svg [<!ENTITY k "&#80;lain">]>${svg("<text>&k;_Synth*Value-77</text>")}`,
  ],
);
notShown.push(["svg", "a name of HTML's", svg("<text>Plain&lowbar;Synth&ast;Value-77</text>")]);
// Two texts are not joined, by a line ending either.
const LINES = "Synth-line-one\nSynth-line-two";
notShown.push(["html", "in two texts", "<p>Synth-line-one</p><p>Synth-line-two</p>&amp;"]);
// Written as it is: the scrub masks it and the document is saved, as before.
notShown.push(
  ["html", "as it is", `<p>${VALUES[1]} &amp;</p>`],
  ["markdown", "as it is", `${VALUES[1]} \\*`],
);
// A drawn block's own page: what it writes before the source is one text with it.
const SOURCE = "출처: Synth-source-77";
shown.push([
  "markdown",
  "a drawn block",
  `\`\`\`stats\n${JSON.stringify({ items: [{ label: "값", value: "1" }], source: "Synth-source-77" })}\n\`\`\`\n\n&amp;`,
]);

// #602: more documents, of each kind. The value itself, and cut by its last character.
const MORE = "Synth Made 9 up-77";
const moreCases = (v: string, lines: string): [ArtifactKind, string][] => {
  const [cut, rest] = [v.slice(0, 10), v.slice(10)];
  const two = lines.replace("\n", "\r\n");
  return [
    ["markdown", `글 \`${cut}\n${rest.slice(1)}\` 끝`],
    ["markdown", `![${v.slice(0, 6)}**${v.slice(6)}**](https://a.example/a.png)`],
    ["markdown", `> \`\`\`\n> ${lines.replace("\n", "\n> ")}\n> \`\`\``],
    ["html", `<p>${two}</p>`],
    ["html", `<table>${cut}<tr><td>칸</td></tr>${rest}</table>`],
    ["html", `<p>${cut}</b>${rest}</p>`],
    ["svg", svg(`<text>${two}</text>`)],
  ];
};
moreCases(MORE, LINES).forEach(([kind, content], n) => shown.push([kind, `more, case ${n}`, content]));
moreCases(MORE.slice(0, -1), LINES.slice(0, -1)).forEach(([kind, content], n) =>
  notShown.push([kind, `more, all but its last character, case ${n}`, content]),
);

describe("a document that shows a whole known value (#423)", () => {
  it("is found, in each kind, place and way of writing it", () => {
    expect(shown.length).toBeGreaterThanOrEqual(50);
    register(...VALUES, BARE, LINES, SOURCE, MORE);
    for (const [kind, name, content] of shown) {
      expect(scrubKnown(content), name).toBe(content); // the scrub of its text sees none
      expect(showsKnown(kind, content), `${kind} ${name}`).toBe(true);
    }
  });

  it("is not found where no whole value is shown, and never when none is registered", () => {
    expect(notShown.length).toBeGreaterThanOrEqual(shown.length);
    for (const [kind, name, content] of [...shown, ...notShown])
      expect(showsKnown(kind, content), name).toBe(false);
    register(...VALUES, BARE, LINES, SOURCE, MORE);
    for (const [kind, name, content] of notShown)
      expect(showsKnown(kind, content), `${kind} ${name}`).toBe(false);
  });

  it("counts a value registered in pieces only when all of it is there", () => {
    const long = Array.from({ length: 4000 }, (_, i) => `s${i}&`).join("");
    expect(long.length).toBeGreaterThan(MAX_KNOWN_LENGTH);
    register(long);
    const page = (s: string) => `<p>${s.replaceAll("&", "&amp;")}</p>`;
    expect(showsKnown("html", page(long))).toBe(true);
    expect(showsKnown("html", page(long.slice(0, -1)))).toBe(false);
    expect(showsKnown("html", page(long.slice(0, MAX_KNOWN_LENGTH)))).toBe(false);
  });

  it("does not take what the scrub masks to be safe for a value found", () => {
    // The scrub's search gives up on a run this long and masks it unread; the value is not in it.
    register("\\".repeat(200) + "Z-synth");
    expect(knownMasks("\\".repeat(3000) + "끝", { tail: false })).not.toEqual([]);
    expect(showsKnown("html", `<p>${"&#92;".repeat(3000)}끝</p>`)).toBe(false);
  });

  it("agrees with the standard parsers on made-up documents, both ways", () => {
    // mulberry32: the same documents every time.
    let seed = 423;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(a: readonly T[]) => a[Math.floor(rnd() * a.length)]!;
    const values = [
      ...VALUES,
      "K_9*x~Synth[42](z)",
      "p\"q'r<s>t&u;v#1",
      "synth_under_score",
      "a&b&amp;c&d-synth",
      "x\\y_z|w`q$r-synth",
    ];
    register(...values);
    const names: Record<string, string> = {
      "&": "amp",
      "<": "lt",
      ">": "gt",
      '"': "quot",
      _: "lowbar",
      "*": "ast",
      "[": "lbrack",
      "|": "vert",
      "\\": "bsol",
    };
    /** `s`, some of its characters written another way — with or without the `;`, at times not a reference at all. */
    const write = (s: string, often: number) =>
      [...s]
        .map((c) => {
          const letter = /[A-Za-z0-9]/.test(c);
          if (rnd() > (letter ? 0.1 : often)) return c;
          const code = c.charCodeAt(0);
          const end = rnd() < 0.85 ? ";" : "";
          const how = rnd();
          if (how < 0.35) return `&#${code}${end}`;
          if (how < 0.5) return `&#x${code.toString(16)}${end}`;
          if (how < 0.75 && names[c]) return `&${names[c]}${end}`;
          return letter ? c : `\\${c}`;
        })
        .join("");
    const places: Record<"html" | "svg" | "markdown", string[]> = {
      html: [
        "<p>@</p>|<a href=\"@\">x</a>|<i title='@'>x</i>|<textarea>@</textarea>|<script>@</script>|<style>@</style>",
        "<table>@<tr><td>@</table>|<!-- @ -->|<svg><![CDATA[@]]></svg>|<title>@</title>|<b>@<p>@</b>|@",
        "<template>@</template>|<option>@|<noscript>@</noscript>|<plaintext>@",
      ].flatMap((x) => x.split("|")),
      svg: "<text>@</text>|<g id=\"@\"/>|<g id='@'/>|<text><![CDATA[@]]></text>|<!-- @ -->|<style>@</style>|<script>@</script>".split(
        "|",
      ),
      markdown: [
        ...["글 @ 끝", "`@`", "```\n@\n```", "    @", "| a |\n|---|\n| @ |", "[x](https://a.example/?k=@)"],
        ...["[@](https://a.example)", "**@**", "# @", "- @", "> @", "<div>@</div>", "$@$", "@\n==="],
        ...["![@](https://a.example/a.png)", "<https://a.example/@>", "[r]: https://a.example/@\n\n[r]"],
        "글[^1]\n\n[^1]: @",
      ],
    };
    type Node = {
      nodeName: string;
      value?: string;
      data?: string;
      attrs?: { value: string }[];
      content?: Node;
      childNodes?: Node[];
    };
    const htmlTexts = (page: string) => {
      const out: string[] = [];
      const left = [parse(page) as unknown as Node];
      for (let n = left.pop(); n; n = left.pop()) {
        if (n.nodeName === "#text") out.push(n.value!);
        if (n.data !== undefined) out.push(n.data);
        out.push(...(n.attrs ?? []).map((a) => a.value));
        left.push(...(n.content ? [n.content] : []), ...(n.childNodes ?? []));
      }
      return out;
    };
    const svgTexts = (doc: string) => {
      const out: string[] = [];
      const p = new SaxesParser({});
      p.on("error", (e) => {
        throw e;
      });
      p.on("opentag", (t) => out.push(...Object.values(t.attributes).map(String)));
      p.on("text", (t) => out.push(t));
      p.on("cdata", (t) => out.push(t));
      p.on("comment", (t) => out.push(t));
      try {
        p.write(doc).close();
      } catch {
        return undefined; // not XML: the browser shows only what is before the error
      }
      return out;
    };
    const seen: Record<string, number> = {};
    const wrong: string[] = [];
    const rounds = Number(process.env.SHOWN_ROUNDS ?? 1500);
    for (const kind of ["html", "svg", "markdown"] as const)
      for (let i = 0; i < rounds; i++) {
        const value = pick(values);
        const often = pick([0.4, 0.7, 0.95]);
        const fill = () => write(rnd() < 0.2 ? value.slice(0, -1) : value, often);
        let doc = pick(places[kind]).replaceAll("@", fill);
        if (rnd() < 0.3)
          doc += (kind === "markdown" ? "\n\n" : "") + pick(places[kind]).replaceAll("@", fill);
        if (kind === "svg") doc = svg(doc.replace(/&(#?\w+)(?![\w;])/g, "&$1;"));
        const texts =
          scrubKnown(doc) !== doc
            ? undefined // the scrub's own
            : kind === "svg"
              ? svgTexts(doc)
              : htmlTexts(kind === "html" ? doc : markdownHtml(doc));
        if (!texts) continue;
        const want = texts.some((t) => values.some((v) => t.includes(v)));
        const key = `${kind} ${want}`;
        seen[key] = (seen[key] ?? 0) + 1;
        if (showsKnown(kind, doc) !== want) wrong.push(`${key} ${JSON.stringify(doc)}`);
      }
    expect(wrong.slice(0, 5)).toEqual([]);
    for (const kind of ["html", "svg", "markdown"])
      for (const want of [true, false])
        expect(seen[`${kind} ${want}`], `${kind} ${want}`).toBeGreaterThan(50);
  });
});

describe("a stored version's judgement is remembered (#423)", () => {
  const of = (content: string) => ({
    content,
    contentHash: createHash("sha256").update(content).digest("hex"),
  });

  it("by kind and text, until a value is registered or forgotten", () => {
    register(VALUES[1]!);
    // Asked once by every judgement that reads the text.
    const read = vi.spyOn(knownSecrets, "wholes");
    const text = of(`<p>${decimal(VALUES[0]!)}</p>`);
    const ask = (kind: ArtifactKind, shows: boolean, reads: number) => {
      read.mockClear();
      expect(versionShowsKnown(kind, text)).toBe(shows);
      expect(read).toHaveBeenCalledTimes(reads);
    };
    ask("html", false, 1);
    ask("html", false, 0);
    // Another kind reads the same text its own way: as written in code, and in markdown's raw HTML.
    register(VALUES[0]!);
    ask("html", true, 1);
    ask("code", false, 0);
    ask("markdown", false, 1);
    ask("html", true, 0);
    knownSecrets.remove(VALUES[0]!);
    ask("html", false, 1);
    ask("html", false, 0);
    read.mockRestore();
  });

  it("at most so many: past 4,096 all are forgotten, up to there none", () => {
    register(VALUES[0]!);
    const read = vi.spyOn(knownSecrets, "wholes");
    const texts = Array.from({ length: 4097 }, (_, i) => of(`<p>&amp; ${i}</p>`));
    for (const t of texts) versionShowsKnown("html", t);
    expect(read).toHaveBeenCalledTimes(4097);
    versionShowsKnown("html", texts[4096]!);
    expect(read).toHaveBeenCalledTimes(4098);
    versionShowsKnown("html", texts[4096]!);
    expect(read).toHaveBeenCalledTimes(4098);
    versionShowsKnown("html", texts[0]!);
    expect(read).toHaveBeenCalledTimes(4099);
    read.mockRestore();
  });
});

describe("the kind of the document a call changes (#543)", () => {
  it("is asked for once, and only where the call's text could be read by it", () => {
    register(VALUES[0]!);
    const kindOf = vi.fn<(id: string) => ArtifactKind | undefined>(() => "html");
    const at = decimal(VALUES[0]!);
    const asked = (name: string, input: object) => {
      kindOf.mockClear();
      const shown = callShown(name, input, kindOf);
      return [shown !== input, kindOf.mock.calls];
    };
    const of = { artifactId: "a" };
    expect(asked("artifact_update", { ...of, content: `<p>${at}</p>` })).toEqual([true, [["a"]]]);
    expect(asked("artifact_update", { ...of, content: "<p>가 &amp; 나</p>" })).toEqual([false, [["a"]]]);
    expect(asked("artifact_update", { ...of, content: "<p>가</p>" })).toEqual([false, [["a"]]]);
    expect(asked("artifact_update", { ...of, slides: ["가 &amp; 나", "```\n글", at] })).toEqual([true, []]);
    expect(asked("artifact_update", { ...of, slides: ["가 &amp; 나", `\`${at}\``] })).toEqual([false, []]);
    // Such calls are refused: every kind that is read.
    expect(asked("artifact_update", { ...of, kind: "code", content: at })).toEqual([true, []]);
    expect(asked("artifact_update", { artifactId: ["a"], content: at })).toEqual([true, []]);
    expect(asked("artifact_create", { ...of, kind: "code", content: at })).toEqual([false, []]);
    expect(asked("artifact_create", { ...of, kind: "html", content: at })).toEqual([true, []]);
    expect(asked("artifact_read", { ...of, content: at })).toEqual([false, []]);
    knownSecrets.clear();
    expect(asked("artifact_update", { ...of, content: at })).toEqual([false, []]);
  });
});

describe("the call of a document that shows a known value (#602)", () => {
  const cases = moreCases(MORE, LINES);
  const cut = moreCases(MORE.slice(0, -1), LINES.slice(0, -1));
  const withheldOf = (input: object) => callShown("artifact_create", input, () => undefined) !== input;

  it("is recorded without its text", () => {
    register(MORE, LINES);
    for (const [kind, content] of cases) expect(withheldOf({ kind, content }), content).toBe(true);
    for (const [kind, content] of cut) expect(withheldOf({ kind, content }), content).toBe(false);
  });

  it("is recorded without its slides", () => {
    register(MORE, LINES);
    const slidesOf = (list: typeof cases) =>
      list.flatMap(([kind, s]) => (kind === "markdown" ? [["# 하나", s]] : []));
    expect(slidesOf(cases)).toHaveLength(3);
    for (const slides of slidesOf(cases)) expect(withheldOf({ kind: "html", slides }), slides[1]).toBe(true);
    for (const slides of slidesOf(cut)) expect(withheldOf({ kind: "html", slides }), slides[1]).toBe(false);
  });
});

describe("the record of a tool's answer (#545)", () => {
  const fields =
    "artifactId kind version latestVersion language url chars offset next hint title error".split(" ");
  const answer = {
    ...Object.fromEntries(fields.map((k, i) => [k, i])),
    content: "글",
    text: "글",
    pages: ["글"],
  };

  it("has the fields the tool's answer names, in their order, and no other, for its two names", () => {
    for (const name of ["artifact_read", `${OUR_TOOL_PREFIX}artifact_read`]) {
      expect(Object.keys(readRecorded(name, answer) as object)).toEqual(fields);
      expect(Object.values(readRecorded(name, answer) as object)).toEqual(fields.map((_, i) => i));
      for (const other of [null, undefined, "글", "", 1, true, ["글"], []])
        expect(readRecorded(name, other), JSON.stringify(other)).toBeNull();
      expect(readRecorded(name, {})).toEqual({});
    }
  });

  it("is another tool's as it came, and of no known tool nothing", () => {
    for (const name of [
      "",
      "artifact_read_2",
      "artifact_create",
      "mcp__other__artifact_read",
      "Artifact_read",
    ])
      for (const output of [answer, "글", ["글"], null])
        expect(readRecorded(name, output), name).toBe(output);
    for (const output of [answer, "글", ["글"], 1, null, undefined])
      expect(readRecorded(undefined, output)).toBeNull();
  });
});
