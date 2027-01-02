import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { EXTERNAL_KEY_NAMES } from "../../apps/server/src/external-keys.js";

// #377: the CI rules (principles T4–T7, S3, S7) as the workflow and config files must keep them — read as text.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const ci = read(".github/workflows/ci.yml");
const cache = read(".github/workflows/cache.yml");
const setup = read(".github/actions/setup/action.yml");

/** A top-level job's block in ci.yml (from `  <id>:` to the next job). */
function job(id: string, text = ci) {
  const start = text.indexOf(`\n  ${id}:\n`);
  expect(start, `job ${id}`).toBeGreaterThan(0);
  const next = text.slice(start + 1).search(/\n {2}[a-z0-9-]+:\n/);
  return next < 0 ? text.slice(start) : text.slice(start, start + 1 + next);
}

/** How many shards the untagged vitest tests are split into (the `n-of-N` rows). */
const SPLIT = 5;
/** …and the e2e tests of desktop and mobile, without the @slow ones. */
const E2E_SPLIT = 14;
/** Loads only with the real Chrome Headless Shell: the untagged shards leave it out, `tagged` runs it. */
const EXPORT_TEST = "apps/server/test/artifact-export.test.ts";
const UNTAGGED = "!slow && !browser";
const TAGGED = "slow || browser";

/**
 * A row of the vitest shards, whole: `--shard` or the files it takes (or neither), the tag filter, the files it leaves
 * out. Only the form the workflow uses — any other argument, order or key makes the row unknown, and that is a problem.
 */
const VITEST_ROW =
  /^ {10}- id: (\S+)\n {12}args: "(?:--shard=(\d+\/\d+) |((?:\w[\w./-]* )+))?--tags-filter '([^']*)'((?: --exclude \w[\w./-]*)*)"(\n {12}browser: shell)?$/;

