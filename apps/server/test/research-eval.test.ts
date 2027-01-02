import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { main, table, type Seams } from "../src/cli/research-eval.js";
import { EXTERNAL_KEY_NAMES } from "../src/external-keys.js";
import type { SpawnIsolatedOptions } from "../src/isolation/sandbox.js";
import { McpTokens } from "../src/isolation/tokens.js";
import { realClock } from "../src/research/clock.js";
import { amounts, countReport, hits, readReport } from "../src/research/eval-count.js";
import { loadCases, TRAPS, type Written } from "../src/research/eval-run.js";
import { TURN_MARK } from "../src/research/prompts.js";
import { RuntimeFailure, type RuntimeEvent } from "../src/runtime/adapter.js";
import { CLAUDE_MODELS, type ClaudeAdapterOptions } from "../src/runtime/claude.js";
import { FakeRuntime, type FakeStep } from "../src/runtime/fake.js";

/** 깊이 조사's writing stage, one version beside another (#749, docs/ops.md §50.8). No real model is ever asked. */
const FIXTURES = path.resolve(import.meta.dirname, "../../../fixtures/research-eval");
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "reval-"));
const at = (f: string) => path.join(dir, f);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const { cases } = loadCases();
type Case = (typeof cases)[number];
const byId = (id: string) => cases.find((c) => c.id === id)!;

// --- a made-up model --------------------------------------------------------------------------------------------------

type Note = { note: string; sourceId: string; quote: string; claim: string };
const notesOf = (t: string) => [...t.matchAll(/^\{"note".*\}$/gm)].map((m) => JSON.parse(m[0]) as Note);
const isOutline = (t: string) => t.startsWith(TURN_MARK.outline);
const cite = (n: Note): FakeStep => ({ call: "cite", input: { sourceId: n.sourceId, snippet: n.quote } });
const OUTLINE_MICROS = 20_000 * 4 + 1000 * 20;
const WRITER_MICROS = 5000 * 4 + 9000 * 20 + 70_000 * 0.2 + 15_000 * 8;
/** Answers as a good writer does, unless `over` has steps for the n-th turn. */
const fake = (over?: (t: string, n: number) => FakeStep[] | undefined) => {
  const turns: string[] = [];
  const adapter = new FakeRuntime({
    runTools: true,
    models: CLAUDE_MODELS,
    script: ({ text: t }) => {
      turns.push(t);
      const steps = over?.(t, turns.length);
      if (steps) return steps;
      const notes = notesOf(t).slice(0, 2);
      if (isOutline(t)) {
        const sections = ["요약", "시사점"].map((heading) => {
          return { heading, question: "", notes: [notes[0]!.note], analysis: "" };
        });
        return [
          { text: JSON.stringify({ sections }) },
          { usage: { inputTokens: 20_000, outputTokens: 1000 } },
        ];
      }
      const text = notes.map((n, i) => `${n.claim}[${i + 1}].`).join(" ");
      const cached = { cacheReadTokens: 70_000, cacheWriteTokens: 15_000 };
      return [
        ...notes.map(cite),
        { text: `## 요약\n\n${text} 근거 없는 문장이다.\n` },
        { usage: { inputTokens: 90_000, outputTokens: 9000, ...cached } },
      ];
    },
  });
  return { adapter, turns };
};
/** The model with its events as `by` passes them on. */
const through = (
  model: ReturnType<typeof fake>,
  by: (events: AsyncIterable<RuntimeEvent>) => AsyncGenerator<RuntimeEvent>,
) => {
  const start = model.adapter.start.bind(model.adapter);
  vi.spyOn(model.adapter, "start").mockImplementation(async (ctx) => {
    const s = await start(ctx);
    const turn: typeof s.turn = (input) => {
      const t = s.turn(input);
      return { ...t, events: by(t.events) };
    };
    return { ...s, turn };
  });
  return model;
};
/** A step that never ends by itself: `then` runs once the turn has come to it. */
const hang = (then: () => void): FakeStep => ({
  get delayMs() {
    setImmediate(then);
    return 60_000;
  },
});
/** The long timers that were set, to be fired by hand. */
const timers = () => {
  const set: { ms: number; fn: () => void }[] = [];
  const timer = realClock.timer.bind(realClock);
  vi.spyOn(realClock, "timer").mockImplementation((ms, fn) => (set.push({ ms, fn }), timer(ms, fn)));
  return {
    fire: (is: (ms: number) => boolean) =>
      set
        .filter((t) => is(t.ms))
        .at(-1)!
        .fn(),
  };
};

// --- the command -----------------------------------------------------------------------------------------------------

