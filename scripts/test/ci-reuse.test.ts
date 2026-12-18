import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// #377 (principle T4): the same tree is tested once. scripts/ci/reuse.mjs finds an earlier run that passed every test
// and e2e shard on this tree; scripts/ci/aggregate.sh lets the required checks `test` and `e2e` pass when the shards
// were skipped on purpose. The GitHub API answers below have the REST API's shape (artifacts list, workflow run, git
// commit, the run's jobs).
const CI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ci");
const REPO = "owner/app";
const TREE = "a".repeat(40);
const OTHER_TREE = "c".repeat(40);
const RECORD = `ci-pass-${TREE}`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type Answer = unknown | { fail: string };
/** Runs reuse.mjs with a stand-in `gh` on PATH that answers `gh api <path>` from `answers` (a path left out fails). */
function reuse(answers: Record<string, Answer>, tree = TREE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-reuse-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "answers.json"), JSON.stringify(answers));
  const gh = path.join(dir, "gh");
  fs.writeFileSync(
    gh,
    `#!${process.execPath}
const answers = JSON.parse(require("fs").readFileSync(${JSON.stringify(path.join(dir, "answers.json"))}, "utf8"));
const [cmd, p] = process.argv.slice(2);
const a = answers[p];
if (cmd !== "api" || a === undefined || (a && a.fail)) { process.stderr.write("gh: HTTP 502\\n"); process.exit(1); }
process.stdout.write(typeof a === "string" ? a : JSON.stringify(a));
`,
  );
  fs.chmodSync(gh, 0o755);
  const r = spawnSync(process.execPath, [path.join(CI, "reuse.mjs"), tree], {
    env: {
      PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
      GITHUB_REPOSITORY: REPO,
      GH_TOKEN: "synthetic-not-a-token",
    },
  });
  return { status: r.status, out: r.stdout.toString().trim(), err: r.stderr.toString() };
}

const artifactsPath = `repos/${REPO}/actions/artifacts?name=${RECORD}&per_page=100`;
const runPath = (id: number) => `repos/${REPO}/actions/runs/${id}`;
const jobsPath = (id: number) => `repos/${REPO}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
const commitPath = (sha: string) => `repos/${REPO}/git/commits/${sha}`;
/** A run's head commit: a distinct 40-hex SHA per run id. */
const headOf = (id: number) => id.toString(16).padStart(40, "b");

function artifact(runId: number, created: string, more: Record<string, unknown> = {}) {
  return {
    id: runId * 10,
    node_id: "MDg6QXJ0aWZhY3Qx",
    name: RECORD,
    size_in_bytes: 41,
    url: `https://api.github.com/repos/${REPO}/actions/artifacts/${runId * 10}`,
    archive_download_url: `https://api.github.com/repos/${REPO}/actions/artifacts/${runId * 10}/zip`,
    expired: false,
    created_at: created,
    updated_at: created,
    expires_at: "2027-03-18T00:00:00Z",
    workflow_run: {
      id: runId,
      repository_id: 1,
      head_repository_id: 1,
      head_branch: "feat/x",
      head_sha: headOf(runId),
    },
    ...more,
  };
}
function run(id: number, more: Record<string, unknown> = {}) {
  return {
    id,
    name: "ci",
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_branch: "feat/x",
    head_sha: headOf(id),
    run_attempt: 1,
    repository: { id: 1, full_name: REPO },
    head_repository: { id: 1, full_name: REPO },
    ...more,
  };
}
const commit = (sha: string, tree: string) => ({
  sha,
  tree: { sha: tree, url: "" },
  parents: [],
  message: "x",
});
const JOB_NAMES = [
  "changes",
  "lint",
  "test shard 1-of-3",
  "test shard tagged",
  "build",
  "e2e shard 1-of-6",
  "e2e shard slow",
  "summary",
];
function jobs(overrides: Record<string, string | null> = {}, names = JOB_NAMES) {
  const list = names
    .filter((n) => overrides[n] !== null)
    .map((name, i) => ({
      id: 900 + i,
      name,
      status: "completed",
      conclusion: overrides[name] ?? "success",
      run_attempt: 1,
    }));
  return { total_count: list.length, jobs: list };
}
const list = (...artifacts: unknown[]) => ({ total_count: artifacts.length, artifacts });
/** Everything GitHub says about a run that may be reused: the run, its commit (with `tree`) and its jobs. */
function sound(id: number, more: { run?: Record<string, unknown>; tree?: string; jobs?: unknown } = {}) {
  return {
    [runPath(id)]: run(id, more.run),
    [commitPath(headOf(id))]: commit(headOf(id), more.tree ?? TREE),
    [jobsPath(id)]: more.jobs ?? jobs(),
  };
}

