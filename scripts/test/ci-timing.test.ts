import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// #377: scripts/ci/timing.mjs — the run summary (principle T5: a job 7:00, the run 10:00, warnings only over budget),
// the tests over 20 s (T6) and the test counts (C7); and every test's time in a shard's log.
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ci/timing.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ci-timing-"));
  dirs.push(d);
  return d;
};

const T0 = Date.parse("2026-12-18T05:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString().replace(".000", "");
type Job = { name: string; conclusion: string; start?: number; seconds?: number; attempt?: number };
const jobsDoc = (jobs: Job[]) => ({
  total_count: jobs.length,
  jobs: jobs.map((j, i) => ({
    id: i + 1,
    name: j.name,
    status: "completed",
    conclusion: j.conclusion,
    run_attempt: j.attempt ?? 1,
    started_at: j.conclusion === "skipped" ? at(j.start ?? 0) : at(j.start ?? 0),
    completed_at: j.conclusion === "skipped" ? at(j.start ?? 0) : at((j.start ?? 0) + (j.seconds ?? 0)),
  })),
});

type VTest = { name: string; status: string; ms?: number; tags?: string[] };
const vitestReport = (files: Record<string, VTest[]>) => ({
  numTotalTests: 0,
  testResults: Object.entries(files).map(([file, tests]) => ({
    name: path.join(os.tmpdir(), "ws", file),
    status: "passed",
    assertionResults: tests.map((t) => ({
      fullName: t.name,
      title: t.name,
      status: t.status,
      duration: t.ms ?? 1,
      tags: t.tags ?? [],
    })),
  })),
});
type PTest = {
  file: string;
  line: number;
  title: string;
  project: string;
  status: string;
  ms?: number;
  tags?: string[];
};
const playwrightReport = (tests: PTest[]) => ({
  config: {},
  suites: tests.map((t) => ({
    title: t.file,
    file: t.file,
    specs: [
      {
        title: t.title,
        file: t.file,
        line: t.line,
        tags: t.tags ?? [],
        tests: [
          {
            projectName: t.project,
            status: t.status,
            results: t.status === "skipped" ? [] : [{ duration: t.ms ?? 1000, status: "passed", retry: 0 }],
          },
        ],
      },
    ],
    suites: [],
  })),
});

type Results = { vitest?: Record<string, unknown>; e2e?: Record<string, unknown> };

/**
 * Runs `timing.mjs summary` on a job list (written as given), shard results and — when there is one — this attempt's
 * record; returns the Markdown and the warnings.
 */
function runSummary(
  doc: unknown,
  {
    results = {},
    env = {},
    attempt,
  }: { results?: Results; env?: Record<string, string>; attempt?: unknown } = {},
) {
  const dir = tmp();
  const jobsFile = path.join(dir, "jobs.json");
  fs.writeFileSync(jobsFile, JSON.stringify(doc));
  const attemptArgs: string[] = [];
  if (attempt !== undefined) {
    attemptArgs.push(path.join(dir, "attempt.json"));
    fs.writeFileSync(attemptArgs[0]!, JSON.stringify(attempt));
  }
  const resultsDir = path.join(dir, "results");
  for (const [id, report] of Object.entries(results.vitest ?? {})) {
    fs.mkdirSync(path.join(resultsDir, `results-test-${id}`), { recursive: true });
    fs.writeFileSync(
      path.join(resultsDir, `results-test-${id}`, "vitest-results.json"),
      JSON.stringify(report),
    );
  }
  for (const [id, report] of Object.entries(results.e2e ?? {})) {
    fs.mkdirSync(path.join(resultsDir, `results-e2e-${id}`), { recursive: true });
    fs.writeFileSync(path.join(resultsDir, `results-e2e-${id}`, "e2e-results.json"), JSON.stringify(report));
  }
  const summaryFile = path.join(dir, "step-summary.md");
  const r = spawnSync(process.execPath, [SCRIPT, "summary", jobsFile, resultsDir, ...attemptArgs], {
    env: {
      PATH: process.env.PATH ?? "",
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_WORKSPACE: path.join(os.tmpdir(), "ws"),
      RUN_ATTEMPT: "1",
      SELF_JOB: "summary",
      SYNTHETIC_ENV_VALUE: "synthetic-value-never-shown",
      ...env,
    },
  });
  expect(r.status).toBe(0);
  const out = r.stdout.toString();
  return {
    markdown: fs.readFileSync(summaryFile, "utf8"),
    warnings: out.split("\n").filter((l) => l.startsWith("::warning")),
    stdout: out,
  };
}

/** The same on the synthetic jobs of this file (times and attempt numbers made by `jobsDoc`). */
const summary = (jobs: Job[], results: Results = {}, env: Record<string, string> = {}, attempt?: unknown) =>
  runSummary(jobsDoc(jobs), { results, env, attempt });

describe("the run summary: time budgets (T5, C4)", () => {
  it.each([
    [419, 0], // 6:59
    [420, 0], // 7:00 — within the budget
    [421, 1], // 7:01
  ])("a job of %i s → %i warning", (seconds, n) => {
    const { markdown, warnings } = summary([{ name: "e2e shard 1-of-4", conclusion: "success", seconds }]);
    expect(warnings).toHaveLength(n);
    if (n) expect(warnings[0]).toContain("e2e shard 1-of-4 7:01");
    expect(markdown).toContain(
      `| e2e shard 1-of-4 | 성공 | ${seconds === 419 ? "6:59" : seconds === 420 ? "7:00" : "7:01"} |`,
    );
  });

  it.each([
    [599, 0], // 9:59
    [600, 0], // 10:00
    [601, 1], // 10:01
  ])("a run of %i s (first job start to last job end) → %i run warning", (end, n) => {
    const { markdown, warnings } = summary([
      { name: "lint", conclusion: "success", start: 0, seconds: 60 },
      { name: "build", conclusion: "success", start: 2, seconds: 50 },
      { name: "e2e shard 1-of-4", conclusion: "success", start: end - 400, seconds: 400 },
    ]);
    expect(warnings.filter((w) => w.includes("실행 예산"))).toHaveLength(n);
    expect(markdown).toContain(`실행 시간 ${end === 599 ? "9:59" : end === 600 ? "10:00" : "10:01"}`);
  });

  it("the summary job itself and earlier attempts stay out of the run time; results are labelled", () => {
    const { markdown, warnings } = summary(
      [
        { name: "build", conclusion: "success", start: 0, seconds: 50, attempt: 2 }, // kept from attempt 1
        { name: "test shard 2-of-4", conclusion: "success", start: 7200, seconds: 300, attempt: 2 }, // the re-run
        { name: "e2e shard heavy", conclusion: "failure", start: 7210, seconds: 70, attempt: 2 },
        { name: "test shard tagged", conclusion: "skipped", start: 7200, attempt: 2 },
        { name: "summary", conclusion: "success", start: 9000, seconds: 900, attempt: 2 }, // never counted
      ],
      {},
      { RUN_ATTEMPT: "2" },
      { run_attempt: 2, run_started_at: at(7190) },
    );
    expect(markdown).toContain("실행 시간 5:00");
    expect(markdown).toContain("러너 시간 합 6:10");
    expect(markdown).toContain("| build | 성공 (앞 시도) | 0:50 |");
    expect(markdown).toContain("| e2e shard heavy | 실패 | 1:10 |");
    expect(markdown).toContain("| test shard tagged | 건너뜀 | — |");
    expect(markdown).not.toContain("| summary |");
    expect(warnings).toEqual([]);
  });

  it("a re-run's summary warns only about this attempt: a job kept from an earlier attempt over 7:00 is shown, not warned", () => {
    const { markdown, warnings } = summary(
      [
        { name: "e2e shard 3-of-6", conclusion: "success", start: 0, seconds: 421, attempt: 2 }, // 7:01, kept from attempt 1
        { name: "test shard 2-of-3", conclusion: "success", start: 7200, seconds: 23, attempt: 2 }, // the re-run, 0:23
      ],
      {},
      { RUN_ATTEMPT: "2" },
      { run_attempt: 2, run_started_at: at(7190) },
    );
    expect(warnings).toEqual([]);
    expect(markdown).toContain("| e2e shard 3-of-6 | 성공 (앞 시도) | 7:01 | 넘음(앞 시도) |");
    expect(markdown).toContain("| test shard 2-of-3 | 성공 | 0:23 |  |");
    expect(markdown).toContain("실행 시간 0:23");
    // The same jobs in attempt 1's own summary: the 7:01 job is warned about there.
    const first = summary(
      [{ name: "e2e shard 3-of-6", conclusion: "success", seconds: 421, attempt: 1 }],
      {},
      { RUN_ATTEMPT: "1" },
    );
    expect(first.warnings).toHaveLength(1);
  });

  it("a documentation-only pull request: shards skipped, a matrix skipped as a whole shown as '(모두)' — no warning", () => {
    const { markdown, warnings } = summary(
      [
        { name: "test shard ${{ matrix.id }}", conclusion: "skipped" },
        { name: "e2e shard ${{ matrix.id }}", conclusion: "skipped" },
        { name: "lint", conclusion: "success", seconds: 70 },
      ],
      {},
      {},
    );
    expect(markdown).toContain("| test shard (모두) | 건너뜀 | — |");
    expect(markdown).toContain("| e2e shard (모두) | 건너뜀 | — |");
    expect(warnings).toEqual([]);
  });

  it("no job list (the API failed) still gives a summary, and nothing from the environment is shown (S1)", () => {
    const dir = tmp();
    const summaryFile = path.join(dir, "s.md");
    const r = spawnSync(
      process.execPath,
      [SCRIPT, "summary", path.join(dir, "missing.json"), path.join(dir, "none")],
      {
        env: {
          PATH: process.env.PATH ?? "",
          GITHUB_STEP_SUMMARY: summaryFile,
          SYNTHETIC_ENV_VALUE: "synthetic-value-never-shown",
        },
      },
    );
    expect(r.status).toBe(0);
    const md = fs.readFileSync(summaryFile, "utf8");
    expect(md).toContain("작업 시간을 읽지 못했어요.");
    expect(md + r.stdout.toString()).not.toContain("synthetic-value-never-shown");
  });
});

// #394: a re-run of the failed jobs. The jobs API gives every job of the list this attempt's number, and a job kept from
// an earlier attempt keeps that attempt's times. `fixtures/ci-reruns.json` holds both attempts of five real `ci` runs
// (the first: `attempts/1/jobs`, the second: `jobs?filter=latest`) with six fields a job, and each attempt's record.
type ApiJob = {
  name: string;
  status: string;
  conclusion: string;
  run_attempt: number;
  started_at: string;
  completed_at: string;
};
type Attempt = { attempt: { run_attempt: number; run_started_at: string }; list: { jobs: ApiJob[] } };
const RERUNS = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/ci-reruns.json"), "utf8"),
) as Record<string, Record<"1" | "2", Attempt>>;

