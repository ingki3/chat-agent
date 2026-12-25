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

/** Runs `timing.mjs summary` on these jobs and shard results; returns the Markdown and the warnings. */
function summary(
  jobs: Job[],
  results: { vitest?: Record<string, unknown>; e2e?: Record<string, unknown> } = {},
  env: Record<string, string> = {},
) {
  const dir = tmp();
  const jobsFile = path.join(dir, "jobs.json");
  fs.writeFileSync(jobsFile, JSON.stringify(jobsDoc(jobs)));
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
  const r = spawnSync(process.execPath, [SCRIPT, "summary", jobsFile, resultsDir], {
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
        { name: "build", conclusion: "success", start: 0, seconds: 50, attempt: 1 }, // kept from attempt 1
        { name: "test shard 2-of-4", conclusion: "success", start: 7200, seconds: 300, attempt: 2 }, // the re-run
        { name: "e2e shard heavy", conclusion: "failure", start: 7210, seconds: 70, attempt: 2 },
        { name: "test shard tagged", conclusion: "skipped", start: 7200, attempt: 2 },
        { name: "summary", conclusion: "success", start: 9000, seconds: 900, attempt: 2 }, // never counted
      ],
      {},
      { RUN_ATTEMPT: "2" },
    );
    expect(markdown).toContain("실행 시간 5:00");
    expect(markdown).toContain("러너 시간 합 6:10");
    expect(markdown).toContain("| build | 성공 (1번째 시도) | 0:50 |");
    expect(markdown).toContain("| e2e shard heavy | 실패 | 1:10 |");
    expect(markdown).toContain("| test shard tagged | 건너뜀 | — |");
    expect(markdown).not.toContain("| summary |");
    expect(warnings).toEqual([]);
  });

  it("a re-run's summary warns only about this attempt: a job kept from an earlier attempt over 7:00 is shown, not warned", () => {
    const { markdown, warnings } = summary(
      [
        { name: "e2e shard 3-of-6", conclusion: "success", start: 0, seconds: 421, attempt: 1 }, // 7:01, kept from attempt 1
        { name: "test shard 2-of-3", conclusion: "success", start: 7200, seconds: 23, attempt: 2 }, // the re-run, 0:23
      ],
      {},
      { RUN_ATTEMPT: "2" },
    );
    expect(warnings).toEqual([]);
    expect(markdown).toContain("| e2e shard 3-of-6 | 성공 (1번째 시도) | 7:01 | 넘음(앞 시도) |");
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