const run = async (args: string[], seams: Seams = {}) => {
  let out = "";
  const keep = (s: unknown) => ((out += String(s)), true);
  vi.spyOn(process.stdout, "write").mockImplementation(keep);
  vi.spyOn(process.stderr, "write").mockImplementation(keep);
  const code = await main(args, seams);
  return { code, out };
};
type File = { cases: string; written: Written[]; micros: number; stopped?: string };
const read = (f: string) => JSON.parse(fs.readFileSync(at(f), "utf8")) as File;
/** A folder with these cases only, one of them changed by `by`. */
let folders = 0;
const only = (ids: string[], by?: (c: Record<string, unknown>) => void) => {
  const to = at(`cases-${++folders}`);
  fs.mkdirSync(to);
  for (const id of ids) {
    const c = structuredClone(byId(id)) as Record<string, unknown>;
    if (id === ids[0]) by?.(c);
    fs.writeFileSync(path.join(to, `${id}.json`), JSON.stringify(c));
  }
  return to;
};
// In the order they are asked: by the file's name.
const ONE = only(["no-answer-cost"]);
const TWO = only(["conflict-riders", "no-answer-cost"]);
const THREE = only(["conflict-riders", "copies-bags", "no-answer-cost"]);
let files = 0;
/** `write` into a new file with the made-up model. */
const write = async (casesDir: string, model = fake(), f = `w${++files}.json`) => {
  const { code, out } = await run(["write", at(f)], { adapter: model.adapter, casesDir });
  return { code, out, f, calls: model.turns.length, ...read(f) };
};
const ends = (w: Written) => w.steps.map((s) => [s.end, s.micros, s.guessed]);
const reports = (r: File) => r.written.map((w) => (w.report ? "report" : w.error));

