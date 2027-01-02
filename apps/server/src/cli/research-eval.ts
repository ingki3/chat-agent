import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXTERNAL_KEY_NAMES } from "../external-keys.js";
import { CLAUDE_EGRESS_HOSTS, EgressService } from "../isolation/egress.js";
import { countReport, readReport, type Counted } from "../research/eval-count.js";
import { Guard } from "../research/eval-guard.js";
import { JUDGE, scoreCase, type Report, type Scored } from "../research/eval-judge.js";
import { loadCases, writeCase, type EvalCase, type Written } from "../research/eval-run.js";
import type { RuntimeAdapter } from "../runtime/adapter.js";
import { ClaudeAdapter, type ClaudeAdapterOptions } from "../runtime/claude.js";
import { knownSecrets, scrubKnown } from "../secrets/known.js";
import { toUsd } from "../usage/prices.js";

/**
 * 깊이 조사's writing stage on fixed notes, one version beside another (#749, docs/ops.md §50.8). Reads no `.env`.
 *
 *   write <new folder>    every case written with this checkout's code                      (CLAUDE_OAUTH_TOKEN, macOS)
 *   compare <old> <new>   the table of what code counts                                     (no model)
 *   check                 the same of the three pairs written by hand: each measure has to see the planted errors, and
 *                         every planted trap is seen
 *   judge <old> <new> <new folder>, judge check <new folder>
 *                         the same two with what a model is asked besides                   (CLAUDE_OAUTH_TOKEN, macOS)
 *
 * 0 done · 2 not started, no folder made · 3 stopped before its end, a report not written, or a planted error not seen
 */
const WRITER = { model: "claude-opus-5-6", effort: "high" };
/** Written by hand, a good and a spoilt report each. */
const PAIRS = 3;

type Results = typeof WRITER & { cases: string; written: Written[]; micros: number; stopped?: string };
/** Tests only: a made-up model, or a made-up program for the real adapter; other cases. */
export type Seams = { adapter?: RuntimeAdapter; claude?: Partial<ClaudeAdapterOptions>; casesDir?: string };

const say = (line: string) => void process.stdout.write(`${scrubKnown(line)}\n`);
/** As typed: pnpm runs this from apps/server. */
const at = (file: string) => path.resolve(process.env.INIT_CWD ?? "", file);
/** Which folder a path leads to now; undefined when there is none. A link is not what it leads to. */
const folderAt = (p: string) => {
  const s = fs.lstatSync(p, { throwIfNoEntry: false });
  return s && `${s.dev}:${s.ino}`;
};
const refuse = (line: string) => (process.stderr.write(`${scrubKnown(line)}\n`), 2);

/** Fewer is better; the version with the smaller sum of them is the better one of a case. */
type Column = { name: string; of: (k: Counted, w: Written) => number };
const ERRORS: Column[] = [
  { name: "함정", of: (k) => k.caught.length },
  { name: "빠진 사실", of: (k) => k.missing.length },
  { name: "숫자 어긋남", of: (k) => k.offNumbers.length },
];
/** Shown with their sums, and no part of which is better; what cannot be told of one report is shown of neither. */
const SHOWN: { name: string; of: (k: Counted, w: Written) => number | undefined }[] = [
  { name: "지운 문장", of: (_, w) => w.removed },
  { name: "안 쓴 노트", of: (k) => k.unused },
  { name: "문장 수", of: (k) => k.sentences },
  { name: "초", of: (_, w) => Math.round(w.ms / 1000) },
];

