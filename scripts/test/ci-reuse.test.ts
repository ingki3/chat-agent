import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// #377 (principle T4): the same tree is tested once. scripts/ci/reuse.mjs finds an earlier run that passed every test
// and e2e shard on the tree this run tests; scripts/ci/aggregate.sh lets the required checks `test` and `e2e` pass when
// the shards were skipped on purpose. GitHub is a stand-in `gh` answering the REST API's shapes (artifacts, a workflow
// run, its jobs, the pulls from a branch, a pull request's events); git is a real repository with real merges.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CI = path.join(root, "scripts/ci");
const REPO = "owner/app";
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/** The shards a run of this repository's ci.yml has — every row of its two matrices (R3). */
const SHARDS = [
  ...["1-of-3", "2-of-3", "3-of-3", "file-tools", "tagged"].map((id) => `test shard ${id}`),
  ...["1-of-6", "2-of-6", "3-of-6", "4-of-6", "5-of-6", "6-of-6", "slow", "heavy", "meeting-tab"].map(
    (id) => `e2e shard ${id}`,
  ),
];

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * The repository: dev and main start at R0 (this repository's ci.yml and an app file). feat/x branches from R0; dev
 * then moves on twice (D1, D2), so feat/x's merge is not its own tree. Release 1 merges dev D1 into main with a merge
 * commit (no merge back); feat/y is squashed into dev (DEV3); release 2 is dev DEV3 into main MAIN1, which is not an
 * ancestor of DEV3. feat/z changes ci.yml (one more shard), feat/evil rewrites it; conf-a and conf-b conflict.
 */
const at = {
  repo: "",
  R0: "",
  H: "",
  D1: "",
  D2: "",
  M1: "",
  M2: "",
  MAIN1: "",
  HY: "",
  DEV3: "",
  TREL: "",
  HZ: "",
  TZ: "",
  HE: "",
  CA: "",
  CB: "",
};
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=ci", "-c", "user.email=ci@example.invalid", ...args], {
    cwd: at.repo,
    env: { ...process.env, ...GIT_ENV },
    encoding: "utf8",
  }).trim();
function commit(files: Record<string, string>, message: string) {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(at.repo, file)), { recursive: true });
    fs.writeFileSync(path.join(at.repo, file), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}
const merge = (base: string, head: string) =>
  git("merge-tree", "--write-tree", base, head).split("\n")[0] ?? "";
const treeOf = (commitSha: string) => git("rev-parse", `${commitSha}^{tree}`);

beforeAll(() => {
  at.repo = tmp("ci-reuse-repo-");
  const ci = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
  git("init", "-q", "-b", "dev");
  at.R0 = commit({ ".github/workflows/ci.yml": ci, "app.txt": "app\n" }, "R0");
  git("branch", "main");
  git("checkout", "-q", "-b", "feat/x", at.R0);
  at.H = commit({ "feature.txt": "x\n" }, "feature x");
  git("checkout", "-q", "dev");
  at.D1 = commit({ "dev.txt": "1\n" }, "dev 1");
  at.M1 = merge(at.D1, at.H);
  at.D2 = commit({ "dev.txt": "2\n" }, "dev 2");
  at.M2 = merge(at.D2, at.H);
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "release 1", at.D1);
  at.MAIN1 = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "feat/y", at.D2);
  at.HY = commit({ "y.txt": "y\n" }, "feature y");
  git("checkout", "-q", "dev");
  git("merge", "-q", "--squash", "feat/y");
  git("commit", "-q", "-m", "feature y (squashed)");
  at.DEV3 = git("rev-parse", "HEAD");
  at.TREL = merge(at.MAIN1, at.DEV3);
  const slow = '          - { id: "slow", args: "--project=desktop --project=mobile --grep @slow" }\n';
  expect(ci).toContain(slow);
  git("checkout", "-q", "-b", "feat/z", at.D2);
  at.HZ = commit(
    {
      ".github/workflows/ci.yml": ci.replace(
        slow,
        `${slow}          - { id: "extra", args: "--project=desktop --project=mobile --grep @extra" }\n`,
      ),
    },
    "feature z: one more shard",
  );
  at.TZ = merge(at.D2, at.HZ);
  git("checkout", "-q", "-b", "feat/evil", at.D2);
  at.HE = commit({ ".github/workflows/ci.yml": `${ci}# rewritten to upload any record\n` }, "rewritten");
  git("checkout", "-q", "-b", "conf-a", at.R0);
  at.CA = commit({ "app.txt": "a\n" }, "a");
  git("checkout", "-q", "-b", "conf-b", at.R0);
  at.CB = commit({ "app.txt": "b\n" }, "b");
  git("checkout", "-q", "dev");
});