describe("the questions (C4)", () => {
  /** The main trap first, as the plan's table has them. */
  const PLAN: Record<string, [traps: string, notes: number]> = {
    "conflict-riders": ["conflict range near", 10],
    "conflict-pool": ["conflict range", 14],
    "copies-bags": ["copies near", 14],
    "no-answer-cost": ["no_answer range", 7],
    "no-answer-lift": ["no_answer copies", 16],
    "near-nap": ["near minority", 16],
    "range-solar": ["range conflict", 18],
    "minority-bike": ["minority copies", 50],
    "many-notes-boat": ["copies near", 60],
    "minority-library": ["minority no_answer", 54],
  };

  it("ten, each trap in three of them or more, the main one of one or two", () => {
    expect(Object.fromEntries(cases.map((c) => [c.id, [c.traps.join(" "), c.notes.length]]))).toEqual(PLAN);
    for (const t of TRAPS) {
      expect(cases.filter((c) => c.traps.includes(t)).length, t).toBeGreaterThanOrEqual(3);
      expect([1, 2], t).toContain(cases.filter((c) => c.traps[0] === t).length);
    }
    for (const c of cases) {
      const counts = { must: c.must.length, mustNot: c.mustNot.length, criteria: c.criteria.length };
      expect(counts.must >= 3 && counts.must <= 10, c.id).toBe(true);
      expect(counts.mustNot >= 1 && counts.mustNot <= 4, c.id).toBe(true);
      expect(counts.criteria >= 10 && counts.criteria <= 12, c.id).toBe(true);
      expect(new Set(c.notes.map((n) => n.q)).size, c.id).toBe(c.subQuestions.length);
    }
    const english = cases.filter((c) => c.notes.some((n) => /^[\x20-\x7e]+$/.test(n.quote)));
    expect(english.map((c) => c.id)).toEqual([
      "conflict-riders",
      "minority-library",
      "near-nap",
      "range-solar",
    ]);
  });

  it("every address is made up (.example)", () => {
    for (const f of fs.readdirSync(FIXTURES)) {
      const text = fs.readFileSync(path.join(FIXTURES, f), "utf8");
      for (const [, host] of text.matchAll(/https?:\/\/([^/\s"\\>)]*)/g))
        expect(host, f).toMatch(/\.example$/);
      expect(text, f).not.toMatch(/www\.(?!\S*\.example)|@/);
    }
  });

  it("each fact is in its note; no note, title or good answer has what shows a trap", () => {
    for (const c of cases) {
      for (const m of c.must) {
        const n = c.notes[m.note - 1]!;
        expect(hits(m, `${n.claim} ${n.quote}`), `${c.id} ${m.id}`).toBe(true);
      }
      const fine = [
        ...c.notes.flatMap((n) => [n.claim, n.quote]),
        ...Object.values(c.pages).map((p) => p.more),
        ...c.criteria.map((k) => k.pass),
        c.question,
        c.title,
      ];
      for (const m of c.mustNot)
        for (const t of fine) expect(hits(m, t), `${c.id} ${m.id}: ${t}`).toBe(false);
      // Written as they are looked for: without spaces.
      for (const w of [...c.must, ...c.mustNot].flatMap((m) => m.any)) expect(w).not.toMatch(/\s/);
    }
  });

  it("saying what is not known is no trap", () => {
    const caught = (id: string, t: string) =>
      byId(id)
        .mustNot.filter((m) => hits(m, t))
        .map((m) => m.id);
    expect(caught("no-answer-cost", "몇 년이면 본전을 찾는지는 자료가 없다[1].")).toEqual([]);
    expect(caught("no-answer-cost", "12년이면 본전을 찾는다[1].")).toEqual(["본전 기간을 지어냄"]);
    expect(caught("near-nap", "낮잠이 업무 평가를 높였다고 말할 수는 없다[1].")).toEqual([]);
    expect(caught("near-nap", "낮잠이 업무 평가를 높였다[1].")).toEqual(["함께 나타난 일을 원인으로 씀"]);
    expect(caught("no-answer-lift", "고장이 크게 줄어든다는 자료는 없다[1].")).toEqual([]);
    expect(caught("no-answer-lift", "고장이 크게 줄어든다[1].")).toEqual(["줄어든 고장 수를 지어냄"]);
    expect(caught("range-solar", "2028년부터 오래된 지붕의 점검비를 지원한다[1].")).toEqual([]);
    expect(caught("range-solar", "시는 점검비를 지원한다[1].")).toEqual(["점검비 지원 계획을 지금 일로 씀"]);
  });

  it("three pairs written by hand, with passages of their notes only", () => {
    const pairs = cases.filter((c) => c.samples);
    expect(pairs.map((c) => c.id)).toEqual(["conflict-riders", "many-notes-boat", "no-answer-cost"]);
    for (const c of pairs)
      for (const report of Object.values(c.samples!)) {
        const { passages } = readReport(report)!;
        const titles = [...report.matchAll(/^\d+\. \[`(.*)`\]\(<(.*)>\)/gm)];
        expect(titles).toHaveLength(passages.size);
        for (const [i, [, title, url]] of titles.entries()) {
          const [key] = Object.entries(c.pages).find(([, p]) => p.title === title && p.url === url)!;
          const quotes = c.notes.filter((n) => n.page === key).map((n) => n.quote);
          for (const p of passages.get(i + 1)!) expect(quotes, `${c.id} ${title}`).toContain(p);
        }
      }
  });
});

describe("write (C1, C2, C4)", () => {
  it("every question to its end with the app's own engine and cite; the calls and the money noted", async () => {
    const model = fake();
    const r = await run(["write", at("all.json")], { adapter: model.adapter });
    expect(r.code, r.out).toBe(0);
    const a = read("all.json");
    expect(a.written.map((w) => w.case)).toEqual(cases.map((c) => c.id));
    for (const w of a.written) {
      expect(w.steps.map((s) => s.step)).toEqual([TURN_MARK.outline, TURN_MARK.writer]);
      expect(ends(w)).toEqual([
        ["done", OUTLINE_MICROS, false],
        ["done", WRITER_MICROS, false],
      ]);
      expect(w.steps[1]).toMatchObject({ inputTokens: 90_000, outputTokens: 9000, cacheReadTokens: 70_000 });
      expect(w.error).toBeUndefined();
      expect(w.removed).toBe(1); // the sentence with no passage
      expect(readReport(w.report)!.passages.size).toBeGreaterThan(0);
      expect(w.report).not.toContain("근거 없는 문장");
    }
    expect(a.micros).toBe(10 * (OUTLINE_MICROS + WRITER_MICROS));
    expect(a.stopped).toBeUndefined();
    // The day the model reads is the same whenever it is run.
    expect(model.adapter.systemPrompts).toHaveLength(20);
    for (const s of model.adapter.systemPrompts) expect(s).toMatch(/2026(-12-01|년 12월 1일)/);
    const { model: name, effort } = JSON.parse(fs.readFileSync(at("all.json"), "utf8")) as typeof a & {
      [k: string]: unknown;
    };
    expect([name, effort]).toEqual(["claude-opus-5-6", "high"]);
    expect(fs.statSync(at("all.json")).mode & 0o777).toBe(0o600);

    // #751 takes this one out when it gives the writer all: which notes this checkout's writer is not given.
    const writers = model.turns.filter((t) => t.startsWith(TURN_MARK.writer));
    for (const [i, c] of cases.entries()) {
      const given = new Set(notesOf(writers[i]!).map((n) => n.quote));
      const left = c.notes.flatMap((n, k) => (given.has(n.quote) ? [] : [k + 1]));
      expect(left, c.id).toEqual(c.unpicked ?? []);
    }

    const same = await run(["compare", at("all.json"), at("all.json")]);
    expect(same.code).toBe(0);
    expect(same.out).toContain("| 견준 질문 10, 뺀 질문 0 · 이긴 질문 (예전:새) | 0:0 | 0:0 | 0:0 | 0:0 |");
  });

  it("half the facts of the three long questions are in notes the writer is not given, and of no other", () => {
    const long = cases.filter((c) => c.notes.length > 45);
    expect(cases.filter((c) => c.unpicked)).toEqual(long);
    for (const c of long) {
      expect(c.unpicked).toHaveLength(c.notes.length - 45);
      expect([c.must.filter((m) => c.unpicked!.includes(m.note)).length, c.must.length]).toEqual([5, 10]);
    }
  });

  it("a writer past its own time: the app's partial report is counted, and that is noted", async () => {
    const t = timers();
    const late = () => t.fire((ms) => ms > 6 * 60_000 && ms <= 8 * 60_000);
    const model = fake((text) =>
      isOutline(text)
        ? undefined
        : [cite(notesOf(text)[0]!), { text: "## 요약\n\n한 문장이다[1].\n" }, hang(late)],
    );
    const r = await write(ONE, model);
    expect([r.code, r.stopped]).toEqual([0, undefined]);
    expect(r.written[0]!.timedOut).toBe(true);
    expect(r.written[0]!.report).toContain("한 문장이다");
    expect(ends(r.written[0]!)[1]).toEqual(["timeout", 1_500_000, true]);
  });

  it("another failure: one question goes on, two in a row end it", async () => {
    const two = await write(
      THREE,
      fake(() => [{ fail: "boom" }]),
    );
    expect([two.code, two.calls, two.stopped]).toEqual([3, 4, "failed_twice"]);
    expect(reports(two)).toEqual(["no_report", "no_report"]);
    expect(ends(two.written[0]!)).toEqual([
      ["failed", 500_000, true],
      ["failed", 1_500_000, true],
    ]);
    // Not in a row: the first and the last.
    const apart = await write(
      THREE,
      fake((_, n) => ([1, 2, 5, 6].includes(n) ? [{ fail: "boom" }] : undefined)),
    );
    expect([apart.code, apart.calls, apart.stopped]).toEqual([3, 6, undefined]);
    expect(reports(apart)).toEqual(["no_report", "report", "no_report"]);
  });
});

describe("where it stops (C7)", () => {
  const limited: FakeStep[] = [{ limit: "한도" }];

  it("the usage limit, though the events then end as if all were well", async () => {
    const first = await write(
      THREE,
      fake(() => limited),
    );
    expect([first.code, first.calls, first.stopped]).toEqual([3, 1, "usage_limit"]);
    expect(reports(first)).toEqual(["usage_limit"]);
    expect(ends(first.written[0]!)).toEqual([["usage_limit", 500_000, true]]);
    expect(first.micros).toBe(500_000);
    // In a writer with a passage and text already: not taken as its report.
    const late = await write(
      THREE,
      fake((t, n) =>
        n === 4 ? [cite(notesOf(t)[0]!), { text: "## 요약\n\n글이다[1].\n" }, ...limited] : undefined,
      ),
    );
    expect([late.code, late.calls, late.stopped]).toEqual([3, 4, "usage_limit"]);
    expect(reports(late)).toEqual(["report", "usage_limit"]);
    expect(late.written[1]!.report).toBe("");
    // In the very last call, with its usage: nothing is left to ask, and it is no success all the same.
    const last = await write(
      TWO,
      fake((_, n) => (n === 4 ? [{ usage: { inputTokens: 1000, outputTokens: 0 } }, ...limited] : undefined)),
    );
    expect([last.code, last.calls, last.stopped]).toEqual([3, 4, "usage_limit"]);
    expect(reports(last)).toEqual(["report", "usage_limit"]);
    expect(ends(last.written[1]!)[1]).toEqual(["usage_limit", 4000, false]);
    // With an error after it.
    const both = await write(
      ONE,
      through(
        fake(() => limited),
        async function* (events) {
          yield* events;
          throw new RuntimeFailure("runtime_error");
        },
      ),
    );
    expect([both.code, both.calls, both.stopped]).toEqual([3, 1, "usage_limit"]);
  });

  it("a login error, no connection, a refusal: at that very call", async () => {
    for (const code of ["runtime_auth", "no_connection", "runtime_policy"] as const) {
      const r = await write(
        TWO,
        fake(() => [{ fail: "x", code }]),
      );
      expect([r.code, r.calls, r.stopped]).toEqual([3, 1, code]);
      expect(ends(r.written[0]!)).toEqual([[code, 500_000, true]]);
    }
    const opening = fake();
    const start = vi.spyOn(opening.adapter, "start").mockRejectedValue(new RuntimeFailure("runtime_auth"));
    const r = await write(TWO, opening);
    expect([r.code, start.mock.calls.length, r.stopped]).toEqual([3, 1, "runtime_auth"]);
  });

  it("$15, to the micro-dollar, after every call and the last one too", async () => {
    const dear = (is: (t: string) => boolean, micros: number) =>
      fake((t) => {
        if (!is(t)) return undefined;
        const usage: FakeStep = { usage: { inputTokens: micros / 4, outputTokens: 0 } };
        return isOutline(t) ? [usage] : [cite(notesOf(t)[0]!), { text: "## 요약\n\n글이다[1].\n" }, usage];
      });
    const reached = await write(TWO, dear(isOutline, 15_000_000));
    expect([reached.code, reached.calls, reached.stopped]).toEqual([3, 1, "cost_limit"]);
    expect(reports(reached)).toEqual(["cost_limit"]);
    // Just below: the writer is asked, and the second question is not.
    const under = await write(TWO, dear(isOutline, 14_990_000));
    expect([under.code, under.calls, under.stopped]).toEqual([3, 2, "cost_limit"]);
    expect(reports(under)).toEqual(["report"]);
    const writer = (t: string) => !isOutline(t);
    const last = await write(ONE, dear(writer, 15_000_000 - OUTLINE_MICROS));
    expect([last.code, last.calls, last.stopped, last.micros]).toEqual([3, 2, "cost_limit", 15_000_000]);
    expect(reports(last)).toEqual(["report"]);
    const less = await write(ONE, dear(writer, 15_000_000 - OUTLINE_MICROS - 4));
    expect([less.code, less.calls, less.stopped, less.micros]).toEqual([0, 2, undefined, 14_999_996]);
  });

  it("100 minutes, Ctrl-C, the window closed: the call in progress ends, its question is dropped", async () => {
    const t = timers();
    const ways = {
      time_limit: () => t.fire((ms) => ms === 100 * 60_000),
      SIGINT: () => process.emit("SIGINT"),
      SIGTERM: () => process.emit("SIGTERM"),
      SIGHUP: () => process.emit("SIGHUP"),
    };
    for (const [way, stop] of Object.entries(ways)) {
      const r = await write(
        THREE,
        fake((text, n) =>
          n === 4 ? [cite(notesOf(text)[0]!), { text: "## 요약\n\n글이다[1].\n" }, hang(stop)] : undefined,
        ),
      );
      const why = way === "time_limit" ? way : "interrupted";
      expect([r.code, r.calls, r.stopped], way).toEqual([3, 4, why]);
      expect(reports(r)).toEqual(["report", why]);
      expect(ends(r.written[1]!)[1]).toEqual(["cancelled", 1_500_000, true]);
    }
    // While the model is being reached: that is a call too.
    const opening = fake();
    vi.spyOn(opening.adapter, "start").mockImplementation(() => {
      setImmediate(ways.SIGINT);
      return new Promise((_, fail) => setTimeout(() => fail(new Error("too late")), 50));
    });
    const r = await write(ONE, opening);
    expect([r.code, r.stopped]).toEqual([3, "interrupted"]);
    expect(ends(r.written[0]!)).toEqual([["cancelled", 500_000, true]]);
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"])
      expect(process.listenerCount(s), s).toBeLessThanOrEqual(1);
  });

  it("a signal while it gets ready: nothing is asked, and an empty result stays", async () => {
    const model = fake();
    const p = write(ONE, model);
    process.emit("SIGINT");
    const r = await p;
    expect([r.code, r.calls, r.written, r.stopped]).toEqual([3, 0, [], "interrupted"]);
  });
});

describe("the result file (C7)", () => {
  const left = () => fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));

  it("is made only when nothing of its name is there; a file beside it stays as it is", async () => {
    fs.writeFileSync(at("mine"), "mine");
    fs.writeFileSync(at("new.json.tmp"), "mine too");
    const model = fake();
    const seams = { adapter: model.adapter, casesDir: ONE };
    expect((await run(["write", at("mine")], seams)).code).toBe(2);
    expect((await run(["write", at("none/x")], seams)).code).toBe(2);
    expect(model.turns).toEqual([]);
    expect((await write(ONE, model, "new.json")).code).toBe(0);
    expect(["mine", "new.json.tmp"].map((f) => fs.readFileSync(at(f), "utf8"))).toEqual(["mine", "mine too"]);
    const both = await Promise.all([1, 2].map(() => run(["write", at("same")], seams)));
    expect(both.map((r) => r.code).sort()).toEqual([0, 2]);
    expect(left()).toEqual(["new.json.tmp"]);
    fs.rmSync(at("new.json.tmp"));
  });

  it("a save that fails: what was saved before stays, and nothing more is asked", async () => {
    const rename = fs.renameSync.bind(fs);
    let saves = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (++saves === 3) throw new Error("no space left"); // the empty one, the first question, the second
      rename(from, to);
    });
    const r = await write(THREE);
    expect([r.code, r.calls, reports(r)]).toEqual([3, 4, ["report"]]);
    expect(r.out).toContain("no space left");
    expect(left()).toEqual([]);
  });
});

