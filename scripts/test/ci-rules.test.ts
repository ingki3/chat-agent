import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EXTERNAL_KEY_NAMES } from "../../apps/server/src/external-keys.js";

// #377: the CI rules (principles T4–T7, S3, S7) as the workflow and config files must keep them — read as text.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const ci = read(".github/workflows/ci.yml");
const cache = read(".github/workflows/cache.yml");
const setup = read(".github/actions/setup/action.yml");

/** A top-level job's block in ci.yml (from `  <id>:` to the next job). */
function job(id: string) {
  const start = ci.indexOf(`\n  ${id}:\n`);
  expect(start, `job ${id}`).toBeGreaterThan(0);
  const next = ci.slice(start + 1).search(/\n {2}[a-z0-9-]+:\n/);
  return next < 0 ? ci.slice(start) : ci.slice(start, start + 1 + next);
}

describe("ci.yml (#377)", () => {
  it("T4: runs on pull requests into dev and main only — nothing after a merge into either", () => {
    const on = ci.slice(ci.indexOf("\non:\n"), ci.indexOf("\npermissions:"));
    // Exactly this trigger: a pull request into dev or into main (a release one), no other event or branch.
    expect(on).toBe("\non:\n  pull_request:\n    branches: [dev, main]\n");
    expect(on).not.toMatch(/push|schedule|workflow_dispatch/);
  });

  it("C12: the required checks keep their names — lint, typecheck, test, build, e2e as job ids without a display name", () => {
    for (const id of ["lint", "typecheck", "test", "build", "e2e"])
      expect(job(id)).not.toMatch(/^ {4}name:/m);
  });

  it("C12: the least permissions — contents: read for the workflow; only the summary also reads this run's jobs", () => {
    for (const text of [ci, cache, setup]) expect(text).not.toMatch(/:\s*write\b/);
    expect(ci).toContain("\npermissions:\n  contents: read\n\n");
    expect(cache).toContain("\npermissions:\n  contents: read\n\n");
    // The summary's time table reads this run's jobs (the jobs API); nothing else reads the Actions records.
    expect(ci.match(/actions: read/g)).toHaveLength(1);
    expect(job("summary")).toContain("actions: read");
    expect(ci.match(/^ {4}permissions:/gm)).toHaveLength(1);
    expect(ci).not.toMatch(/pull-requests:|issues:|statuses:|checks:|id-token:/);
  });

  it("S7: every action is local or pinned to a full commit SHA", () => {
    for (const text of [ci, cache, setup])
      for (const [, ref] of text.matchAll(/uses:\s*(\S+)/g))
        expect(ref).toMatch(/^(\.\/\.github\/actions\/[a-z-]+|[\w.-]+\/[\w.-]+@[0-9a-f]{40})$/);
  });

  it("C10: one build per run, in the build job; the e2e shards download it and check its run and commit", () => {
    expect(ci.match(/pnpm build/g)).toHaveLength(1);
    expect(job("build")).toContain("pnpm build");
    expect(job("build")).toMatch(/retention-days: 30/);
    const e2e = job("e2e-shard");
    expect(e2e).toContain("needs: [changes, build]");
    expect(e2e).toContain("name: e2e-build");
    expect(e2e).toContain('grep -qx "run=$GITHUB_RUN_ID" build-info.txt');
    expect(e2e).toContain('grep -qx "sha=$(git rev-parse HEAD)" build-info.txt');
  });

  /** The vitest shards' rows: the files each is given, and the ones it leaves out. */
  const vitestShards = () =>
    [...job("test-shard").matchAll(/- id: (\S+)\n\s+args: "([^"]*)"/g)].map(([, id, args]) => ({
      id: id!,
      args: args!,
      only: args!.match(/(?<!--exclude )(?<=^| )\S+\.test\.ts/g) ?? [],
      excluded: [...args!.matchAll(/--exclude (\S+)/g)].map((m) => m[1]!),
    }));

  it("C10/T6: the untagged vitest shards leave the export tests out by path; only the tagged shard installs the shell", () => {
    const rows = vitestShards();
    expect(rows.map((r) => r.id)).toEqual(
      "1-of-4 2-of-4 3-of-4 4-of-4 file-tools markdown tagged tagged-markdown".split(" "),
    );
    expect(rows.length).toBe(job("test-shard").match(/\bargs: /g)!.length);
    for (const { id, args } of rows)
      expect(args, id).toContain(
        /^tagged/.test(id) ? "--tags-filter 'slow || browser'" : "--tags-filter '!slow && !browser'",
      );
    const parts = rows.filter((r) => r.args.includes("--shard="));
    expect(parts.map((r) => r.args.split(" ")[0])).toEqual(
      parts.map((_, k) => `--shard=${k + 1}/${parts.length}`),
    );
    for (const row of parts) expect(row.excluded).toContain("apps/server/test/artifact-export.test.ts");
    expect(ci.match(/browser: shell/g)).toHaveLength(1);
    expect(job("test-shard")).toMatch(/- id: tagged\n\s+args: [^\n]*\n\s+browser: shell/);
  });

  it("T5: a file with a vitest shard of its own is left out of the shards that would take it — never in two, never in none", () => {
    const rows = vitestShards();
    const own = (tagged: boolean) =>
      rows.filter((r) => r.only.length && r.id.startsWith("tagged") === tagged).flatMap((r) => r.only);
    expect(new Set(own(false)).size).toBe(own(false).length);
    expect(new Set(own(true)).size).toBe(own(true).length);
    for (const file of [...own(false), ...own(true)])
      expect(fs.existsSync(path.join(root, file)), file).toBe(true);
    for (const row of rows.filter((r) => !r.only.length))
      expect(row.excluded.toSorted(), row.id).toEqual(
        (row.id === "tagged"
          ? own(true)
          : ["apps/server/test/artifact-export.test.ts", ...own(false)]
        ).toSorted(),
      );
    for (const row of rows.filter((r) => r.only.length)) expect(row.excluded, row.id).toEqual([]);
  });

  it("T6: the e2e shards of desktop and mobile leave the @slow tests out; the slow shards take only those", () => {
    for (const row of job("e2e-shard").match(
      /\{ id: "[^"]+", args: "--project=desktop --project=mobile[^"]*"/g,
    ) ?? []) {
      if (/id: "slow/.test(row)) expect(row).toContain("--grep @slow");
      else expect(row).toContain("--grep-invert @slow");
    }
    expect(job("e2e-shard")).toContain(
      '{ id: "slow", args: "--project=desktop --project=mobile --grep @slow" }',
    );
  });

  it("T4 (#390): no same-tree reuse yet — no record left or looked up, no reuse branch, no history fetched", () => {
    for (const text of [
      ci,
      read("scripts/ci/aggregate.sh"),
      read("scripts/ci/changes.sh"),
      read("scripts/ci/timing.mjs"),
    ])
      expect(text).not.toMatch(/ci-pass|reuse|REUSE|merge-tree|unshallow|fetch-depth: 0/);
    expect(fs.existsSync(path.join(root, "scripts/ci/reuse.mjs"))).toBe(false);
    // Only a documentation-only pull request into dev skips the shards: a release one (into main) runs them all.
    for (const id of ["test-shard", "e2e-shard"])
      expect(job(id)).toContain("    if: needs.changes.outputs.docs_only != 'true'\n");
    expect(job("changes")).toContain("with: { fetch-depth: 2 }");
    expect(job("summary")).toContain("if: ${{ !cancelled() }}");
  });

  it("S3: the synthetic keys come from EXTERNAL_KEY_NAMES, not a copy of them", () => {
    for (const name of EXTERNAL_KEY_NAMES) expect(ci).not.toContain(`${name}:`);
    expect(ci.match(/pnpm exec tsx scripts\/ci\/synthetic-keys\.ts >> "\$GITHUB_ENV"/g)).toHaveLength(2);
    const tsx = path.join(root, "node_modules", ".bin", "tsx");
    const out = execFileSync(tsx, [path.join(root, "scripts/ci/synthetic-keys.ts")], {
      cwd: root,
    }).toString();
    expect(out.trim().split("\n")).toEqual(EXTERNAL_KEY_NAMES.map((n) => `${n}=synthetic-ci-not-a-key`));
  });
});