const artifactsPath = (tree: string) => `repos/${REPO}/actions/artifacts?name=ci-pass-${tree}&per_page=100`;
const runPath = (id: number) => `repos/${REPO}/actions/runs/${id}`;
const jobsPath = (id: number) => `repos/${REPO}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
const pullsPath = (branch: string) =>
  `repos/${REPO}/pulls?state=all&head=${encodeURIComponent(`owner:${branch}`)}&per_page=100`;
const eventsPath = (n: number) => `repos/${REPO}/issues/${n}/events?per_page=100`;

type Answer = unknown;
const FAIL = { fail: "HTTP 502" };
/**
 * Runs reuse.mjs for `tree` in the repository, with a stand-in `gh` on PATH that answers `gh api [--paginate --slurp]
 * <path>` from `answers` (a path left out, or answered FAIL, fails; --slurp wraps the answer as one page).
 */
function reuse(tree: string, answers: Record<string, Answer>) {
  const dir = tmp("ci-reuse-gh-");
  const paths = Object.keys(answers);
  paths.forEach((p, i) => {
    const a = answers[p];
    if (a !== FAIL)
      fs.writeFileSync(path.join(dir, `a${i + 1}`), typeof a === "string" ? a : JSON.stringify(a));
  });
  fs.writeFileSync(path.join(dir, "paths"), `${paths.join("\n")}\n`);
  fs.writeFileSync(
    path.join(dir, "gh"),
    `#!/bin/sh
