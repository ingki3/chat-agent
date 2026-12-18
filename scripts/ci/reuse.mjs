#!/usr/bin/env node
// CI (#377, principle T4 — the same tree is tested once): which earlier run already passed every test and e2e shard on
// the tree this run tests? Usage: `node scripts/ci/reuse.mjs <tree>` in a checkout of this run's merge commit, with
// GH_TOKEN and GITHUB_REPOSITORY set (`gh api`; `git` merges and reads the trees).
//
// A run that passed every test and e2e shard leaves the record `ci-pass-<tree>` (ci.yml, the `summary` job). The
// record only nominates a run: its name and its upload come from that run's own workflow, which a pull request can
// change. Every fact is then read from GitHub itself, never from the record:
//   R1 the run: this workflow file, a `pull_request` run from this repository (never a fork's), completed and passed
//      (the runs API).
//   R2 the tree it tested: a pull_request run tests its pull request's merge — the base branch's commit merged with
//      the head commit — and executes that merge's own ci.yml. The head commit and branch come from the runs API, the
//      base commit from the pull request GitHub records for them (the pulls API): the only one from that branch whose
//      head is that commit and which was opened before the run, into dev or main, its base never changed (the issue
//      events API). `git merge-tree` merges the two here, and the merge must be this very tree: then that run tested
//      this tree with this tree's ci.yml — the workflow this run executes. No ancestry is assumed: a release pull
//      request merges dev into main, which is not an ancestor of dev. A record named for another tree (or left by a
//      pull request that changed ci.yml) names a run whose merge is another tree, and is refused; so is a run whose
//      pull request cannot be told (none, several, opened after it, retargeted, into another branch) or whose merge
//      conflicts.
//   R3 its shards: the run's jobs (the jobs API, latest attempts) are exactly the shards this tree's ci.yml runs —
//      `test shard <id>` and `e2e shard <id>` for every id of its two matrices — each once, each passed. A run with a
//      shard missing, skipped, cancelled or failed is not reused.
// Candidates are tried newest first; an expired record (kept 90 days) is no record. Every refusal is logged (stderr).
//
// Prints the reusable run's id, or nothing. Exits 2 when GitHub or git cannot be read: the caller then runs everything.
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const WORKFLOW = ".github/workflows/ci.yml";
/** The branches ci.yml runs pull requests into (`on.pull_request.branches`). */
export const BASES = ["dev", "main"];
/** Issue events that change a pull request's base after it was opened. */
const RETARGETED = new Set(["base_ref_changed", "automatic_base_change_succeeded"]);
const SHA = /^[0-9a-f]{40}$/;

/** R1: a completed, passed pull request run of this workflow from this repository. */
export function reusable(run) {
  return (
    !!run &&
    run.path === WORKFLOW &&
    run.event === "pull_request" &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    typeof run.head_sha === "string" &&
    SHA.test(run.head_sha) &&
    typeof run.head_branch === "string" &&
    typeof run.head_repository?.full_name === "string" &&
    run.head_repository.full_name === run.repository?.full_name
  );
}

/**
 * The shard jobs a run of `workflow` (ci.yml's text) has: the `test-shard` and `e2e-shard` jobs' name
 * (`… ${{ matrix.id }}`) for each `id` of their matrix. Throws when either cannot be read.
 */
