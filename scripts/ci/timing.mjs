#!/usr/bin/env node
// CI (#377): time and test reports — principles T5 (time budgets), T6 (tests over 20 s run apart), and the test counts
// that show the shards neither drop nor repeat a test. No dependencies: it runs on the runner's own Node.
//
//   node scripts/ci/timing.mjs tests <vitest|playwright> <results.json>
//     Every test of one shard with its time, slowest first, into that job's log.
//   node scripts/ci/timing.mjs summary <jobs.json> <results dir> [<attempt.json>]
//     The run summary: every job's time against its budget (7:00 a job, 10:00 the run), the tests over 20 s, and the
//     test counts. Writes Markdown to $GITHUB_STEP_SUMMARY (stdout without it); warns (::warning) only when a budget is
//     exceeded. Environment: RUN_ATTEMPT (this attempt), SELF_JOB (this job's name, left out), GITHUB_WORKSPACE (paths
//     are shown relative to it). attempt.json is this attempt's record (run_attempt, run_started_at): in a re-run it
//     tells the jobs that ran now from those kept from an earlier attempt (#394).
//
// Shown: job names, results, times, run ids, test names and their files — nothing from the environment (S1).
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const JOB_BUDGET_S = 7 * 60;
export const RUN_BUDGET_S = 10 * 60;
export const SLOW_TEST_MS = 20_000;

const RESULT_LABEL = {
  success: "성공",
  failure: "실패",
  skipped: "건너뜀",
  cancelled: "취소",
  neutral: "중립",
};

export function clock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const seconds = (from, to) => (Date.parse(to) - Date.parse(from)) / 1000;
const workspace = () => process.env.GITHUB_WORKSPACE || process.cwd();
const relative = (file) => {
  const rel = path.relative(workspace(), file);
  return rel.startsWith("..") || path.isAbsolute(rel) ? path.basename(file) : rel.split(path.sep).join("/");
};

/** Vitest's JSON report as rows: one per test. */
export function vitestRows(report) {
  const rows = [];
  for (const file of report?.testResults ?? []) {
    for (const t of file.assertionResults ?? []) {
      rows.push({
        file: relative(file.name ?? ""),
        name: t.fullName ?? t.title ?? "",
        project: "",
        ms: typeof t.duration === "number" ? t.duration : 0,
        status: t.status ?? "skipped",
        ran: t.status === "passed" || t.status === "failed",
        tags: Array.isArray(t.tags) ? t.tags : [],
      });
    }
  }
  return rows;
}

/** Playwright's JSON report as rows: one per test and project. */
export function playwrightRows(report) {
  const rows = [];
  const walk = (suite, titles) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const ms = (t.results ?? []).reduce(
          (sum, r) => sum + (typeof r.duration === "number" ? r.duration : 0),
          0,
        );
        rows.push({
          file: `e2e/${spec.file ?? suite.file ?? ""}`,
          line: spec.line,
          name: [...titles, spec.title].filter(Boolean).join(" › "),
          project: t.projectName ?? "",
          ms,
          status: t.status ?? "skipped",
          ran: t.status === "expected" || t.status === "unexpected" || t.status === "flaky",
          tags: Array.isArray(spec.tags) ? spec.tags.map((x) => (x.startsWith("@") ? x : `@${x}`)) : [],
        });
      }
    }
    for (const child of suite.suites ?? [])
      walk(child, child.title && child.title !== child.file ? [...titles, child.title] : titles);
  };
  for (const suite of report?.suites ?? []) walk(suite, []);
  return rows;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** `tests`: every test of one shard, slowest first. */
