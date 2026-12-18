#!/usr/bin/env node
// CI (#377, principle T4 — the same tree is tested once): which earlier run already passed every test and e2e shard on
// this exact tree? Usage: `node scripts/ci/reuse.mjs <tree>` with GH_TOKEN and GITHUB_REPOSITORY set (`gh api`).
//
// A run that passed every test and e2e shard leaves the record `ci-pass-<tree>` (ci.yml, the `summary` job). The
// record only nominates a run: its name and its upload come from that run's own workflow, which a pull request can
// change. Every fact is then read from GitHub itself, never from the record:
//   R1 the run: this workflow file, a `pull_request` run from this repository (never a fork's), completed and passed;
//   R2 its code: the run's head commit (from the runs API) has exactly this tree (from the git API). So that run
//      tested this tree and executed this tree's own ci.yml — the very workflow this run executes. A record named for
//      another tree, or left by a pull request that changed ci.yml, points to a run of another tree and is refused.
//      Comparing ci.yml with the base branch's would add nothing: under R2 an untrustworthy ci.yml would make this run
//      untrustworthy without any reuse.
//   R3 its shards: the run's jobs (the jobs API, latest attempts) include test and e2e shards, and every one passed —
//      no partial run (a shard skipped, cancelled or failed) is reused.
// Candidates are tried newest first; an expired record (kept 90 days) is no record.
//
// Prints the reusable run's id, or nothing. Exits 2 when GitHub cannot be read: the caller then runs everything.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const WORKFLOW = ".github/workflows/ci.yml";

/** R1: a completed, passed pull request run of this workflow from this repository. */
export function reusable(run) {
  return (
    !!run &&
    run.path === WORKFLOW &&
    run.event === "pull_request" &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    typeof run.head_sha === "string" &&
    typeof run.head_repository?.full_name === "string" &&
    run.head_repository.full_name === run.repository?.full_name
  );
}

/** R3: the run's latest jobs include test and e2e shards, and every one of them passed. */
export function allShardsPassed(jobs) {
  const shards = (jobs ?? []).filter((j) => /^(test|e2e) shard /.test(j?.name ?? ""));
  return (
    shards.some((j) => j.name.startsWith("test shard ")) &&
    shards.some((j) => j.name.startsWith("e2e shard ")) &&
    shards.every((j) => j.conclusion === "success")
  );
}

/**
 * The newest reusable run among the tree's records. `artifacts` is the API's list; `runOf(id)`, `treeOf(commit)` and
 * `jobsOf(id)` read GitHub (they throw when it cannot be read).
 */
export function pick(tree, artifacts, { runOf, treeOf, jobsOf }) {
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
    if (!reusable(run)) continue; // R1
    if (treeOf(run.head_sha) !== tree) continue; // R2
    if (!allShardsPassed(jobsOf(run.id))) continue; // R3
    return run.id;
  }
  return undefined;
}

function gh(path) {
  const out = execFileSync("gh", ["api", path], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 26,
  });
  return JSON.parse(out);
}

function main() {
  const tree = process.argv[2] ?? "";
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  if (!/^[0-9a-f]{40}$/.test(tree) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error("usage: reuse.mjs <40-hex tree> (GITHUB_REPOSITORY=owner/name)");
    process.exit(2);
  }
  try {
    const list = gh(`repos/${repo}/actions/artifacts?name=ci-pass-${tree}&per_page=100`);
    const id = pick(tree, list.artifacts, {
      runOf: (runId) => gh(`repos/${repo}/actions/runs/${runId}`),
      treeOf: (commit) => {
        if (!/^[0-9a-f]{40}$/.test(commit)) return undefined;
        return gh(`repos/${repo}/git/commits/${commit}`).tree?.sha;
      },
      jobsOf: (runId) => gh(`repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`).jobs,
    });
    if (id !== undefined) console.log(String(id));
  } catch (e) {
    console.error(`cannot read the records: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