for last; do :; done
n=$(grep -nxF -e "$last" "${dir}/paths" | head -n 1 | cut -d: -f1)
if [ "$1" != api ] || [ -z "$n" ] || [ ! -f "${dir}/a$n" ]; then echo "gh: HTTP 502" >&2; exit 1; fi
case " $* " in *" --slurp "*) printf '['; cat "${dir}/a$n"; printf ']' ;; *) cat "${dir}/a$n" ;; esac
`,
  );
  fs.chmodSync(path.join(dir, "gh"), 0o755);
  const r = spawnSync(process.execPath, [path.join(CI, "reuse.mjs"), tree], {
    cwd: at.repo,
    env: {
      PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
      HOME: dir,
      GITHUB_REPOSITORY: REPO,
      GH_TOKEN: "synthetic-not-a-token",
      ...GIT_ENV,
    },
  });
  return { status: r.status, out: r.stdout.toString().trim(), err: r.stderr.toString() };
}

function artifact(runId: number, tree: string, created: string, more: Record<string, unknown> = {}) {
  return {
    id: runId * 10,
    name: `ci-pass-${tree}`,
    size_in_bytes: 41,
    expired: false,
    created_at: created,
    updated_at: created,
    expires_at: "2027-03-18T00:00:00Z",
    workflow_run: { id: runId, repository_id: 1, head_repository_id: 1 },
    ...more,
  };
}
const list = (...artifacts: unknown[]) => ({ total_count: artifacts.length, artifacts });

function run(id: number, branch: string, head: string, more: Record<string, unknown> = {}) {
  return {
    id,
    name: "ci",
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_branch: branch,
    head_sha: head,
    run_attempt: 1,
    created_at: "2026-12-18T01:00:00Z",
    repository: { id: 1, full_name: REPO },
    head_repository: { id: 1, full_name: REPO },
    ...more,
  };
}
type Job = { id: number; name: string; status: string; conclusion: string | null; run_attempt: number };
/** The run's latest jobs: every job of ci.yml with `shards` as its shards, all passed — then `change`d. */
function jobs(shards = SHARDS, change: (jobs: Job[]) => void = () => {}) {
  const all = ["changes", "lint", "typecheck", "build", ...shards, "test", "e2e", "summary"].map(
    (name, i) => ({
      id: 900 + i,
      name,
      status: "completed",
      conclusion: "success" as string | null,
      run_attempt: 1,
    }),
  );
  change(all);
  return { total_count: all.length, jobs: all };
}
type Pull = { number: number; branch: string; head: string; baseRef: string; base: string; created?: string };
function pull(p: Pull) {
  return {
    number: p.number,
    state: "open",
    created_at: p.created ?? "2026-12-18T00:30:00Z",
    head: { ref: p.branch, sha: p.head, repo: { full_name: REPO } },
    base: { ref: p.baseRef, sha: p.base, repo: { full_name: REPO } },
  };
}
type Source = Omit<Pull, "number"> & {
  id: number;
  run?: Record<string, unknown>;
  jobs?: unknown;
  pulls?: unknown;
  events?: unknown;
};
/** Everything GitHub says about a run: the run, its jobs, the pulls from its branch (its own) and that one's events. */
function source(s: Source) {
  return {
    [runPath(s.id)]: run(s.id, s.branch, s.head, s.run),
    [jobsPath(s.id)]: s.jobs ?? jobs(),
    [pullsPath(s.branch)]: s.pulls ?? [pull({ number: s.id, ...s })],
    [eventsPath(s.id)]: s.events ?? [],
  };
}
/** feat/x's run 101: its pull request into dev at D1, so it tested M1 (not feat/x's own tree — dev moved on). */
const featX = (more: Partial<Source> = {}): Source => ({
  id: 101,
  branch: "feat/x",
  head: at.H,
  baseRef: "dev",
  base: at.D1,
  ...more,
});
const reused = { status: 0, out: "101" };
const runsAll = { status: 0, out: "" };

describe("reuse.mjs — R2: the tree the run tested is its pull request's merge (#377, T4, default 1)", () => {
  it("the fixture: feat/x's merges are not its own tree, and release 2's base is not an ancestor of its head", () => {
    expect(new Set([at.M1, at.M2, treeOf(at.H)]).size).toBe(3);
    expect(at.TREL).toBe(treeOf(at.DEV3));
    expect(
      spawnSync("git", ["merge-base", "--is-ancestor", at.MAIN1, at.DEV3], { cwd: at.repo }).status,
    ).toBe(1);
  });

  it("dev moved on before the run: the record of the merge it tested is reused (C2)", () => {
    const r = reuse(at.M1, {
      [artifactsPath(at.M1)]: list(artifact(101, at.M1, "2026-12-18T01:00:00Z")),
      ...source(featX()),
    });
    expect(r).toMatchObject(reused);
    expect(r.err).toContain(
      `dev ${at.D1} merged with ${at.H} (pull request #101) is this tree, and all 14 shards passed`,
    );
  });

  it("a record that names the head's own tree for a run that tested the merge is refused", () => {
    const head = treeOf(at.H);
    const r = reuse(head, {
      [artifactsPath(head)]: list(artifact(101, head, "2026-12-18T01:00:00Z")),
      ...source(featX()),
    });
    expect(r).toMatchObject(runsAll);
    expect(r.err).toContain(`is tree ${at.M1}, not this tree`);
  });

  it("dev moved on again: a record that names the new merge, for the run that tested the old one, is refused", () => {
    const r = reuse(at.M2, {
      [artifactsPath(at.M2)]: list(artifact(101, at.M2, "2026-12-18T01:00:00Z")),
      ...source(featX()),
    });
    expect(r).toMatchObject(runsAll);
  });

  it("a record left by a pull request that rewrote ci.yml: its merge carries that ci.yml, not this tree", () => {
    const r = reuse(at.M2, {
      [artifactsPath(at.M2)]: list(artifact(102, at.M2, "2026-12-18T01:00:00Z")),
      ...source({ id: 102, branch: "feat/evil", head: at.HE, baseRef: "dev", base: at.D2 }),
    });
    expect(r).toMatchObject(runsAll);
  });

  it("release pull request (dev → main): the run of the last pull request merged into dev is reused (C2(a))", () => {
    const r = reuse(at.TREL, {
      [artifactsPath(at.TREL)]: list(artifact(103, at.TREL, "2026-12-18T01:00:00Z")),
      ...source({
        id: 103,
        branch: "feat/y",
        head: at.HY,
        baseRef: "dev",
        base: at.D2,
        pulls: [
          {
            ...pull({ number: 103, branch: "feat/y", head: at.HY, baseRef: "dev", base: at.D2 }),
            state: "closed",
          },
        ],
      }),
    });
    expect(r).toMatchObject({ status: 0, out: "103" });
  });

  it("release pull request: an earlier run of a release — main into which dev merges is no ancestor of dev — is reused", () => {
    const r = reuse(at.TREL, {
      [artifactsPath(at.TREL)]: list(artifact(104, at.TREL, "2026-12-18T01:00:00Z")),
      ...source({ id: 104, branch: "dev", head: at.DEV3, baseRef: "main", base: at.MAIN1 }),
    });
    expect(r).toMatchObject({ status: 0, out: "104" });
    expect(r.err).toContain(`main ${at.MAIN1} merged with ${at.DEV3} (pull request #104) is this tree`);
  });

  // Lazy: the commits exist once the repository is made.
  const own = (more: Partial<Pull> = {}) => pull({ number: 101, ...featX(), ...more });
  it.each<[string, () => Partial<Source>]>([
    ["no pull request from its branch", () => ({ pulls: [] })],
    ["its branch's pull request has moved on to another head", () => ({ pulls: [own({ head: at.D2 })] })],
    [
      "two pull requests from its branch at that head (into dev and into main)",
      () => ({ pulls: [own(), own({ number: 201, baseRef: "main", base: at.MAIN1 })] }),
    ],
    [
      "its pull request was opened after the run",
      () => ({ pulls: [own({ created: "2026-12-18T02:00:00Z" })] }),
    ],
    ["its pull request's base was changed (retargeted)", () => ({ events: [{ event: "base_ref_changed" }] })],
    [
      "its pull request's base was changed by GitHub (the base branch was deleted)",
      () => ({ events: [{ event: "automatic_base_change_succeeded" }] }),
    ],
    ["its pull request is into another branch", () => ({ pulls: [own({ baseRef: "release" })] })],
    [
      "its pull request is from a fork",
      () => ({
        pulls: [{ ...own(), head: { ref: "feat/x", sha: at.H, repo: { full_name: "someone/app" } } }],
      }),
    ],
  ])("the pull request cannot be told — %s: refused, everything runs", (_case, more) => {
    const r = reuse(at.M1, {
      [artifactsPath(at.M1)]: list(artifact(101, at.M1, "2026-12-18T01:00:00Z")),
      ...source(featX(more())),
    });
    expect(r).toMatchObject(runsAll);
    expect(r.err).toContain("refused (R2)");
  });

  it("a base and head that conflict (GitHub makes no merge to test): refused", () => {
    const r = reuse(at.M1, {
      [artifactsPath(at.M1)]: list(artifact(105, at.M1, "2026-12-18T01:00:00Z")),
      ...source({ id: 105, branch: "conf-a", head: at.CA, baseRef: "dev", base: at.CB }),
    });
    expect(r).toMatchObject(runsAll);
    expect(r.err).toContain("is a conflict, not this tree");
  });

  it.each<[string, () => Record<string, Answer>]>([
    ["the base commit cannot be fetched", () => source(featX({ base: "e".repeat(40) }))],
    ["the pulls cannot be read", () => ({ ...source(featX()), [pullsPath("feat/x")]: FAIL })],
    ["the pull request's events cannot be read", () => ({ ...source(featX()), [eventsPath(101)]: FAIL })],
  ])("C3(g): %s — exit 2, everything runs", (_case, answers) => {
    const r = reuse(at.M1, {
      [artifactsPath(at.M1)]: list(artifact(101, at.M1, "2026-12-18T01:00:00Z")),
      ...answers(),
    });
    expect(r).toMatchObject({ status: 2, out: "" });
  });
});