describe("reuse.mjs — an earlier run that passed this tree (#377, T4)", () => {
  it("C2: a passed pull request run of this workflow and repository, whose commit is this tree and whose shards all passed", () => {
    const r = reuse({ [artifactsPath]: list(artifact(101, "2026-12-18T01:00:00Z")), ...sound(101) });
    expect(r).toMatchObject({ status: 0, out: "101" });
  });

  it("the newest reusable record wins; a run that failed later is passed over for an older one that passed", () => {
    const r = reuse({
      [artifactsPath]: list(
        artifact(101, "2026-12-18T01:00:00Z"),
        artifact(205, "2026-12-18T05:00:00Z"),
        artifact(150, "2026-12-18T03:00:00Z"),
      ),
      ...sound(205, { run: { conclusion: "failure" } }), // C3(a): uploaded, then another job failed
      ...sound(150),
      ...sound(101),
    });
    expect(r).toMatchObject({ status: 0, out: "150" });
  });

  it.each([
    ["(a) the run failed", { conclusion: "failure" }],
    ["(b) the run was cancelled after its record was uploaded", { conclusion: "cancelled" }],
    [
      "(c) the run is still in progress — never waited for (default 6)",
      { status: "in_progress", conclusion: null },
    ],
    ["(e) a fork's pull request (default 7)", { head_repository: { id: 2, full_name: "someone/app" } }],
    ["a run of another workflow", { path: ".github/workflows/other.yml", name: "other" }],
    ["a run of another event", { event: "push" }],
    ["a run without its repositories", { repository: null, head_repository: null }],
  ])("C3%s: not reused — everything runs", (_case, more) => {
    const r = reuse({
      [artifactsPath]: list(artifact(101, "2026-12-18T01:00:00Z")),
      ...sound(101, { run: more }),
    });
    expect(r).toMatchObject({ status: 0, out: "" });
  });

  it("R2: a record named for this tree that another tree's run left (its commit is not this tree) is refused", () => {
    const r = reuse({
      [artifactsPath]: list(artifact(101, "2026-12-18T01:00:00Z")),
      ...sound(101, { tree: OTHER_TREE }),
    });
    expect(r).toMatchObject({ status: 0, out: "" });
  });

  it("R2: a record left by a pull request that changed ci.yml — its run tested another tree, whatever the record says", () => {
    // The pull request rewrote the workflow to upload `ci-pass-<this tree>` without testing: same repository, this
    // workflow's path, a passed run, every job green — but its own commit carries the rewritten ci.yml.
    const forged = sound(101, { tree: "d".repeat(40) });
    const r = reuse({ [artifactsPath]: list(artifact(101, "2026-12-18T01:00:00Z")), ...forged });
    expect(r).toMatchObject({ status: 0, out: "" });
  });

  it.each([
    ["an e2e shard skipped", { "e2e shard slow": "skipped" }],
    ["a test shard failed (the run's latest attempt)", { "test shard tagged": "failure" }],
    ["a shard cancelled", { "e2e shard 1-of-6": "cancelled" }],
    ["no e2e shard at all", { "e2e shard 1-of-6": null, "e2e shard slow": null }],
    ["no test shard at all", { "test shard 1-of-3": null, "test shard tagged": null }],
  ])("R3: a partial run — %s — is refused", (_case, overrides) => {
    const r = reuse({
      [artifactsPath]: list(artifact(101, "2026-12-18T01:00:00Z")),
      ...sound(101, { jobs: jobs(overrides as Record<string, string | null>) }),
    });
    expect(r).toMatchObject({ status: 0, out: "" });
  });

  it("R3: a matrix skipped as a whole (its unexpanded job name) is no shard that passed", () => {
    const skipped = jobs({}, [
      "changes",
      "test shard ${{ matrix.id }}",
      "e2e shard ${{ matrix.id }}",
      "summary",
    ]);
    for (const j of skipped.jobs) if (j.name.includes("shard")) j.conclusion = "skipped";
    const r = reuse({
      [artifactsPath]: list(artifact(101, "2026-12-18T01:00:00Z")),
      ...sound(101, { jobs: skipped }),
    });
    expect(r).toMatchObject({ status: 0, out: "" });
  });

  it("C3(f): no record, an expired record (kept 90 days — supplement ⑤), or another tree's record: everything runs", () => {
    expect(reuse({ [artifactsPath]: list() })).toMatchObject({ status: 0, out: "" });
    expect(
      reuse({
        [artifactsPath]: list(artifact(101, "2026-12-18T01:00:00Z", { expired: true })),
        ...sound(101),
      }),
    ).toMatchObject({ status: 0, out: "" });
    expect(
      reuse({
        [artifactsPath]: list(artifact(101, "2026-12-18T01:00:00Z", { name: `ci-pass-${OTHER_TREE}` })),
        ...sound(101),
      }),
    ).toMatchObject({ status: 0, out: "" });
  });

  it("C3(g): GitHub that cannot be read exits 2 (the workflow then runs everything)", () => {
    const record = { [artifactsPath]: list(artifact(101, "2026-12-18T01:00:00Z")) };
    const all = sound(101);
    expect(reuse({})).toMatchObject({ status: 2, out: "" }); // the record list
    expect(reuse({ ...record, ...all, [runPath(101)]: { fail: "502" } })).toMatchObject({
      status: 2,
      out: "",
    });
    expect(reuse({ ...record, ...all, [commitPath(headOf(101))]: { fail: "502" } })).toMatchObject({
      status: 2,
      out: "",
    });
    expect(reuse({ ...record, ...all, [jobsPath(101)]: { fail: "502" } })).toMatchObject({
      status: 2,
      out: "",
    });
    expect(reuse({ [artifactsPath]: "{not json" })).toMatchObject({ status: 2, out: "" });
    expect(reuse({ [artifactsPath]: list() }, "not-a-tree")).toMatchObject({ status: 2, out: "" });
  });

  it("a run with several records (re-uploaded on a re-run) is asked about once", () => {
    const r = reuse({
      [artifactsPath]: list(artifact(101, "2026-12-18T02:00:00Z"), artifact(101, "2026-12-18T01:00:00Z")),
      ...sound(101, { run: { run_attempt: 2 } }),
    });
    expect(r).toMatchObject({ status: 0, out: "101" });
  });
});

describe("aggregate.sh — the required checks `test` and `e2e` (#219, #377)", () => {
  const aggregate = (...args: string[]) => spawnSync("bash", [path.join(CI, "aggregate.sh"), ...args]).status;
  it.each([
    [["success", "false", "false", "success"], 0], // every shard passed
    [["success", "true", "false", "skipped"], 0], // documentation only (#219)
    [["success", "false", "true", "skipped"], 0], // the same tree already passed (T4)
    [["success", "false", "false", "failure"], 1],
    [["success", "false", "false", "cancelled"], 1],
    [["success", "false", "false", "skipped"], 1], // skipped for no stated reason (e.g. the build failed)
    [["success", "false", "true", "failure"], 1],
    [["failure", "true", "false", "skipped"], 1], // the changes job failed: nothing says the shards may be skipped
    [["skipped", "false", "true", "skipped"], 1],
  ])("%j → exit %i", (args, status) => {
    expect(aggregate(...args)).toBe(status);
  });
});