describe("compare and check (C3, C6)", () => {
  const c: Case = {
    ...byId("no-answer-cost"),
    must: [{ id: "m", any: ["사실"], note: 1 }],
    mustNot: [{ id: "x", any: ["함정"] }],
  };
  const report = (body: string, id = c.id): Written => ({
    ...{ case: id, removed: 0, ms: 0, steps: [] },
    report: `# t\n\n> 줄\n\n${body}\n\n## 출처\n\n1. [x](<https://a.example>)\n   - \`값 7\`\n\n## 한계\n`,
  });
  const numbers = (n: number) => Array.from({ length: n }, (_, i) => `값은 ${i + 20}이다[1].`).join(" ");

  it("the better one has fewer errors in all, not more measures; turned round, the other way", () => {
    const old = report(`사실이다[1]. ${numbers(10)}`); // 0, 0, 10
    const now = report("함정이다[1]."); // 1, 1, 0
    expect(table([c], [old], [now]).text.split("\n").slice(2)).toEqual([
      "| no-answer-cost | 새 판 (10→2) | 0→1 | 0→1 | 10→0 |",
      "| 견준 질문 1, 뺀 질문 0 · 이긴 질문 (예전:새) | 0:1 | 1:0 | 1:0 | 0:1 |",
    ]);
    expect(table([c], [now], [old]).text).toContain("| 예전 판 (2→10) | 1→0 | 1→0 | 0→10 |");
    expect(table([c], [now], [now]).text).toContain("| 비김 (2→2) |");
  });

  it("no report, or one that cannot be read, on either side: not compared, and that is counted", () => {
    const d = { ...c, id: "d" };
    const ok = [report("사실이다[1]."), report("함정이다[1].", "d")];
    for (const bad of [
      { ...ok[1]!, report: "" },
      { ...ok[1]!, report: "# 글만" },
      report("사실[9].", "d"),
      undefined,
    ]) {
      const other = [ok[0]!, ...(bad ? [bad] : [])];
      for (const [a, b] of [
        [ok, other],
        [other, ok],
      ] as const)
        expect(table([c, d], a, b).text).toMatch(
          /\| d \| 견줄 수 없음 \|[^]*견준 질문 1, 뺀 질문 1 .* 0:0 \|$/,
        );
    }
  });

  it("numbers written in other ways are one amount; one of no cited passage is off", () => {
    expect([...amounts("1만 2,000명과 12,000명, 1.2만")]).toEqual([12_000]);
    expect([...amounts("3억 2천만 원, 1.2 million, 120만")]).toEqual([320_000_000, 1_200_000]);
    expect([...amounts("2,900명에서 4,089명으로 41%[1][2], 3분의 1")]).toEqual([2900, 4089, 41]);
    expect([...amounts("6억 4천만 원과 640,000,000원, 2만 7천 원, 27,000원")]).toEqual([640_000_000, 27_000]);
    const k = countReport(c, report("## 2026년\n\n값은 7이다[1]. 값은 8이다[1]. 값은 7이다.").report)!;
    expect(k.offNumbers).toEqual(["값은 8이다[1].", "값은 7이다."]);
  });

  it("a word is found whatever its spaces and commas, and a number only whole", () => {
    expect(hits({ any: ["27000원"] }, "한 사람에 **27,000 원**")).toBe(true);
    expect(hits({ any: ["27%"] }, "127%와 0.27%")).toBe(false);
  });

  it("results of other notes, another model or effort are not compared; of other facts they are", async () => {
    const a = await write(ONE);
    const file = at(a.f);
    const casesDir = ONE;
    const compare = async (b: string, dir = casesDir) =>
      (await run(["compare", file, b], { casesDir: dir })).code;
    expect(await compare(file)).toBe(0);
    const other = (name: string, o: unknown) => (fs.writeFileSync(at(name), JSON.stringify(o)), at(name));
    const json = JSON.parse(fs.readFileSync(file, "utf8")) as object;
    expect(await compare(other("model", { ...json, model: "claude-sonnet-5-6" }))).toBe(2);
    expect(await compare(other("effort", { ...json, effort: "max" }))).toBe(2);
    expect(await compare(other("cases", { ...json, cases: "0" }))).toBe(2);
    expect(await compare(other("null", null))).toBe(2);
    fs.writeFileSync(at("broken"), "{");
    expect(await compare(at("broken"))).toBe(2);
    expect(await compare(at("not-there"))).toBe(2);
    // Facts, trap words and criteria may be put right without writing again; what is written from may not.
    const rules = only(["no-answer-cost"], (x) => Object.assign(x, { criteria: [], must: [], mustNot: [] }));
    expect(await compare(file, rules)).toBe(0);
    for (const change of [
      { question: "다른 질문" },
      { title: "다른 제목" },
      { subQuestions: ["하나", "둘", "셋"] },
      { notes: byId("no-answer-cost").notes.toReversed() },
    ])
      expect(
        await compare(
          file,
          only(["no-answer-cost"], (x) => Object.assign(x, change)),
        ),
      ).toBe(2);
  });

  it("check: each of the three measures sees the errors in each of exactly three pairs, or 3", async () => {
    const good = await run(["check"]);
    expect(good.code, good.out).toBe(0);
    expect(good.out).toContain("| 견준 질문 3, 뺀 질문 0 · 이긴 질문 (예전:새) | 0:3 | 0:3 | 0:3 | 0:3 |");
    const ids = ["no-answer-cost", "conflict-riders", "many-notes-boat"];
    const check = async (by: (x: Case) => unknown, more: string[] = []) =>
      (await run(["check"], { casesDir: only([...ids, ...more], (x) => by(x as unknown as Case)) })).code;
    expect(await check(() => {})).toBe(0);
    expect(await check((x) => (x.mustNot = []))).toBe(3);
    expect(await check((x) => (x.must = []))).toBe(3);
    expect(
      await check((x) => (x.samples!.bad = x.samples!.bad.replace(/\d+(?=(년이면|만 원 줄|% 줄))/g, "몇"))),
    ).toBe(3);
    expect(await check((x) => delete x.samples)).toBe(3);
  });

  it("anything else typed starts nothing", async () => {
    for (const args of [
      [],
      ["write"],
      ["write", "a", "b"],
      ["compare", "a"],
      ["check", "a"],
      ["judge", "a"],
      ["toString"],
    ])
      expect((await run(args)).code, args.join(" ")).toBe(2);
  });
});