describe("reuse.mjs — R3: every shard of this tree's ci.yml passed (#377, default 2)", () => {
  const withJobs = (answer: unknown) => ({
    [artifactsPath(at.M1)]: list(artifact(101, at.M1, "2026-12-18T01:00:00Z")),
    ...source(featX({ jobs: answer })),
  });
  const conclude = (name: string, conclusion: string) => (all: Job[]) => {
    for (const j of all) if (j.name === name) j.conclusion = conclusion;
  };

  it("all 14 shards, each once and passed: reused", () => {
    expect(reuse(at.M1, withJobs(jobs()))).toMatchObject(reused);
  });

  it.each(SHARDS)("%s missing: refused", (name) => {
    const r = reuse(at.M1, withJobs(jobs(SHARDS.filter((s) => s !== name))));
    expect(r).toMatchObject(runsAll);
    expect(r.err).toContain(`refused (R3) — missing: ${name}`);
  });

  it.each(SHARDS)("%s skipped: refused", (name) => {
    const r = reuse(at.M1, withJobs(jobs(SHARDS, conclude(name, "skipped"))));
    expect(r).toMatchObject(runsAll);
    expect(r.err).toContain(`not passed: ${name} (skipped)`);
  });

  it.each<[string, unknown]>([
    ["a shard failed (the run's latest attempt)", jobs(SHARDS, conclude("test shard 2-of-3", "failure"))],
    ["a shard cancelled", jobs(SHARDS, conclude("e2e shard 4-of-6", "cancelled"))],
    ["a shard twice", jobs([...SHARDS, "e2e shard slow"])],
    ["a shard this tree's ci.yml does not have", jobs([...SHARDS, "e2e shard 7-of-6"])],
    [
      "a matrix skipped as a whole (its unexpanded job name)",
      jobs(["test shard ${{ matrix.id }}", "e2e shard ${{ matrix.id }}"]),
    ],
    ["a list GitHub cut short", { ...jobs(), total_count: 120 }],
  ])("%s: refused", (_case, answer) => {
    const r = reuse(at.M1, withJobs(answer));
    expect(r).toMatchObject(runsAll);
    expect(r.err).toContain("refused (R3)");
  });

  it("the shards come from the tree's own ci.yml: a tree that adds a shard needs it too", () => {
    const answers = (shards: string[]) => ({
      [artifactsPath(at.TZ)]: list(artifact(106, at.TZ, "2026-12-18T01:00:00Z")),
      ...source({ id: 106, branch: "feat/z", head: at.HZ, baseRef: "dev", base: at.D2, jobs: jobs(shards) }),
    });
    expect(reuse(at.TZ, answers(SHARDS))).toMatchObject(runsAll);
    expect(reuse(at.TZ, answers([...SHARDS, "e2e shard extra"]))).toMatchObject({ status: 0, out: "106" });
  });
});