export function testsReport(tool, file) {
  const report = readJson(file);
  if (!report) return [`결과 없음: ${file} — 이 묶음의 시험 시간을 알 수 없어요(초과 0건으로 치지 않음).`];
  const rows = tool === "vitest" ? vitestRows(report) : playwrightRows(report);
  rows.sort((a, b) => b.ms - a.ms);
  const ran = rows.filter((r) => r.ran).length;
  const over = rows.filter((r) => r.ms > SLOW_TEST_MS).length;
  const lines = [`${tool}: 시험 ${rows.length}개 — 돎 ${ran}, 안 돎 ${rows.length - ran}, 20초 넘음 ${over}`];
  for (const r of rows) {
    const where = r.line ? `${r.file}:${r.line}` : r.file;
    lines.push(
      `${(r.ms / 1000).toFixed(1).padStart(7)}s  ${r.status.padEnd(10)} ${r.project ? `[${r.project}] ` : ""}${where} › ${r.name}`,
    );
  }
  return lines;
}

/**
 * A shard's kind: vitest — tagged (`tagged`, `tagged-<name>`) or untagged (normal); Playwright — normal (n-of-N), slow, or
 * a project's own.
 */
const shardKind = (tool, id) => {
  if (tool === "vitest") return /^tagged(-|$)/.test(id) ? "tagged" : "normal";
  if (/^\d/.test(id)) return "normal";
  if (id.startsWith("slow")) return "slow";
  return "own";
};

/** Which kind of shard a test belongs in: vitest by its tags, Playwright by its project and tags. */
const designated = (tool, row) => {
  if (tool === "vitest")
    return row.tags.includes("slow") || row.tags.includes("browser") ? "tagged" : "normal";
  if (row.project !== "desktop" && row.project !== "mobile") return "own";
  return row.tags.includes("@slow") ? "slow" : "normal";
};

/**
 * The test counts (C7): ran once in its kind of shard, originally skipped, filtered out (by tags in a shard of the other
 * kind — Vitest reports those as skipped; Playwright leaves them out), missing (Vitest only: never in a shard of its
 * kind), ran in two shards, ran in the wrong kind of shard. Playwright's `setup` runs in every shard by design: counted
 * apart. A test's id is its file, project and name.
 */
export function inventory(tool, shards) {
  const tests = new Map();
  let setupRuns = 0;
  for (const { id, rows } of shards) {
    const kind = shardKind(tool, id);
    for (const r of rows) {
      if (tool === "playwright" && r.project === "setup") {
        if (r.ran) setupRuns++;
        continue;
      }
      const key = `${r.file}\u0000${r.project}\u0000${r.name}`;
      let t = tests.get(key);
      if (!t) tests.set(key, (t = { row: r, seen: [] }));
      t.seen.push({ id, kind, ran: r.ran, status: r.status });
      if (r.tags.length > t.row.tags.length) t.row = r;
    }
  }
  const c = {
    ran: 0,
    skipped: 0,
    filtered: 0,
    missing: 0,
    twice: 0,
    wrongShard: 0,
    setupRuns,
    wrong: [],
    twiceList: [],
  };
  for (const t of tests.values()) {
    const want = designated(tool, t.row);
    const ranIn = t.seen.filter((s) => s.ran);
    const fitting = t.seen.filter(
      (s) => s.kind === want || (want === "own" && s.kind !== "normal" && s.kind !== "slow"),
    );
    c.filtered += t.seen.filter((s) => !s.ran && !fitting.includes(s)).length;
    if (new Set(ranIn.map((s) => s.id)).size >= 2) {
      c.twice++;
      c.twiceList.push(t.row);
    } else if (ranIn.length >= 1) {
      if (fitting.some((s) => s.ran)) c.ran++;
      else {
        c.wrongShard++;
        c.wrong.push({ ...t.row, shard: ranIn[0].id });
      }
    } else if (fitting.length) c.skipped++;
    else if (tool === "vitest") c.missing++;
    else c.skipped++;
  }
  return c;
}

function listResults(dir) {
  const found = { vitest: [], playwright: [] };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const m = /^results-(test|e2e)-(.+)$/.exec(e.name);
    if (!m) continue;
    const tool = m[1] === "test" ? "vitest" : "playwright";
    const file = path.join(dir, e.name, tool === "vitest" ? "vitest-results.json" : "e2e-results.json");
    const report = readJson(file);
    if (report)
      found[tool].push({ id: m[2], rows: tool === "vitest" ? vitestRows(report) : playwrightRows(report) });
  }
  return found;
}