/** `judged`: with what a model was asked, and of the questions judged to their end alone. */
export function table(cases: EvalCase[], a: Written[], b: Written[], judged?: Scored[]) {
  const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const errors = [...ERRORS.map((e) => e.name), ...(judged ? ["기준 못 지킴", "뒷받침 안 됨"] : [])];
  const beside = [...SHOWN.map((e) => e.name), ...(judged ? ["뺀 것"] : [])];
  // The cases each version has fewer of: the sum first, then each measure.
  const wins = [0, ...errors].map(() => [0, 0] as [number, number]);
  const sums = beside.map(() => [] as number[]);
  let compared = 0;
  const lines = cases.map((c) => {
    const [x, y] = [a, b].map((of) => {
      const w = of.find((v) => v.case === c.id);
      const k = w && countReport(c, w.report ?? "");
      return k && ([k, w] as const);
    });
    const j = judged?.find((v) => v.case === c.id)?.scores;
    if (!x || !y || (judged && !j))
      return row([c.id, "견줄 수 없음", ...[...errors, ...beside].map(() => "")]);
    const both = ({ of }: Column) => [of(...x), of(...y)];
    // What was not measured of both is an empty pair: no part of the sum, nor of who is better.
    const asked = j ? [j.failed, j.weak].map((two) => two?.map((l) => l.length) ?? []) : [];
    const pairs = [...ERRORS.map(both), ...asked];
    const sum = [0, 1].map((r) => pairs.reduce((n, p) => n + (p[r] ?? 0), 0));
    const told = SHOWN.map(({ of }) => [of(...x), of(...y)]);
    const shown = [
      ...told.map((p) => (p.includes(undefined) ? [] : (p as number[]))),
      ...(j ? [[j.out]] : []),
    ];
    compared++;
    for (const [i, p] of shown.entries())
      for (const [r, v] of p.entries()) sums[i]![r] = v + (sums[i]![r] ?? 0);
    for (const [i, [p = 0, q = 0]] of [sum, ...pairs].entries()) if (p !== q) wins[i]![p < q ? 0 : 1]++;
    const better = sum[0] === sum[1] ? "비김" : sum[0]! < sum[1]! ? "예전 판" : "새 판";
    const cells = [...pairs, ...shown].map((p) => p.join("→") || "뺌");
    return row([c.id, `${better} (${sum.join("→")})`, ...cells]);
  });
  const head = ["질문", "나은 판 (잘못의 합)", ...errors, ...beside];
  const last = row([
    `견준 질문 ${compared}, 뺀 질문 ${cases.length - compared} · 이긴 질문 (예전:새)`,
    ...wins.map((w) => w.join(":")),
    ...sums.map((s) => (s.length ? `합 ${s.join("→")}` : "")),
  ]);
  return {
    text: [row(head), row(head.map(() => "---")), ...lines, last].join("\n"),
    /** Every measure sees the planted errors in every pair. */
    sees: cases.length === PAIRS && wins.every(([, now]) => now === PAIRS),
  };
}