/** A copy of one attempt of a recorded run, to change in a case. */
const recorded = (run: string, n: "1" | "2") => structuredClone(RERUNS[run]![n]);
const jobNamed = (list: Attempt["list"], name: string) => list.jobs.find((j) => j.name === name)!;
const later = (time: string, s: number) =>
  new Date(Date.parse(time) + s * 1000).toISOString().replace(".000", "");
const move = (job: ApiJob, s: number) => {
  job.started_at = later(job.started_at, s);
  job.completed_at = later(job.completed_at, s);
};
const lasting = (job: ApiJob, s: number) => {
  job.completed_at = later(job.started_at, s);
};
/** The summary of a recorded (or changed) attempt, as its own `summary` job would write it. */
const summaryOf = ({ attempt, list }: Attempt, results: Results = {}) =>
  runSummary(list, { attempt, results, env: { RUN_ATTEMPT: String(attempt.run_attempt) } });

const times = (text: string, piece: string) => text.split(piece).length - 1;
/** The time table's rows: job → its result, time and "over 7:00" cells. */
const rows = (markdown: string) =>
  new Map(
    markdown
      .split("### ")[0]!
      .split("\n")
      .filter((line) => line.startsWith("| ") && !line.startsWith("| 작업 |"))
      .map((line) => {
        const [, name, label, time, over] = line.split("|").map((cell) => cell.trim());
        return [name!, { label: label!, time: time!, over: over! }];
      }),
  );