describe("the changes job (#377)", () => {
  it("tells the documentation-only script the base branch: a release pull request (into main) is never skipped as docs", () => {
    const changes = job("changes");
    expect(changes).toContain("BASE_REF: ${{ github.base_ref }}");
    expect(changes).toContain('docs_only=$(bash scripts/ci/changes.sh "$BASE_REF")');
  });
});

describe("aggregate.sh — the required checks `test` and `e2e` (#219, #377)", () => {
  const aggregate = (...args: string[]) =>
    spawnSync("bash", [path.join(root, "scripts/ci/aggregate.sh"), ...args]).status;
  it.each([
    [["success", "false", "success"], 0], // every shard passed
    [["success", "true", "skipped"], 0], // documentation only into dev (#219)
    [["success", "false", "failure"], 1],
    [["success", "false", "cancelled"], 1],
    [["success", "false", "skipped"], 1], // skipped for no stated reason (e.g. the build failed)
    [["success", "true", "failure"], 1],
    [["failure", "true", "skipped"], 1], // the changes job failed: nothing says the shards may be skipped
    [["skipped", "true", "skipped"], 1],
    [["success", "", "skipped"], 1],
  ])("%j → exit %i", (args, status) => {
    expect(aggregate(...args)).toBe(status);
  });
});