/** What is wrong with the vitest shards of a ci.yml — nothing when every test file is run by exactly one shard. */
function vitestShardProblems(text: string): string[] {
  const matrix = /\n {6}matrix:\n {8}include:\n([^]*?)\n {4}steps:\n/.exec(job("test-shard", text))?.[1];
  if (matrix === undefined) return ["no rows found"];
  const problems: string[] = [];
  const rows = matrix
    .split("\n")
    .filter((line) => !/^ *#/.test(line))
    .join("\n")
    .split(/\n(?= {10}- )/)
    .flatMap((row) => {
      const m = VITEST_ROW.exec(row);
      if (!m) {
        problems.push(`unknown form: ${row.trim()}`);
        return [];
      }
      const only = m[3]?.trim().split(" ") ?? [];
      const excluded = m[5]!.split(" --exclude ").slice(1);
      return [{ id: m[1]!, shard: m[2], only, filter: m[4]!, excluded, shell: m[6] !== undefined }];
    });

  const splitIds = Array.from({ length: SPLIT }, (_, k) => `${k + 1}-of-${SPLIT}`);
  const ids = rows.map((r) => r.id).join(" ");
  const expected = [
    ...splitIds,
    "file-tools",
    "markdown",
    "tagged",
    "tagged-markdown",
    "tagged-secrets",
  ].join(" ");
  if (ids !== expected) problems.push(`rows: ${ids}`);

  const isTagged = (id: string) => /^tagged(-|$)/.test(id);
  const own = (tagged: boolean) => rows.filter((r) => isTagged(r.id) === tagged).flatMap((r) => r.only);
  for (const tagged of [false, true])
    for (const file of new Set(own(tagged).filter((f, i, all) => all.indexOf(f) !== i)))
      problems.push(`run twice: ${file}`);

  for (const { id, shard, only, filter, excluded, shell } of rows) {
    for (const file of [...only, ...excluded]) {
      const found = fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile();
      if (!found || !/\.test\.tsx?$/.test(file) || path.posix.normalize(file) !== file)
        problems.push(`${id}: no such test file: ${file}`);
    }
    if (filter !== (isTagged(id) ? TAGGED : UNTAGGED)) problems.push(`${id}: tag filter: ${filter}`);
    if (shell !== (id === "tagged")) problems.push(`${id}: browser shell`);
    // `k-of-N` runs part k of N; no other row is split.
    const part = splitIds.includes(id) ? id.replace("-of-", "/") : undefined;
    if (shard !== part) problems.push(`${id}: shard: ${shard ?? "none"}`);
    // Only the split rows and `tagged` take whatever is left: they leave out exactly the files with a row of their own.
    const takesRest = part !== undefined || id === "tagged";
    if (takesRest !== (only.length === 0)) problems.push(`${id}: files: ${only.join(" ") || "none"}`);
    const leavesOut = !takesRest ? [] : id === "tagged" ? own(true) : [EXPORT_TEST, ...own(false)];
    if (excluded.toSorted().join(" ") !== leavesOut.toSorted().join(" "))
      problems.push(`${id}: leaves out: ${excluded.join(" ") || "none"}`);
  }
  return problems;
}

const PLAIN = "--project=desktop --project=mobile";
const HEAVY = "--project=desktop-heavy --project=mobile-heavy";
/** Every row of the e2e shards: its id and what it runs. */
const E2E_ROWS = [
  ...Array.from({ length: E2E_SPLIT }, (_, k) => [
    `${k + 1}-of-${E2E_SPLIT}`,
    `${PLAIN} --grep-invert '@slow|motion.spec' --shard=${k + 1}/${E2E_SPLIT}`,
  ]),
  ["slow", `${PLAIN} --grep @slow`],
  ["motion", `${PLAIN} --grep-invert @slow --grep motion.spec`],
  ["heavy", `${HEAVY} --grep-invert @big-upload`],
  ["big-upload", `${HEAVY} --grep @big-upload --retries=0`],
  ["meeting-tab", "--project=meeting-tab --project=meeting-system"],
];
/** The e2e rows of a ci.yml that are run (never a comment); one in a form the workflow does not use: its text. */
function e2eRows(text: string) {
  const matrix = /\n {6}matrix:\n {8}include:\n([^]*?)\n {4}steps:\n/.exec(job("e2e-shard", text))?.[1] ?? "";
  return matrix
    .split("\n")
    .filter((line) => !/^ *#/.test(line))
    .join("\n")
    .split(/\n(?= {10}- )/)
    .map((r) => /^ {10}- \{\s+id: "([^"]+)",\s+args: "([^"]*)"[^{}]*\}$/.exec(r)?.slice(1) ?? [r]);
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

  it("C10/T5/T6: the vitest shards run every file once — the split whole, a file with a row of its own left out of the rest", () => {
    expect(vitestShardProblems(ci)).toEqual([]);
    expect(ci.match(/browser: shell/g)).toHaveLength(1);
  });

  const pieces = "apps/server/test/public-links-location-pieces.test.ts";
  const combos = "apps/server/test/public-links-location-combos.test.ts";
  const growth = "apps/server/test/public-links-location-growth.test.ts";
  const fileTools = "apps/server/test/file-tools.test.ts";
  const secrets = "apps/server/test/known-secrets-incremental.test.ts";
  const redact = "packages/shared/test/redact.test.ts";
  /** ci.yml with the args of the row `id` changed; the change must take. */
  const inRow = (id: string, from: string | RegExp, to: string) => (text: string) =>
    text.replace(new RegExp(`(- id: ${id}\\n\\s+args: )([^\\n]*)`), (_, head: string, args: string) => {
      const changed = args.replace(from, to);
      expect(changed, `${id}: ${from}`).not.toBe(args);
      return head + changed;
    });
  it.each<[string, (text: string) => string, string]>([
    // The split (#362 review round 15).
    ["no --shard at all", (t) => t.replace(/--shard=\d\/5 /g, ""), "1-of-5: shard: none"],
    ["one row without --shard", inRow("3-of-5", "--shard=3/5 ", ""), "3-of-5: shard: none"],
    ["a part twice, another never", inRow("2-of-5", "=2/5", "=1/5"), "2-of-5: shard: 1/5"],
    [
      "a part missing",
      (t) => t.replace(/ {10}- id: 4-of-5\n.*\n/, ""),
      "rows: 1-of-5 2-of-5 3-of-5 5-of-5 file-tools markdown tagged tagged-markdown tagged-secrets",
    ],
    ["another denominator in one row", inRow("4-of-5", "=4/5", "=4/6"), "4-of-5: shard: 4/6"],
    ["another denominator in every row", (t) => t.replace(/(--shard=\d)\/5/g, "$1/6"), "1-of-5: shard: 1/6"],
    [
      "ids and parts crossed",
      (t) => inRow("1-of-5", "=1/5", "=2/5")(inRow("2-of-5", "=2/5", "=1/5")(t)),
      "1-of-5: shard: 2/5",
    ],
    ["a row of its own split", inRow("tagged", /^"/, '"--shard=1/2 '), "tagged: shard: 1/2"],
    // The paths, read whole.
    [
      "letters after a file's name",
      inRow("markdown", pieces, `${pieces}x`),
      `markdown: no such test file: ${pieces}x`,
    ],
    [
      "letters after a left-out file's name",
      inRow("2-of-5", pieces, `${pieces}x`),
      `2-of-5: no such test file: ${pieces}x`,
    ],
    [
      "a folder",
      inRow("file-tools", fileTools, "apps/server/test"),
      "file-tools: no such test file: apps/server/test",
    ],
    // A file with a row of its own.
    [
      "not left out of one split row",
      inRow("3-of-5", ` --exclude ${combos}`, ""),
      `3-of-5: leaves out: ${EXPORT_TEST} ${fileTools} ${pieces}`,
    ],
    [
      "not left out of `tagged`",
      inRow("tagged", ` --exclude ${growth}`, ""),
      `tagged: leaves out: apps/server/test/public-links-location.test.ts ${secrets} ${redact}`,
    ],
    [
      "left out of `tagged`, gone from its row",
      inRow("tagged-secrets", `${secrets} `, ""),
      `tagged: leaves out: apps/server/test/public-links-location.test.ts ${growth} ${secrets} ${redact}`,
    ],
    ["in two tagged rows", inRow("tagged-secrets", /^"/, `"${growth} `), `run twice: ${growth}`],
    [
      "gone from its row, still left out of the others",
      inRow("markdown", `${combos} `, ""),
      `1-of-5: leaves out: ${EXPORT_TEST} ${fileTools} ${pieces} ${combos}`,
    ],
    ["a row with no file left", inRow("file-tools", `${fileTools} `, ""), "file-tools: files: none"],
    ["in two rows", inRow("file-tools", /^"/, `"${pieces} `), `run twice: ${pieces}`],
    ["twice in one row", inRow("markdown", /^"/, `"${pieces} `), `run twice: ${pieces}`],
    ["the other tag filter", inRow("markdown", UNTAGGED, TAGGED), `markdown: tag filter: ${TAGGED}`],
  ])("the vitest shards' rule finds: %s", (_, change, problem) => {
    expect(vitestShardProblems(change(ci))).toContain(problem);
  });

  it.each([
    ["an argument it does not know", inRow("markdown", /"$/, ' --bail 1"')],
    ["--shard written another way", inRow("1-of-5", "--shard=1/5", "--shard 1/5")],
    ["--exclude written another way", inRow("1-of-5", "--exclude ", "--exclude=")],
    ["files and --shard in one row", inRow("1-of-5", "--shard=1/5", `--shard=1/5 ${pieces}`)],
    [
      "a key it does not know",
      (t: string) => t.replace("            browser: shell\n", "            shell: 1\n"),
    ],
  ])("the vitest shards' rule refuses a row with %s", (_, change) => {
    expect(vitestShardProblems(change(ci))).toContainEqual(expect.stringMatching(/^unknown form: /));
  });

  it("T6: the e2e shards of desktop and mobile leave the @slow tests out; the slow shards take only those", () => {
    const rows = job("e2e-shard").match(
      /\{\s+id: "[^"]+",\s+args: "--project=desktop --project=mobile [^"]*"/g,
    );
    expect(rows).toHaveLength(E2E_SPLIT + 2);
    for (const row of rows!) {
      if (/id: "slow/.test(row)) expect(row).toContain("--grep @slow");
      else expect(row).toMatch(/--grep-invert '?@slow[ |]/);
    }
    expect(job("e2e-shard")).toContain(
      '{ id: "slow", args: "--project=desktop --project=mobile --grep @slow" }',
    );
  });

  it("C10/T5: the e2e rows are exactly these — the split of desktop and mobile whole, every other row once", () => {
    expect(e2eRows(ci)).toEqual(E2E_ROWS);
  });

  it("C10/T5: what the motion row takes by name, and the others leave out, is one file", () => {
    const files = execFileSync("git", ["ls-files", "e2e"], { cwd: root }).toString().split("\n");
    expect(files.filter((f) => /motion.spec/.test(f))).toEqual(["e2e/motion.spec.ts"]);
  });

  const row = (id: string) => new RegExp(`\\n {10}- \\{\\s+id: "${id}",[^}]*\\}`);
  it.each([
    ["a part left out as a comment", row("3-of-14"), (r: string) => r.replace(/\n {10}/g, "$&# ")],
    ["the slow row left out as a comment", row("slow"), (r: string) => r.replace("- {", "# - {")],
    ["a part gone", row("3-of-14"), () => ""],
    ["a part twice", row("3-of-14"), (r: string) => r.replace("3/14", "4/14")],
    [
      "every test once more under another name",
      row("slow"),
      (r: string) => `${r}\n          - { id: "again", args: "--project=desktop --project=mobile" }`,
    ],
    [
      "a row written another way",
      row("slow"),
      (r: string) => `${r}\n          - id: again\n            args: "--project=desktop"`,
    ],
    [
      "a row that takes another's tests",
      row("meeting-tab"),
      (r: string) => r.replace("meeting-tab ", "desktop "),
    ],
  ])("the e2e rows' rule finds: %s", (_, at, change) => {
    const text = ci.replace(at, change);
    expect(text).not.toBe(ci);
    expect(e2eRows(text)).not.toEqual(E2E_ROWS);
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

  it("#394: the summary reads this attempt's record ({} when it cannot), logs it and hands it to timing.mjs", () => {
    const summary = job("summary");
    expect(summary).toContain(
      `gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/attempts/$RUN_ATTEMPT" --jq '{run_attempt, run_started_at}' > attempt.json || echo '{}' > attempt.json\n`,
    );
    expect(summary).toContain("\n          cat attempt.json\n");
    expect(summary).toContain(
      "\n          node scripts/ci/timing.mjs summary jobs.json results attempt.json\n",
    );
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

  // TypeScript takes `x.d.ts` (`.d.mts`, `.d.cts`) and `x.d.<anything>.ts` for declarations, which `skipLibCheck`
  // leaves unchecked. The same holds for the tests of `scripts` and `e2e`.
  it("#349: no test file of the server, the shared package, scripts or e2e is named like a declaration, which `pnpm typecheck` would pass over", () => {
    const filesIn = (dir: string) =>
      fs
        .readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => path.relative(root, path.join(e.parentPath, e.name)));
    const server = filesIn("apps/server/test");
    const shared = filesIn("packages/shared/test");
    expect(server.length).toBeGreaterThan(100);
    expect(shared.length).toBeGreaterThan(0);
    const scripts = filesIn("scripts/test");
    const e2e = filesIn("e2e");
    expect(scripts.length).toBeGreaterThan(0);
    expect(e2e.length).toBeGreaterThan(0);
    const files = [...server, ...shared, ...scripts, ...e2e];
    const unchecked = files.filter((f) => /\.d\.([cm]?ts|[^/]*\.ts)$/.test(f));
    expect(unchecked, 'rename these files without ".d." — their types are not checked').toEqual([]);
    // Nor is a test left out by name: the server's list of exceptions is gone (#517).
    const config = ts.parseConfigFileTextToJson("tsconfig.test.json", read("apps/server/tsconfig.test.json"));
    expect(config.error).toBeUndefined();
    expect(config.config).toMatchObject({ include: ["test"] });
    expect(config.config).not.toHaveProperty("exclude");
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
      [
        "apps/server/test/public-links-location.test.ts",
        "markdown: links among open brackets and the review's round 10 inputs at 512 KiB within 1,500 ms",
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
    // The reader's growth, one test a kind (#362): Markdown's is the slow one.
    const growth = read("apps/server/test/public-links-location.test.ts");
    expect(growth).toMatch(/^ {4}markdown: \{ tags: \["slow"\], timeout: [\d_]+ \},$/m);
    expect(growth).toContain(
      "it(`${kind}: every family grows in proportion to the size`, growth[kind], () => {",
    );
    // The chart's sentence on its indicators (#402, #407): over 20 s once, when it was one test.
    const told =
      read("apps/server/test/finance-chart-rsi.test.ts").match(/^.*"C10, C15: [^\n]*(?:\n[^\n]*){2}/gm) ?? [];
    expect(told).toHaveLength(2);
    for (const test of told) expect(test).toMatch(/",\s*\{ tags: \["slow"\], timeout: [\d_]+ \}/);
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
    // meeting's live panel; thread-follow's C1, C2a and C3 (and its scrollbar case); optimistic-send's three that once
    // stopped at 30 s (#325: the lost answer, the 409, r11); the map's minute of loading nothing more (#362 C2); the
    // chart's indicator buttons (#402).
    expect(tagged.sort()).toEqual([
      "e2e/finance-chart.spec.ts",
      "e2e/meeting.spec.ts",
      "e2e/optimistic-send.spec.ts",
      "e2e/optimistic-send.spec.ts",
      "e2e/optimistic-send.spec.ts",
      "e2e/places.spec.ts",
      "e2e/thread-follow-scrollbar.spec.ts",
      "e2e/thread-follow.spec.ts",
      "e2e/thread-follow.spec.ts",
      "e2e/thread-follow.spec.ts",
    ]);
    // Over 20 s with its MACD panels, and it loads the one server for seconds (#402 review): in the heavy shard, on a
    // server of its own, with a limit of its own.
    expect(read("e2e/finance-chart.spec.ts")).toMatch(
      /"#402: five symbols over a year, compared, with RSI [^\n]*",\s*\{ tag: "@heavy" \},\s*async [^\n]*\n\s*test\.setTimeout\(/,
    );
  });
});