const runWarnings = (warnings: string[]) => warnings.filter((w) => w.includes("실행 예산"));
const jobWarnings = (warnings: string[]) => warnings.filter((w) => w.includes("작업 예산"));

/** 50338205399's second attempt with one job over 7:00 kept from the first and one of its own (#394, C3 b). */
const twoOver = () => {
  const run = recorded("50338205399", "2");
  lasting(jobNamed(run.list, "e2e shard 1-of-6"), 421); // ends 16:35:38, before the attempt's start
  lasting(jobNamed(run.list, "e2e shard 3-of-6"), 421);
  for (const name of ["e2e", "summary"]) move(jobNamed(run.list, name), 105);
  return run;
};

describe("a re-run of the failed jobs (#394)", () => {
  it.each([
    ["50338205399", "5:22", "5:20"],
    ["50414290371", "5:43", "5:36"],
    ["50416383650", "5:18", "9:41"],
    ["50438005655", "4:19", "4:13"],
    ["50459355716", "3:44", "3:31"],
  ])("C1·C2: run %s's second attempt is timed by its own jobs — %s, runner sum %s", (id, run, sum) => {
    const { markdown, warnings } = summaryOf(recorded(id, "2"));
    expect(warnings).toEqual([]);
    expect(markdown).toContain(`실행 시간 ${run} (`);
    expect(markdown).toContain(`러너 시간 합 ${sum}\n`);
  });

  it.each([
    [599, "9:59", 0],
    [600, "10:00", 0],
    [601, "10:01", 1],
  ])("C1: this attempt's jobs span %i s (%s) → %i run warning", (span, shown, n) => {
    const run = recorded("50338205399", "2");
    const shard = jobNamed(run.list, "e2e shard 3-of-6");
    const check = jobNamed(run.list, "e2e");
    lasting(shard, 300);
    check.started_at = shard.completed_at;
    check.completed_at = later(shard.started_at, span);
    const { markdown, warnings } = summaryOf(run);
    expect(runWarnings(warnings)).toHaveLength(n);
    expect(jobWarnings(warnings)).toEqual([]);
    expect(markdown).toContain(`실행 시간 ${shown}`);
  });

  it("C1: a job that started the very second the attempt did belongs to it", () => {
    const run = recorded("50338205399", "2");
    jobNamed(run.list, "e2e shard 3-of-6").started_at = run.attempt.run_started_at;
    const { markdown } = summaryOf(run);
    expect(markdown).toContain("실행 시간 5:31");
    expect(times(markdown, "(앞 시도)")).toBe(19);
  });

  it("C3: the kept jobs are marked and keep their times; this attempt's two are not marked", () => {
    const second = rows(summaryOf(recorded("50338205399", "2")).markdown);
    const first = rows(summaryOf(recorded("50338205399", "1")).markdown);
    const ran = ["e2e shard 3-of-6", "e2e"];
    expect(second.size).toBe(21);
    const kept = [...second].filter(([, row]) => row.label.includes("(앞 시도)"));
    expect(kept).toHaveLength(19);
    for (const [name, row] of kept) expect([name, row.time]).toEqual([name, first.get(name)!.time]);
    for (const name of ran) expect(second.get(name)!.label).toBe("성공");
  });

  it("C3: over 7:00 — this attempt's job is warned about, the kept one only marked", () => {
    const { markdown, warnings } = summaryOf(twoOver());
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("e2e shard 3-of-6 7:01");
    expect(rows(markdown).get("e2e shard 1-of-6")).toEqual({
      label: "성공 (앞 시도)",
      time: "7:01",
      over: "넘음(앞 시도)",
    });
    expect(markdown).toContain("실행 시간 7:07 (");
    expect(markdown).toContain("러너 시간 합 7:05\n");
  });

  it("C3: the kept job was warned about in the attempt that ran it", () => {
    const run = recorded("50338205399", "1");
    lasting(jobNamed(run.list, "e2e shard 1-of-6"), 421);
    const { warnings } = summaryOf(run);
    expect(jobWarnings(warnings)).toHaveLength(1);
    expect(warnings[0]).toContain("e2e shard 1-of-6 7:01");
  });

  it.each([
    ["50338205399", "6:43", "57:31"],
    ["50414290371", "6:34", "58:36"],
    ["50416383650", "6:28", "57:53"],
    ["50438005655", "6:08", "56:14"],
    ["50459355716", "6:05", "58:06"],
  ])("C4: run %s's first attempt is as before — %s, runner sum %s", (id, run, sum) => {
    const { markdown, warnings } = summaryOf(recorded(id, "1"));
    expect(warnings).toEqual([]);
    expect(markdown).toContain(`실행 시간 ${run} (`);
    expect(markdown).toContain(`러너 시간 합 ${sum}\n`);
    expect(markdown).not.toContain("앞 시도");
  });

  it("C4: the first attempt does not depend on the record — the same text with it, without it, with a wrong one", () => {
    const { attempt, list } = recorded("50338205399", "1");
    lasting(jobNamed(list, "e2e shard 1-of-6"), 421); // a warning to compare as well
    const [given, none, wrong] = [
      attempt,
      undefined,
      { run_attempt: 7, run_started_at: "2099-01-01T00:00:00Z" },
    ].map((record) => runSummary(list, { attempt: record }));
    expect(given!.warnings).toHaveLength(1);
    for (const other of [none!, wrong!]) {
      expect(other.markdown).toBe(given!.markdown);
      expect(other.stdout).toBe(given!.stdout);
    }
  });

  it("C6: a third attempt follows the same rule", () => {
    const run = recorded("50416383650", "2");
    run.attempt = { run_attempt: 3, run_started_at: later(run.attempt.run_started_at, 600) };
    for (const job of run.list.jobs) job.run_attempt = 3;
    for (const name of ["test shard 2-of-3", "test", "summary"]) {
      move(jobNamed(run.list, name), 600);
      jobNamed(run.list, name).conclusion = "success";
    }
    const { markdown, warnings } = summaryOf(run);
    expect(warnings).toEqual([]);
    expect(markdown).toContain("실행 시간 5:17 (");
    expect(markdown).toContain("러너 시간 합 5:11\n");
    expect(times(markdown, "(앞 시도)")).toBe(18);
  });

  /** 50338205399's first attempt run again as attempt 2, 900 s later — but for the jobs `keep` picks. */
  const again = (keep: (job: ApiJob) => boolean) => {
    const run = recorded("50338205399", "1");
    run.attempt = { run_attempt: 2, run_started_at: later(run.attempt.run_started_at, 900) };
    for (const job of run.list.jobs) {
      job.run_attempt = 2;
      if (keep(job)) continue;
      move(job, 900);
      job.conclusion = "success";
    }
    return run;
  };

  it("C6: after a cancelled first attempt, the jobs that had finished are kept", () => {
    const run = again((job) => job.completed_at < "2026-12-18T16:30:00Z");
    const { markdown, warnings } = summaryOf(run);
    expect(warnings).toEqual([]);
    expect(markdown).toContain("실행 시간 6:28 (");
    expect(markdown).toContain("러너 시간 합 52:28\n");
    expect(times(markdown, "(앞 시도)")).toBe(6);
  });

  it("C6: every job run again counts like a first attempt", () => {
    const { markdown, warnings } = summaryOf(again(() => false));
    expect(warnings).toEqual([]);
    expect(markdown).toContain("실행 시간 6:43 (");
    expect(markdown).toContain("러너 시간 합 57:31\n");
    expect(times(markdown, "(앞 시도)")).toBe(0);
  });

  it("C7: the slow tests and the counts take a kept shard's results and a re-run one's, with no warning", () => {
    const job = (name: string, from: number, to: number): ApiJob => ({
      name,
      status: "completed",
      conclusion: "success",
      run_attempt: 2,
      started_at: at(from),
      completed_at: at(to),
    });
    const slowTest = (file: string) =>
      playwrightReport([
        { file, line: 3, title: "long", project: "desktop", status: "expected", ms: 21_000 },
      ]);
    const { markdown, warnings, stdout } = summaryOf(
      {
        attempt: { run_attempt: 2, run_started_at: at(320) },
        list: { jobs: [job("e2e shard 1-of-6", 0, 300), job("e2e shard 3-of-6", 330, 500)] },
      },
      { e2e: { "1-of-6": slowTest("a.spec.ts"), "3-of-6": slowTest("b.spec.ts") } },
    );
    expect(warnings).toEqual([]);
    expect(markdown).toContain("| 21.0초 | e2e shard 1-of-6 | [desktop] e2e/a.spec.ts:3 › long |");
    expect(markdown).toContain("| 21.0초 | e2e shard 3-of-6 | [desktop] e2e/b.spec.ts:3 › long |");
    expect(markdown).toContain("| playwright (setup 0번 — 묶음마다) | 2 | 0 | 0 | 목록과 대조 | 0 | 0 |");
    expect(markdown).not.toContain("결과 없음:");
    expect(markdown + stdout).not.toContain("synthetic-value-never-shown");
  });

  it.each([
    ["an empty list (the fetch failed)", [] as string[]],
    ["only the summary job", ["summary"]],
  ])("C10: a second attempt with %s → the job times could not be read", (_, names) => {
    const run = recorded("50338205399", "2");
    run.list.jobs = run.list.jobs.filter((j) => names.includes(j.name));
    const { markdown, warnings } = summaryOf(run);
    expect(times(markdown, "작업 시간을 읽지 못했어요.")).toBe(1);
    expect(warnings).toEqual([]);
  });

  it.each([
    ["an empty record (the fetch failed)", {}],
    ["no record file", undefined],
    ["another attempt's record", { run_attempt: 1, run_started_at: "2026-12-18T16:27:48Z" }],
    ["a start that is not a time", { run_attempt: 2, run_started_at: "not a time" }],
    ["a start that is only a number", { run_attempt: 2, run_started_at: "0" }],
    ["a start with no time of day", { run_attempt: 2, run_started_at: "2026-12-18" }],
  ])("C10: a second attempt with %s is not judged; every job over 7:00 is warned about", (_, record) => {
    const { markdown, warnings } = runSummary(twoOver().list, { attempt: record, env: { RUN_ATTEMPT: "2" } });
    expect(times(markdown, "판정하지 못했어요")).toBe(1);
    expect(markdown).toContain("실행 시간: 판정하지 못했어요 — 2번째 시도의 시작 시각을 읽지 못해");
    expect(runWarnings(warnings)).toEqual([]);
    expect(jobWarnings(warnings)).toHaveLength(2);
    expect(markdown).not.toContain("러너 시간 합");
    expect(markdown).not.toContain("앞 시도)");
    for (const name of ["e2e shard 1-of-6", "e2e shard 3-of-6"])
      expect(rows(markdown).get(name)).toEqual({ label: "성공", time: "7:01", over: "넘음" });
  });

  it("C11: only the summary job ran again — no run time, no runner sum, no warning", () => {
    const run = recorded("50338205399", "1");
    run.attempt = { run_attempt: 2, run_started_at: "2026-12-18T16:36:12Z" };
    for (const job of run.list.jobs) {
      job.run_attempt = 2;
      job.conclusion = "success";
    }
    lasting(jobNamed(run.list, "e2e shard 1-of-6"), 421);
    const self = jobNamed(run.list, "summary");
    self.started_at = later(run.attempt.run_started_at, 9);
    self.completed_at = later(run.attempt.run_started_at, 27);
    const { markdown, warnings } = summaryOf(run);
    expect(warnings).toEqual([]);
    expect(markdown).not.toContain("실행 시간");
    expect(markdown).not.toContain("러너 시간 합");
    const table = rows(markdown);
    expect(table.size).toBe(21);
    for (const row of table.values()) expect(row.label).toBe("성공 (앞 시도)");
    expect(table.get("e2e shard 1-of-6")!.over).toBe("넘음(앞 시도)");
  });
});