describe("cache.yml (#377, guarantee ⑥)", () => {
  /** The `run: |` script of the first step of cache.yml's job — the lines under it. */
  function firstStep() {
    const lines = cache.split("\n");
    let i = lines.findIndex((l) => l === "    steps:") + 1;
    while (lines[i]?.trim().startsWith("#")) i++;
    const step: string[] = [];
    for (; i < lines.length && (step.length === 0 || !/^ {6}- /.test(lines[i] ?? "")); i++)
      step.push(lines[i] ?? "");
    const run = step.findIndex((l) => l === "        run: |");
    expect(run, "the first step runs a script").toBeGreaterThan(0);
    return {
      step: step.join("\n"),
      script: step
        .slice(run + 1)
        .map((l) => l.slice(10))
        .join("\n"),
    };
  }

  it("by hand only from main — a cache is saved for the run's own ref, and every pull request reads main's", () => {
    const { step } = firstStep();
    expect(step).toContain("- name: By hand, main only");
    expect(step).toContain("shell: bash");
    // An expression's comparison ignores letter case (`refs/heads/Main` would pass): none compares the ref.
    expect(cache).not.toMatch(/github\.ref\s*[!=]=/);
  });

  it.each([
    ["workflow_dispatch", "refs/heads/main", 0],
    ["workflow_dispatch", "refs/heads/Main", 1],
    ["workflow_dispatch", "refs/heads/MAIN", 1],
    ["workflow_dispatch", "refs/heads/dev", 1],
    ["workflow_dispatch", "refs/heads/main-old", 1],
    ["workflow_dispatch", "refs/tags/main", 1],
    ["workflow_dispatch", "refs/tags/v1.0.0", 1],
    ["push", "refs/heads/dev", 0],
    ["schedule", "refs/heads/main", 0],
  ])("its first step, %s on %s → exit %i (compared in Bash, case and all)", (event, ref, status) => {
    const r = spawnSync("bash", ["-c", firstStep().script], {
      env: { PATH: process.env.PATH ?? "", GITHUB_EVENT_NAME: event, GITHUB_REF: ref },
    });
    expect(r.status).toBe(status);
    if (status) expect(r.stdout.toString()).toContain(`::error::손으로 돌릴 때는 main을 고르세요`);
  });

  it("warms the shared caches with the same setup as ci.yml and tests nothing", () => {
    expect(cache).toContain("uses: ./.github/actions/setup");
    expect(cache).not.toMatch(/pnpm (test|e2e|build)|vitest|playwright test/);
    expect(cache).toMatch(/schedule:/);
    expect(ci.match(/uses: \.\/\.github\/actions\/setup/g)?.length).toBeGreaterThan(0);
  });
});