describe("reuse.mjs — R1 and the records (#377, defaults 2·3·6·7·18)", () => {
  const one = (more: Partial<Source> = {}) => ({
    [artifactsPath(at.M1)]: list(artifact(101, at.M1, "2026-12-18T01:00:00Z")),
    ...source(featX(more)),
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
    ["a run without its branch", { head_branch: null }],
  ])("C3%s: not reused — everything runs", (_case, more) => {
    const r = reuse(at.M1, one({ run: more }));
    expect(r).toMatchObject(runsAll);
    expect(r.err).toContain("refused (R1)");
  });

  it("the newest reusable record wins; a run that failed later is passed over for an older one that passed", () => {
    const r = reuse(at.M1, {
      [artifactsPath(at.M1)]: list(
        artifact(101, at.M1, "2026-12-18T01:00:00Z"),
        artifact(205, at.M1, "2026-12-18T05:00:00Z"),
        artifact(150, at.M1, "2026-12-18T03:00:00Z"),
      ),
      ...source(featX({ id: 205, run: { conclusion: "failure" } })), // C3(a): uploaded, then another job failed
      ...source(featX({ id: 150 })),
      ...source(featX()),
    });
    expect(r).toMatchObject({ status: 0, out: "150" });
  });

  it("a run with several records (re-uploaded on a re-run) is asked about once", () => {
    const r = reuse(at.M1, {
      ...one({ run: { run_attempt: 2 } }),
      [artifactsPath(at.M1)]: list(
        artifact(101, at.M1, "2026-12-18T02:00:00Z"),
        artifact(101, at.M1, "2026-12-18T01:00:00Z"),
      ),
    });
    expect(r).toMatchObject(reused);
    expect(r.err.match(/run 101:/g)).toHaveLength(1);
  });

  it("C3(f): no record, an expired record (kept 90 days — default 18), or another tree's record: everything runs", () => {
    expect(reuse(at.M1, { [artifactsPath(at.M1)]: list() })).toMatchObject(runsAll);
    expect(
      reuse(at.M1, {
        ...one(),
        [artifactsPath(at.M1)]: list(artifact(101, at.M1, "2026-12-18T01:00:00Z", { expired: true })),
      }),
    ).toMatchObject(runsAll);
    expect(
      reuse(at.M1, { ...one(), [artifactsPath(at.M1)]: list(artifact(101, at.M2, "2026-12-18T01:00:00Z")) }),
    ).toMatchObject(runsAll);
  });

  it("C3(g): GitHub that cannot be read exits 2 (the workflow then runs everything)", () => {
    expect(reuse(at.M1, {})).toMatchObject({ status: 2, out: "" }); // the record list
    for (const p of [runPath(101), jobsPath(101)])
      expect(reuse(at.M1, { ...one(), [p]: FAIL })).toMatchObject({ status: 2, out: "" });
    expect(reuse(at.M1, { [artifactsPath(at.M1)]: "{not json" })).toMatchObject({ status: 2, out: "" });
    expect(reuse("not-a-tree", {})).toMatchObject({ status: 2, out: "" });
    expect(reuse("a".repeat(40), { [artifactsPath("a".repeat(40))]: list() })).toMatchObject({
      status: 2,
      out: "",
    }); // no such tree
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