describe("tests over 20 s (T6, C6) and missing results", () => {
  const jobs: Job[] = [
    { name: "test shard 1-of-4", conclusion: "success", seconds: 200 },
    { name: "test shard tagged", conclusion: "success", seconds: 250 },
    { name: "e2e shard 1-of-4", conclusion: "success", seconds: 300 },
    { name: "e2e shard 2-of-4", conclusion: "failure", seconds: 300 },
  ];
  it("lists them, marks the ones in a normal shard, and warns only for budgets", () => {
    const { markdown, warnings } = summary(jobs, {
      vitest: {
        "1-of-4": vitestReport({
          "apps/server/test/a.test.ts": [{ name: "a slow one", status: "passed", ms: 21_000 }],
        }),
        tagged: vitestReport({
          "packages/shared/test/b.test.ts": [
            { name: "a tagged one", status: "passed", ms: 90_000, tags: ["slow"] },
          ],
        }),
      },
      e2e: {
        "1-of-4": playwrightReport([
          { file: "chat.spec.ts", line: 7, title: "long", project: "mobile", status: "expected", ms: 20_001 },
        ]),
      },
    });
    expect(markdown).toContain("| 21.0초 | test shard 1-of-4 | apps/server/test/a.test.ts › a slow one | 예");
    expect(markdown).toMatch(
      /\| 90\.0초 \| test shard tagged \| packages\/shared\/test\/b\.test\.ts › a tagged one \| {2}\|/,
    );
    expect(markdown).toContain("| 20.0초 | e2e shard 1-of-4 | [mobile] e2e/chat.spec.ts:7 › long | 예");
    expect(warnings).toEqual([]);
    // e2e shard 2-of-4 ran but left no results: unknown, not "none over 20 s".
    expect(markdown).toContain("결과 없음: e2e shard 2-of-4");
  });
});