export function shardsOf(workflow) {
  const names = [];
  for (const job of ["test-shard", "e2e-shard"]) {
    const start = workflow.indexOf(`\n  ${job}:\n`);
    const rest = start < 0 ? "" : workflow.slice(start + 1);
    const end = rest.slice(1).search(/\n {2}\S/); // the next job (or its comment)
    const block = end < 0 ? rest : rest.slice(0, end + 1);
    const name = /^ {4}name: (.*\$\{\{ matrix\.id \}\}.*)$/m.exec(block)?.[1];
    const ids = [...block.matchAll(/^ {10}- (?:\{ )?id: "?([\w.-]+)"?/gm)].map((m) => m[1]);
    if (!name || ids.length === 0) throw new Error(`cannot read the matrix of ${job} in ${WORKFLOW}`);
    for (const id of ids) names.push(name.replace("${{ matrix.id }}", id));
  }
  return names;
}

/** R3: why the run's latest jobs (the jobs API's answer) are not exactly `expected`, each once and passed — or "". */
export function shardProblem(answer, expected) {
  const jobs = answer?.jobs ?? [];
  if (answer?.total_count !== jobs.length)
    return `the jobs list is incomplete (${jobs.length} of ${answer?.total_count})`;
  const shards = jobs.filter((j) => /^(test|e2e) shard /.test(j?.name ?? ""));
  const count = (name) => shards.filter((j) => j.name === name).length;
  const missing = expected.filter((name) => count(name) === 0);
  if (missing.length > 0) return `missing: ${missing.join(", ")}`;
  const twice = expected.filter((name) => count(name) > 1);
  if (twice.length > 0) return `more than once: ${twice.join(", ")}`;
  const other = shards.filter((j) => !expected.includes(j.name)).map((j) => j.name);
  if (other.length > 0) return `not this tree's shards: ${other.join(", ")}`;
  const failed = shards.filter((j) => j.conclusion !== "success").map((j) => `${j.name} (${j.conclusion})`);
  return failed.length > 0 ? `not passed: ${failed.join(", ")}` : "";
}

/**
 * R2's pull request: the only one GitHub records (`pulls`, the pulls API's answer for the run's branch) from the run's
 * branch whose head is the run's head commit and which was opened before the run — into dev or main, from and into
 * this repository, its base never changed (`eventsOf(number)`, the issue events API). `{ pull }` or `{ why }`.
 */
export function pullOf(run, pulls, eventsOf) {
  const repo = run.repository.full_name;
  const own = (pulls ?? []).filter(
    (p) =>
      p?.head?.ref === run.head_branch &&
      p.head.sha === run.head_sha &&
      p.head.repo?.full_name === repo &&
      Date.parse(p.created_at) <= Date.parse(run.created_at),
  );
  if (own.length !== 1)
    return {
      why: `${own.length === 0 ? "no pull request" : `${own.length} pull requests`} from ${run.head_branch} at ${run.head_sha} opened before the run`,
    };
  const [pull] = own;
  if (!BASES.includes(pull.base?.ref) || pull.base.repo?.full_name !== repo || !SHA.test(pull.base.sha ?? ""))
    return { why: `pull request #${pull.number} is into ${pull.base?.ref ?? "an unknown branch"}` };
  if ((eventsOf(pull.number) ?? []).some((e) => RETARGETED.has(e?.event)))
    return { why: `pull request #${pull.number} changed its base after it was opened` };
  return { pull };
}

/**
 * The newest reusable run among the tree's records. `artifacts` is the API's list; `shards` the shard jobs a run of
 * this tree's ci.yml has (`shardsOf`). `runOf(id)`, `jobsOf(id)`, `pullsOf(run)` and `eventsOf(number)` read GitHub;
 * `mergeOf(base, head)` is git's merge of the two (undefined on a conflict). They throw when they cannot read.
 */
export function pick(tree, artifacts, { shards, runOf, jobsOf, pullsOf, eventsOf, mergeOf, log = () => {} }) {
  const name = `ci-pass-${tree}`;
  const candidates = (artifacts ?? [])
    .filter((a) => a?.name === name && a.expired === false && Number.isInteger(a.workflow_run?.id))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const seen = new Set();
  for (const a of candidates) {
    const id = a.workflow_run.id;
    if (seen.has(id)) continue;
    seen.add(id);
    const run = runOf(id);
    if (!reusable(run)) {
      log(`run ${id}: refused (R1) — not a passed pull_request run of ${WORKFLOW} from this repository`);
      continue;
    }
    const problem = shardProblem(jobsOf(id), shards);
    if (problem) {
      log(`run ${id}: refused (R3) — ${problem}`);
      continue;
    }
    const { pull, why } = pullOf(run, pullsOf(run), eventsOf);
    if (!pull) {
      log(`run ${id}: refused (R2) — ${why}`);
      continue;
    }
    const merged = mergeOf(pull.base.sha, run.head_sha);
    const what = `${pull.base.ref} ${pull.base.sha} merged with ${run.head_sha} (pull request #${pull.number})`;
    if (merged !== tree) {
      log(`run ${id}: refused (R2) — ${what} is ${merged ? `tree ${merged}` : "a conflict"}, not this tree`);
      continue;
    }
    log(`run ${id}: ${what} is this tree, and all ${shards.length} shards passed`);
    return run.id;
  }
  return undefined;
}

function gh(path, pages = false) {
  const out = execFileSync("gh", ["api", ...(pages ? ["--paginate", "--slurp"] : []), path], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 26,
  });
  const json = JSON.parse(out);
  return pages ? json.flat() : json;
}

function git(...args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 26,
    timeout: 300_000,
  });
}

/**
 * `git merge-tree` of base and head: the tree GitHub tests for a pull request with that base and head, or undefined
 * when they conflict (GitHub makes no merge commit then, so no run tested one). The checkout is shallow: the merge
 * needs their history, fetched first.
 */
function mergeTree(base, head) {
  const has = (commit) => spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`]).status === 0;
  const shallow = git("rev-parse", "--is-shallow-repository").trim() === "true";
  if (shallow || !has(base) || !has(head))
    git("fetch", "--quiet", "--no-tags", ...(shallow ? ["--unshallow"] : []), "origin", base, head);
  const r = spawnSync("git", ["merge-tree", "--write-tree", base, head], {
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  if (r.status === 0) return r.stdout.split("\n")[0].trim();
  if (r.status === 1) return undefined;
  throw new Error(`git merge-tree ${base} ${head}: ${(r.stderr ?? "").trim().split("\n")[0]}`);
}

function main() {
  const tree = process.argv[2] ?? "";
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  if (!SHA.test(tree) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error("usage: reuse.mjs <40-hex tree> (GITHUB_REPOSITORY=owner/name)");
    process.exit(2);
  }
  const owner = repo.split("/")[0];
  try {
    // The shards a run of this tree has: this tree's own ci.yml — the workflow this run executes.
    const shards = shardsOf(git("show", `${tree}:${WORKFLOW}`));
    const list = gh(`repos/${repo}/actions/artifacts?name=ci-pass-${tree}&per_page=100`);
    const id = pick(tree, list.artifacts, {
      shards,
      runOf: (runId) => gh(`repos/${repo}/actions/runs/${runId}`),
      jobsOf: (runId) => gh(`repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`),
      pullsOf: (run) =>
        gh(
          `repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${run.head_branch}`)}&per_page=100`,
          true,
        ),
      eventsOf: (number) => gh(`repos/${repo}/issues/${number}/events?per_page=100`, true),
      mergeOf: mergeTree,
      log: (line) => console.error(line),
    });
    if (id !== undefined) console.log(String(id));
  } catch (e) {
    console.error(`cannot read the records: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