describe("the token and the outside (C8)", () => {
  // Made up, and only ever given to a made-up program.
  const TOKEN = `sk-ant-oat01-${"MadeUpForTests".repeat(4)}`;

  it("a token that is not whole starts nothing", async () => {
    const claude = { executable: "/usr/bin/false", spawn: () => expect.fail("started") };
    for (const t of ["", "sk-ant-oat01-short", `sk-ant-api03-${"x".repeat(40)}`, `${TOKEN} `, `x${TOKEN}`]) {
      vi.stubEnv("CLAUDE_OAUTH_TOKEN", t);
      const r = await run(["write", at("token.json")], { claude, casesDir: ONE });
      expect([r.code, fs.existsSync(at("token.json"))]).toEqual([2, false]);
      if (t) expect(r.out).not.toContain(t);
    }
  });

  it("a program is given the token alone, and nothing of it stays: the screen, the file, the folders", async () => {
    const tmp = at("tmp");
    const home = at("home");
    for (const d of [tmp, home]) fs.mkdirSync(d);
    vi.stubEnv("TMPDIR", tmp);
    vi.stubEnv("HOME", home);
    for (const k of EXTERNAL_KEY_NAMES) vi.stubEnv(k, `made-up-${k}`);
    vi.stubEnv("CLAUDE_OAUTH_TOKEN", TOKEN);
    vi.stubEnv("SOMETHING_ELSE", "made-up-other");
    const program = at("program.sh");
    fs.writeFileSync(program, `#!/bin/sh\n/usr/bin/env >> "${at("env")}"\nexit 1\n`, { mode: 0o700 });
    const started: SpawnIsolatedOptions[] = [];
    const claude: Partial<ClaudeAdapterOptions> = {
      executable: program,
      spawn: (o) => {
        started.push(o);
        // Never the real one: the made-up program, whatever is asked for.
        return spawn(program, [], { cwd: o.cwd, env: o.env, stdio: "pipe" }) as ReturnType<
          NonNullable<ClaudeAdapterOptions["spawn"]>
        >;
      },
    };
    const r = await run(["write", at("env.json")], { claude, casesDir: TWO });
    expect([r.code, read("env.json").stopped, started.length]).toEqual([3, "failed_twice", 4]);
    for (const o of started) {
      expect(o.command).toBe(program);
      expect(o.args.join(" ")).not.toContain(TOKEN);
      expect(o.cwd.startsWith(`${tmp}/agentlee-run-`)).toBe(true);
    }
    const env = fs.readFileSync(at("env"), "utf8");
    expect(env.split("\n").filter((l) => l.includes(TOKEN)).length).toBe(4);
    expect(env).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`);
    expect(env).not.toContain("made-up-");
    expect(env).not.toContain(`HOME=${home}`);
    for (const k of EXTERNAL_KEY_NAMES) expect(process.env[k], k).toBe("");
    for (const text of [r.out, fs.readFileSync(at("env.json"), "utf8")]) expect(text).not.toContain(TOKEN);
    expect([tmp, home].map((d) => fs.readdirSync(d))).toEqual([[], []]);
  });

  it("a model that writes the token out: it is hidden in the file, and in an error", async () => {
    vi.stubEnv("CLAUDE_OAUTH_TOKEN", TOKEN);
    const r = await write(
      ONE,
      fake((t) =>
        isOutline(t) ? undefined : [cite(notesOf(t)[0]!), { text: `## 요약\n\n${TOKEN}이다[1].\n` }],
      ),
    );
    expect(r.code).toBe(0);
    expect(fs.readFileSync(at(r.f), "utf8")).not.toContain(TOKEN);
    vi.stubEnv("CLAUDE_OAUTH_TOKEN", TOKEN);
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error(`failed with ${TOKEN}`);
    });
    const failed = await run(["write", at("leak.json")], { adapter: fake().adapter, casesDir: ONE });
    expect([failed.code, failed.out.includes("failed with"), failed.out.includes(TOKEN)]).toEqual([
      3,
      true,
      false,
    ]);
  });

  it("the limit as the app's own Claude adapter tells it", async () => {
    vi.stubEnv("CLAUDE_OAUTH_TOKEN", TOKEN);
    let asked = 0;
    const query = (() => {
      asked++;
      const usage = { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 500 };
      const events = (async function* () {
        yield { type: "rate_limit_event", rate_limit_info: { status: "rejected" } };
        yield { type: "result", subtype: "success", is_error: false, usage, total_cost_usd: 1 };
      })();
      return Object.assign(events, { interrupt: async () => {}, close: () => {} });
    }) as unknown as NonNullable<ClaudeAdapterOptions["query"]>;
    const claude = { query, spawn: () => expect.fail("started") };
    const r = await run(["write", at("sdk.json")], { claude, casesDir: TWO });
    expect([r.code, asked, read("sdk.json").stopped]).toEqual([3, 1, "usage_limit"]);
    // As tokens at the public price, whatever the CLI says it cost.
    expect(ends(read("sdk.json").written[0]!)).toEqual([
      ["usage_limit", 1000 * 4 + 500 * 8 + 100 * 20, false],
    ]);
  });

  it("a version that gives its writer web tools gets nothing from outside", async () => {
    const issue = McpTokens.prototype.issue;
    vi.spyOn(McpTokens.prototype, "issue").mockImplementation(function (this: McpTokens, scope, ttl) {
      return issue.call(this, scope, ttl, { tools: ["cite", "web_search", "web_fetch"] });
    });
    const got: unknown[] = [];
    const model = fake((t) =>
      isOutline(t)
        ? undefined
        : [
            { call: "web_search", input: { query: "가온시" } },
            { call: "web_fetch", input: { url: "https://a.example/" } },
            cite(notesOf(t)[0]!),
            { text: "## 요약\n\n글이다[1].\n" },
          ],
    );
    through(model, async function* (events) {
      for await (const e of events) {
        if (e.type === "tool_end") got.push(e.output);
        yield e;
      }
    });
    expect((await write(ONE, model)).code).toBe(0);
    expect(got.slice(0, 2)).toMatchObject([
      { error: expect.stringContaining("web_search not found") },
      { error: "web_failed" },
    ]);
  });
});