describe("the test counts (C7)", () => {
  it("vitest: each test runs once in its kind of shard; originally skipped, filtered, missing and twice are told apart", () => {
    const { markdown } = summary([{ name: "test shard 1-of-4", conclusion: "success" }], {
      vitest: {
        "1-of-4": vitestReport({
          "a.test.ts": [
            { name: "plain", status: "passed" },
            { name: "skipped by itself", status: "skipped" },
            { name: "slow", status: "skipped", tags: ["slow"] }, // filtered out here
            { name: "lost slow", status: "skipped", tags: ["slow"] }, // filtered here, and never in the tagged shard
            { name: "twice", status: "passed" },
          ],
        }),
        "2-of-4": vitestReport({
          "b.test.ts": [{ name: "twice", status: "passed" }],
          "a.test.ts": [{ name: "twice", status: "passed" }],
        }),
        tagged: vitestReport({
          "a.test.ts": [
            { name: "plain", status: "skipped" }, // filtered out here
            { name: "skipped by itself", status: "skipped" },
            { name: "slow", status: "passed", tags: ["slow"] },
          ],
          "export.test.ts": [{ name: "browser", status: "passed", tags: ["browser"] }],
          "tools.test.ts": [{ name: "heavy file", status: "skipped" }], // filtered out here
        }),
        // A tagged shard by file (the Markdown growth tests have one to themselves, #362): tagged tests belong there too.
        "tagged-growth": vitestReport({
          "growth.test.ts": [
            { name: "grows", status: "passed", tags: ["slow"] },
            { name: "quick", status: "skipped" }, // filtered out here, run in 3-of-4
          ],
        }),
        "3-of-4": vitestReport({
          "growth.test.ts": [
            { name: "grows", status: "skipped", tags: ["slow"] }, // filtered out here
            { name: "quick", status: "passed" },
          ],
        }),
        // An untagged shard by file (file-tools.test.ts has one to itself): untagged tests belong there too.
        "file-tools": vitestReport({ "tools.test.ts": [{ name: "heavy file", status: "passed" }] }),
      },
    });
    // ran: plain, slow, browser, b's twice, heavy file, grows, quick; originally skipped: 1; filtered: plain, "skipped by
    // itself" and heavy file in the tagged shard, slow and lost slow in 1-of-4, quick in tagged-growth, grows in 3-of-4;
    // missing: lost slow; twice: a's twice.
    expect(markdown).toContain("| vitest | 7 | 1 | 7 | 1 | 1 | 0 |");
    expect(markdown).toContain("- 확인: a.test.ts › twice");
  });

  it("playwright: setup apart, a test in two shards, a @slow test in a normal shard", () => {
    const setup = {
      file: "first-run.setup.ts",
      line: 7,
      title: "first run",
      project: "setup",
      status: "expected",
    };
    const { markdown } = summary([], {
      e2e: {
        "1-of-4": playwrightReport([
          setup,
          { file: "a.spec.ts", line: 3, title: "one", project: "desktop", status: "expected" },
          {
            file: "a.spec.ts",
            line: 9,
            title: "slow one",
            project: "desktop",
            status: "expected",
            tags: ["@slow"],
          },
        ]),
        "2-of-4": playwrightReport([
          setup,
          { file: "a.spec.ts", line: 3, title: "one", project: "desktop", status: "expected" },
          { file: "b.spec.ts", line: 4, title: "skips", project: "mobile", status: "skipped" },
        ]),
        heavy: playwrightReport([
          setup,
          {
            file: "c.spec.ts",
            line: 5,
            title: "heavy",
            project: "desktop-heavy",
            status: "expected",
            tags: ["heavy"],
          },
        ]),
      },
    });
    expect(markdown).toContain("| playwright (setup 3번 — 묶음마다) | 1 | 1 | 0 | 목록과 대조 | 1 | 1 |");
    expect(markdown).toContain("- 확인: [desktop] e2e/a.spec.ts › one");
    expect(markdown).toContain("- 확인: [desktop] e2e/a.spec.ts › slow one (1-of-4)");
  });
});