export async function main(args: string[], seams: Seams = {}): Promise<number> {
  const token = process.env.CLAUDE_OAUTH_TOKEN ?? "";
  for (const name of EXTERNAL_KEY_NAMES) process.env[name] = "";
  knownSecrets.add(token);
  const { cases, hash } = loadCases(seams.casesDir);
  const [what, ...files] = args;
  const judge = what === "judge";
  const check = what === "check" || (judge && files.length === 2 && files[0] === "check");
  if (files.length !== { write: 1, compare: 2, check: 0, judge: check ? 2 : 3 }[what ?? ""])
    return refuse(
      "쓸 수 있는 인자: write <새 폴더>, compare <예전 파일> <새 파일>, check, judge <예전 파일> <새 파일> <새 폴더>, judge check <새 폴더>",
    );
  const picked = check ? cases.filter((c) => c.samples) : cases;
  const byHand = (which: "bad" | "good"): Results => {
    const none = { removed: 0, ms: 0, steps: [] };
    const written = picked.map((c) => ({ case: c.id, report: c.samples![which], ...none }));
    return { cases: hash, ...WRITER, written, micros: 0 };
  };
  let [old, now]: Written[][] = [];
  if (what !== "write") {
    let pair: (Results | null)[];
    try {
      const load = (f: string) => JSON.parse(fs.readFileSync(at(f), "utf8")) as Results | null;
      pair = check ? [byHand("bad"), byHand("good")] : files.slice(0, 2).map(load);
    } catch {
      return refuse("결과 파일을 읽을 수 없어요.");
    }
    const [a, b] = pair as [Results, Results];
    if (pair.some((r) => r?.cases !== hash || !r.written || r.model !== a.model || r.effort !== a.effort))
      return refuse("시험 자료나 모델이 다른 결과라 견줄 수 없어요.");
    [old, now] = [a.written, b.written];
  }
  /** The table, and the exit code it is worth. */
  const finish = (judged?: Scored[]) => {
    const t = table(picked, old!, now!, judged);
    say(t.text);
    if (!check) return 0;
    const wrong = picked.flatMap((c) => {
      const caught = (which: "bad" | "good") => countReport(c, c.samples![which])?.caught ?? [];
      const unseen = c.samples!.planted.filter((id) => !caught("bad").includes(id));
      return [...unseen, ...caught("good")].map((id) => `${c.id}: ${id}`);
    });
    if (wrong.length) say(`심어 둔 것과 다르게 본 함정: ${wrong.join(" · ")}`);
    return t.sees && !wrong.length ? 0 : 3;
  };
  if (what !== "write" && !judge) return finish();
  const reports = (c: EvalCase) =>
    [old, now].map((of) => readReport(of?.find((w) => w.case === c.id)?.report ?? ""));
  const todo = judge ? picked.filter((c) => !reports(c).includes(undefined)) : picked;

  if (!seams.adapter && !/^sk-ant-oat[A-Za-z0-9_-]{20,}$/.test(token))
    return refuse("CLAUDE_OAUTH_TOKEN에 claude setup-token의 토큰(sk-ant-oat…)이 온전히 들어 있지 않아요.");
  const [folder, cwd] = [at(files.at(-1)!), process.cwd()];
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-run-"));
  const ours = folderAt(dir);
  const egress = new EgressService({ allow: CLAUDE_EGRESS_HOSTS });
  const auth = { kind: "oauth_token" as const, token };
  const connection = () => ({ id: "eval", dir: path.join(dir, "conn"), auth });
  const adapter = seams.adapter ?? new ClaudeAdapter({ connection, egress, ...seams.claude });
  const guard = new Guard(adapter);
  const stop = () => guard.stop("interrupted", true);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, stop);
  try {
    try {
      fs.mkdirSync(folder, { mode: 0o700 });
    } catch {
      return refuse("결과 폴더를 새로 만들 수 없어요 (같은 이름이 있거나 윗폴더가 없어요).");
    }
    // Looked at before each save and at the end: another folder in its place, or none, ends the run. Written from
    // inside, a new file each time named by the questions in it: nothing is ever written over or deleted.
    const made = folderAt(folder);
    const inPlace = () => {
      if (folderAt(folder) !== made) throw new Error("결과 폴더가 바뀌어 멈췄어요.");
    };
    process.chdir(folder);
    const entries: (Written | Scored)[] = [];
    const r = { cases: hash, ...(judge ? JUDGE : WRITER), [judge ? "judged" : "written"]: entries };
    const save = () => {
      Object.assign(r, { micros: guard.micros, stopped: guard.stopped });
      inPlace();
      const text = `${scrubKnown(JSON.stringify(r, null, 1))}\n`;
      fs.writeFileSync(`${entries.length}.json`, text, { flag: "wx", mode: 0o600 });
    };
    await new Promise((done) => setImmediate(done)); // a signal that came meanwhile is heard here
    save();
    let failures = 0;
    for (const c of todo) {
      if (guard.stopped) break;
      const two = reports(c) as [Report, Report];
      const w = await (judge ? scoreCase(c, two, guard) : writeCase(c, guard, WRITER));
      entries.push(w);
      failures = w.error ? failures + 1 : 0;
      if (failures === 2) guard.stop("failed_twice");
      save();
      say(
        `${entries.length}/${todo.length} ${c.id}: ${w.error ?? "끝"} (지금까지 $${toUsd(guard.micros).toFixed(2)})`,
      );
    }
    inPlace();
    const file = path.join(folder, `${entries.length}.json`);
    say(`${guard.stopped ? `멈춤(${guard.stopped}). ` : ""}결과 파일: ${file}`);
    const code = guard.stopped || entries.some((w) => w.error) ? 3 : 0;
    if (!judge) return code;
    const passed = finish(entries as Scored[]) === 0 && !code;
    if (check && !passed)
      say(
        "심판의 확인을 마치지 못했거나 통과하지 못했어요. 이어질 명령을 돌리지 말고 이 표를 먼저 알려 주세요.",
      );
    return passed ? 0 : 3;
  } catch (e) {
    return (refuse((e as Error).message), 3);
  } finally {
    for (const s of signals) process.off(s, stop);
    guard.close();
    await egress.close();
    try {
      if (folderAt(dir) === ours) fs.rmSync(dir, { recursive: true, force: true });
      else say(`연결용 임시 폴더가 바뀌어 지우지 않았어요: ${dir}`);
    } catch {
      // The run ended as it did: this is told beside it.
      say(`연결용 임시 폴더를 지우지 못했어요. 이번에 만든 그 폴더가 맞는지 보고 직접 지워 주세요: ${dir}`);
    }
    process.chdir(cwd);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The window was closed: writing to it fails, and the clearing up goes on.
  for (const s of [process.stdout, process.stderr]) s.on("error", () => {});
  process.exitCode = await main(process.argv.slice(2)).catch((e: Error) => refuse(e.message));
  setTimeout(() => process.exit(), 5000).unref();
}