/** GitHub's timestamp: date, time and zone. `Date.parse` alone also takes "0" or a bare date. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** When this attempt started — only from its own record; anything else tells nothing. */
function attemptStart(record, attempt) {
  if (record?.run_attempt !== attempt || typeof record.run_started_at !== "string") return undefined;
  if (!TIMESTAMP.test(record.run_started_at)) return undefined;
  const ms = Date.parse(record.run_started_at);
  return Number.isNaN(ms) ? undefined : ms;
}

/** `summary`: Markdown for the run summary, and the warnings (budgets only). */
export function summary(jobsDoc, resultsDir, env = process.env, attemptDoc) {
  const attempt = Number(env.RUN_ATTEMPT || 1);
  const self = env.SELF_JOB || "summary";
  const jobs = (jobsDoc?.jobs ?? []).filter((j) => j.name !== self);
  // A re-run of the failed jobs lists the jobs it kept too, under this attempt's number (#394): one that started before
  // the attempt did is kept from an earlier attempt. Without that start they cannot be told apart, so no run time.
  const since = attempt > 1 ? attemptStart(attemptDoc, attempt) : undefined;
  const warnings = [];
  const md = ["## CI 시간 (원칙 T5 — 작업 7:00, 실행 10:00)", ""];
  if (!jobs.length) md.push("작업 시간을 읽지 못했어요.", "");
  else {
    md.push("| 작업 | 결과 | 시간 | 7:00 넘음 |", "|---|---|---:|---|");
    const mine = []; // this attempt's finished jobs: the run time and the runner sum
    for (const j of jobs) {
      const done = j.started_at && j.completed_at && j.conclusion !== "skipped";
      const s = done ? seconds(j.started_at, j.completed_at) : undefined;
      let label = RESULT_LABEL[j.conclusion] ?? (j.status === "completed" ? String(j.conclusion) : "진행 중");
      // A job kept from an earlier attempt is shown, but warned about only once — in its own attempt's summary.
      const earlier = since !== undefined && Date.parse(j.started_at) < since;
      if (earlier) label += " (앞 시도)";
      if (done && !earlier) mine.push(j);
      const over = s !== undefined && s > JOB_BUDGET_S;
      if (over && !earlier)
        warnings.push(`::warning title=CI 시간 예산::${j.name} ${clock(s)} — 작업 예산 7:00을 넘었어요`);
      // A matrix job skipped as a whole keeps its unexpanded name (`test shard ${{ matrix.id }}`): say "all".
      const name = j.name.replace(/\$\{\{[^}]*\}\}/g, "(모두)");
      md.push(
        `| ${name} | ${label} | ${s === undefined ? "—" : clock(s)} | ${over ? (earlier ? "넘음(앞 시도)" : "넘음") : ""} |`,
      );
    }
    if (attempt > 1 && since === undefined)
      md.push(
        "",
        `실행 시간: 판정하지 못했어요 — ${attempt}번째 시도의 시작 시각을 읽지 못해 앞 시도에서 넘어온 작업을 가를 수 없어요`,
      );
    else if (mine.length) {
      const start = Math.min(...mine.map((j) => Date.parse(j.started_at)));
      const end = Math.max(...mine.map((j) => Date.parse(j.completed_at)));
      const run = (end - start) / 1000;
      const runner = mine.reduce((sum, j) => sum + seconds(j.started_at, j.completed_at), 0);
      if (run > RUN_BUDGET_S)
        warnings.push(`::warning title=CI 시간 예산::실행 ${clock(run)} — 실행 예산 10:00을 넘었어요`);
      md.push(
        "",
        `실행 시간 ${clock(run)}${run > RUN_BUDGET_S ? " — 10:00 넘음" : ""} (이번 시도의 첫 작업 시작~마지막 작업 끝, 이 요약 작업은 뺌) · 러너 시간 합 ${clock(runner)}`,
      );
    }
    md.push("");
  }

  const results = listResults(resultsDir);
  const expected = jobs.filter(
    (j) => / shard /.test(j.name) && (j.conclusion === "success" || j.conclusion === "failure"),
  );
  const have = new Set([
    ...results.vitest.map((r) => `test shard ${r.id}`),
    ...results.playwright.map((r) => `e2e shard ${r.id}`),
  ]);
  const missing = expected.filter((j) => !have.has(j.name)).map((j) => j.name);

  const slow = [];
  for (const tool of ["vitest", "playwright"])
    for (const { id, rows } of results[tool])
      for (const r of rows)
        if (r.ms > SLOW_TEST_MS)
          slow.push({
            ...r,
            shard: `${tool === "vitest" ? "test" : "e2e"} shard ${id}`,
            normal: shardKind(tool, id) === "normal",
          });
  slow.sort((a, b) => b.ms - a.ms);
  md.push("### 20초 넘은 시험 (원칙 T6)", "");
  if (!slow.length)
    md.push(missing.length ? "결과가 있는 묶음에서는 없어요(결과 없는 묶음은 아래)." : "없어요.");
  else {
    md.push("| 시간 | 묶음 | 시험 | 일반 묶음? |", "|---:|---|---|---|");
    for (const r of slow) {
      const where = r.line ? `${r.file}:${r.line}` : r.file;
      md.push(
        `| ${(r.ms / 1000).toFixed(1)}초 | ${r.shard} | ${r.project ? `[${r.project}] ` : ""}${where} › ${r.name.replace(/\|/g, "\\|")} | ${r.normal ? "예 — 표시(태그)와 시험별 제한을 붙여 따로 돌려야 함" : ""} |`,
      );
    }
  }
  md.push("");

  md.push("### 시험 수 (묶음이 시험을 빠뜨리거나 두 번 돌리지 않았는지)", "");
  md.push(
    "| 도구 | 돎 | 원래 건너뜀 | 필터로 뺌 | 빠짐 | 두 번 돎 | 다른 묶음에서 돎 |",
    "|---|---:|---:|---:|---:|---:|---:|",
  );
  for (const tool of ["vitest", "playwright"]) {
    if (!results[tool].length) {
      md.push(`| ${tool} | — | — | — | — | — | — |`);
      continue;
    }
    const c = inventory(tool, results[tool]);
    const setup = tool === "playwright" ? ` (setup ${c.setupRuns}번 — 묶음마다)` : "";
    md.push(
      `| ${tool}${setup} | ${c.ran} | ${c.skipped} | ${c.filtered} | ${tool === "vitest" ? c.missing : "목록과 대조"} | ${c.twice} | ${c.wrongShard} |`,
    );
    for (const r of [...c.twiceList, ...c.wrong].slice(0, 20))
      md.push(
        `- 확인: ${r.project ? `[${r.project}] ` : ""}${r.file} › ${r.name}${r.shard ? ` (${r.shard})` : ""}`,
      );
  }
  if (missing.length)
    md.push(
      "",
      `결과 없음: ${missing.join(", ")} — 이 묶음들의 시험 시간·수는 알 수 없어요(초과 0건으로 치지 않음).`,
    );
  md.push("");
  return { markdown: md.join("\n"), warnings };
}

function main() {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === "tests" && (a === "vitest" || a === "playwright") && b) {
    for (const line of testsReport(a, b)) console.log(line);
    return;
  }
  if (cmd === "summary" && a && b) {
    const { markdown, warnings } = summary(readJson(a), b, process.env, c ? readJson(c) : undefined);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
    else console.log(markdown);
    for (const w of warnings) console.log(w);
    return;
  }
  console.error(
    "usage: timing.mjs tests <vitest|playwright> <results.json> | summary <jobs.json> <results dir> [<attempt.json>]",
  );
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