describe("a shard's log: every test's time", () => {
  it("slowest first, with project and file; a missing file is said so", () => {
    const dir = tmp();
    const file = path.join(dir, "e2e-results.json");
    fs.writeFileSync(
      file,
      JSON.stringify(
        playwrightReport([
          { file: "a.spec.ts", line: 3, title: "quick", project: "desktop", status: "expected", ms: 900 },
          { file: "a.spec.ts", line: 9, title: "slow", project: "mobile", status: "expected", ms: 25_000 },
        ]),
      ),
    );
    const r = spawnSync(process.execPath, [SCRIPT, "tests", "playwright", file]);
    expect(r.status).toBe(0);
    const lines = r.stdout.toString().trim().split("\n");
    expect(lines[0]).toBe("playwright: 시험 2개 — 돎 2, 안 돎 0, 20초 넘음 1");
    expect(lines[1]).toMatch(/^\s+25\.0s {2}expected {3}\[mobile\] e2e\/a\.spec\.ts:9 › slow$/);
    expect(lines[2]).toMatch(/^\s+0\.9s {2}expected {3}\[desktop\] e2e\/a\.spec\.ts:3 › quick$/);
    const gone = spawnSync(process.execPath, [SCRIPT, "tests", "vitest", path.join(dir, "none.json")]);
    expect(gone.status).toBe(0);
    expect(gone.stdout.toString()).toContain("결과 없음:");
  });
});
