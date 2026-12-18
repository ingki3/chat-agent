#!/usr/bin/env node
// CI (#377, principle T4 — the same tree is tested once): which earlier run already passed every test and e2e shard on
// this exact tree? Usage: `node scripts/ci/reuse.mjs <tree>` with GH_TOKEN and GITHUB_REPOSITORY set (`gh api`).
//
// A run that passed every test and e2e shard leaves the record `ci-pass-<tree>` (ci.yml, the `summary` job). A record
// is only a candidate: it is uploaded while its run is still going, so that run may still be cancelled or fail. The
// run itself decides — this workflow, a pull request from this repository (never a fork's), completed and passed.
// Candidates are tried newest first; an expired record (kept 90 days) is no record.
//
// Prints the reusable run's id, or nothing. Exits 2 when the records cannot be read: the caller then runs everything.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const WORKFLOW = ".github/workflows/ci.yml";

/** Whether a workflow run (the REST API's object) may be reused. */
export function reusable(run) {
  return (
    !!run &&
    run.path === WORKFLOW &&
    run.event === "pull_request" &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    typeof run.head_repository?.full_name === "string" &&
    run.head_repository.full_name === run.repository?.full_name
  );
}

/** The newest reusable run among the tree's records: `artifacts` is the API's list, `runOf(id)` fetches a run. */
export function pick(tree, artifacts, runOf) {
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
    if (reusable(run)) return run.id;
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
    const id = pick(tree, list.artifacts, (runId) => gh(`repos/${repo}/actions/runs/${runId}`));
    if (id !== undefined) console.log(String(id));
  } catch (e) {
    console.error(`cannot read the records: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