describe("the test configs (#377)", () => {
  it("T7: no automatic retries — Playwright and Vitest, and no test file turns them on", () => {
    expect(read("playwright.config.ts")).toMatch(/\n {2}retries: 0,\n/);
    expect(read("vitest.config.ts")).toMatch(/\n {4}retry: 0,\n/);
    // Nor a shard's command line (`--retries=0` may stay — e.g. a new row, docs/ops.md §57.2).
    expect(ci).not.toMatch(/--retr(?:y|ies)[= ]*[1-9]/);
    const files = execFileSync(
      "git",
      ["ls-files", "e2e", ":(glob)apps/*/test/**", ":(glob)packages/*/test/**", "scripts/test"],
      { cwd: root },
    )
      .toString()
      .split("\n")
      .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f));
    expect(files.length).toBeGreaterThan(100);
    // The runners' own switches: Playwright's `describe.configure({ retries })` and a Vitest test's or suite's options
    // `{ retry }` — not an app's own retries under test (a query client's `retry`, an SSE body's "retry: 100").
    const playwright = /configure\(\s*\{[^}]*\bretries\s*:\s*[1-9]/;
    const vitest =
      /\b(?:it|test|describe)(?:\.\w+)*\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)\s*,\s*\{[^}]*\bretry\s*:\s*[1-9]/;
    const turnsOn = files.filter((f) => playwright.test(read(f)) || vitest.test(read(f)));
    expect(turnsOn).toEqual([]);
  });

  it("T6: the tests over 20 s carry the tag `slow` with a time limit of their own; the export tests `browser`", () => {
    const slow: [string, string][] = [
      [
        "packages/shared/test/redact.test.ts",
        "runs in linear time: 1 MB of adversarial input per pattern stays fast",
      ],
      [
        "packages/shared/test/redact.test.ts",
        "runs in linear time on quoted JSON-looking strings nested 0–4 levels deep (review #78)",
      ],
      [
        "apps/server/test/known-secrets-incremental.test.ts",
        "boundary fuzz: transform-sensitive characters at the end of a text and at the start of what follows",
      ],
      [
        "apps/server/test/known-secrets-incremental.test.ts",
        "text between every tool call: still about 4× for 4× the calls (the joined text is scanned where it grew)",
      ],
      [
        "apps/server/test/known-secrets-incremental.test.ts",
        "200 tool calls scan about 4× what 50 do (it was about 16×: every save rescanned every part)",
      ],
      [
        "scripts/test/release.test.ts",
        "switches back to the previous release when the new one fails health or serves stale assets",
      ],
      [
        "apps/server/test/citation-runs.test.ts",
        "Claude Code and Codex: real cite calls through our MCP server, the same note for each scenario",
      ],
      [
        "apps/server/test/public-links-location.test.ts",
        "markdown: every generated family (block and inline marks, repeated, nested, spaced, broken) grows in proportion to the size — first half",
      ],
      [
        "apps/server/test/public-links-location-growth.test.ts",
        "markdown: every generated family (block and inline marks, repeated, nested, spaced, broken) grows in proportion to the size — second half",
      ],
    ];
    for (const [file, title] of slow)
      expect(read(file)).toMatch(
        new RegExp(
          `it\\(\\s*${JSON.stringify(title).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")},\\s*\\{ tags: \\["slow"\\], timeout: [\\d_]+ \\}`,
        ),
      );
    // C15's two encodings (#362) share one test's text: each its own options.
    const c15 = read("apps/server/test/places-c15.test.ts").match(/^ +options: .*$/gm) ?? [];
    expect(c15).toHaveLength(2);
    for (const line of c15) expect(line).toMatch(/options: \{ tags: \["slow"\], timeout: [\d_]+ \},$/);
    // Spelled out in pieces: Vitest reads that pragma anywhere in a test file, so the whole of it here would tag this
    // file `browser` too.
    expect(read("apps/server/test/artifact-export.test.ts").split("\n")[0]).toBe(
      ["//", "@module-tag", "browser"].join(" "),
    );
    const config = read("vitest.config.ts");
    expect(config).toContain('name: "slow"');
    expect(config).toContain('name: "browser"');
  });

  it("T6: every e2e test tagged @slow sets a time limit of its own first", () => {
    const files = execFileSync("git", ["ls-files", "e2e"], { cwd: root })
      .toString()
      .split("\n")
      .filter((f) => f.endsWith(".ts"));
    const tagged: string[] = [];
    for (const f of files) {
      const text = read(f);
      const all = text.match(/\{ tag: "@slow" \}/g)?.length ?? 0;
      const limited =
        text.match(
          /\{ tag: "@slow" \},\s*async \([^)]*\)\s*=>\s*\{(?:\s*(?:\/\/[^\n]*|test\.skip\([^\n]*\);))*\s*test\.setTimeout\([\d_]+\);/g,
        )?.length ?? 0;
      expect(limited, f).toBe(all);
      for (let n = 0; n < all; n++) tagged.push(f);
    }
    // meeting's live panel; thread-follow's C1, C2a and C3 (and its scrollbar case); optimistic-send's r11 that once
    // stopped at 30 s (#325); the map's minute of loading nothing more (#362 C2).
    expect(tagged.sort()).toEqual([
      "e2e/meeting.spec.ts",
      "e2e/optimistic-send.spec.ts",
      "e2e/places.spec.ts",
      "e2e/thread-follow-scrollbar.spec.ts",
      "e2e/thread-follow.spec.ts",
      "e2e/thread-follow.spec.ts",
      "e2e/thread-follow.spec.ts",
    ]);
  });
});
