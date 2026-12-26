import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// #401 C9: the CI check that keeps identifying shapes out of the lines a pull request adds. The script itself, run in
// throwaway repositories. Every value is made up and put together from pieces, so this file passes the check too.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(root, "scripts/ci/identity-shapes.mjs");
const OK = "identity-shapes: 걸린 줄 없음\n";
const UNREAD = "identity-shapes: 바뀐 내용을 읽지 못해 실패로 끝냅니다 (docs/ops.md §57.11)\n";

const at = "@";
const HOST = ["chat", "maple-house", "kr"].join(".");
const MAIL = `kim${at}maple-house.kr`;
const USERS = "/Us" + "ers";
const HOME = "/ho" + "me";
const FOLDER = `${USERS}/kim/notes`;

/** File contents by path; null deletes the file. */
type Files = Record<string, string | Buffer | null>;
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function folder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "identity-shapes-"));
  made.push(dir);
  return dir;
}

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull };
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env: ENV,
    stdio: ["ignore", "pipe", "ignore"],
  }).toString();

function write(repo: string, files: Files) {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(repo, file);
    if (text === null) fs.rmSync(full);
    else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
  }
}

/** A repository whose HEAD is a pull request's merge commit, as actions/checkout leaves it: `base`, then `change`. */
function pullRequest(base: Files, change: Files) {
  const repo = folder();
  gitIn(repo, "init", "-q", "-b", "base");
  write(repo, { "keep.txt": "keep\n", ...base });
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-qm", "base");
  gitIn(repo, "checkout", "-qb", "work");
  write(repo, change);
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-qm", "work", "--allow-empty");
  gitIn(repo, "checkout", "-q", "base");
  gitIn(repo, "merge", "-q", "--no-ff", "-m", "merge", "work");
  return repo;
}

/** The whole of what the script prints, and its exit status. */
function run(repo: string, args: string[] = [], env: NodeJS.ProcessEnv = ENV) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, env });
  return { status: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}
const check = (base: Files, change: Files) => run(pullRequest(base, change));
const passed = { status: 0, stdout: OK, stderr: "" };
const unread = { status: 2, stdout: "", stderr: UNREAD };
const caught = (...lines: string[]) => ({ status: 1, stdout: lines.join("\n") + "\n", stderr: "" });

/** The rules each line breaks, all lines in one file of one pull request: [line, "rule rule"] in, the same out. */
function judged(rows: readonly (readonly [string, string])[], file = "notes.txt", end = "\n") {
  const { stdout } = check({}, { [file]: rows.map(([line]) => line + end).join("") });
  const rules = rows.map(() => [] as string[]);
  for (const line of stdout.split("\n")) {
    const hit = /^(.+):(\d+) (\S+)$/.exec(line);
    if (hit) rules[Number(hit[2]) - 1]!.push(hit[3]!);
  }
  return rows.map(([line], i) => [line, rules[i]!.join(" ")]);
}

describe("the three rules (C9 ①)", () => {
  it("one of each, added to a file: the job fails and shows file, line and rule only (C9 ②)", () => {
    const result = check(
      { "docs/a.md": "one\ntwo\n" },
      {
        "docs/a.md": `one\n연락처 ${MAIL}\ntwo\n`,
        "docs/b.md": `x\n\n${FOLDER}\n`,
        "src/c.ts": `z.string().default("${HOST}")`,
      },
    );
    expect(result).toEqual(
      caught("docs/a.md:2 email", "docs/b.md:3 home-path", "src/c.ts:1 setting-default"),
    );
  });

  it("email: every domain that is not reserved, a one-letter address and an international domain too", () => {
    const rows = [
      [MAIL, "email"],
      [`a${at}b.co`, "email"],
      [`연락처는 "Kim.Lee+x${at}Mail.Maple-House.KR"입니다`, "email"],
      [`${MAIL}에 보냄`, "email"],
      [`${MAIL}.`, "email"],
      [`${MAIL}-2024`, "email"],
      [`김${at}maple-house.kr`, "email"],
      [`kim${at}xn--9t4b11yi5a.xn--3e0b707e`, "email"],
      [`mailto:${MAIL}`, "email"],
      [`kim${at}example.com.kr`, "email"], // not under example.com
      [`kim${at}notexample.com`, "email"],
      [`t${at}example.com ${MAIL}`, "email"], // the second one on the line
      [`https://x.example/?to=${MAIL}`, "email"], // in a URL, not its user part
      [`https://x.example,${MAIL}`, "email"],
      ...["!", "'", "=", "}", "/", "|", "?#"].map(
        (end) => [`kim${end}${at}maple-house.kr`, "email"] as const,
      ),
      [`"kim lee"${at}maple-house.kr {\\"to\\": \\"\\"kim\\"${at}maple-house.kr\\"}`, "email"], // a quoted local part
      ...[".mp3", ".2024", ".k", "."].map((end) => [`${MAIL}${end}`, "email"] as const), // a file's name
      [`["https://x.example","${MAIL}"]`, "email"],
      // Reserved domains.
      ...["example.com", "example.net", "example.org", "mail.example.com", "EXAMPLE.com"].map(
        (domain) => [`kim${at}${domain}`, ""] as const,
      ),
      ...["maple.example", "maple.test", "maple.invalid", "maple.localhost"].map(
        (domain) => [`kim${at}${domain}`, ""] as const,
      ),
      // Not an email.
      [`https://kim${at}maple-house.kr/x`, ""],
      [`postgres://kim:pw${at}maple-house.kr/x`, ""],
      [`logo${at}2x.png logo${at}1.5x.webp`, ""],
      [`vite${at}5.4.1 x${at}1.0.0-beta.4 x${at}maple.k`, ""],
      [`"${at}scope/name" ${at}media`, ""],
      [
        `from "${at}maple.js-x/y"; f('${at}maple.js-x/y', x === "a" && y === "${at}maple.js") \`${at}maple.route\``,
        "",
      ], // nothing before the @
    ] as const;
    expect(judged(rows)).toEqual(rows);
  });

  it("home-path: the name right under a home folder, whoever's it is", () => {
    const rows = [
      [FOLDER, "home-path"],
      [`cd ${USERS}/kim`, "home-path"],
      [`file://${USERS}/kim/x`, "home-path"],
      [`${HOME}/kim/x`, "home-path"],
      [`HOME=${HOME}/kim`, "home-path"],
      [`/var${HOME}/kim`, "home-path"],
      // Right after an option of a command.
      ...["-I", "-L", "-isystem", "-Wl,-rpath,", "--prefix=", "cc -I"].map(
        (option) => [`${option}${HOME}/kim/include`, "home-path"] as const,
      ),
      [`-I${USERS}/kim/include`, "home-path"],
      // Windows without a drive; `/` escaped.
      ...["", "%SystemDrive%", "\\\\server", "-I"].map(
        (before) => [`${before}\\Us` + "ers\\kim\\x", "home-path"] as const,
      ),
      ["\\us" + "ers\\kim", "home-path"],
      ["\\/Us" + "ers\\/kim \\/", "home-path"],
      ["C:\\Us" + "ers\\kim\\x", "home-path"],
      ["c:\\\\us" + "ers\\\\홍길동\\\\x", "home-path"], // escaped, any case
      ["D:/Us" + "ers/kim", "home-path"],
      ["~/.x/projects/-Us" + "ers-kim-Dev-app", "home-path"],
      ["C--Us" + "ers-kim-Dev", "home-path"],
      ["/tmp/-ho" + "me-kim-app", "home-path"],
      [`${USERS}/admin/x`, "home-path"],
      [`${USERS}/user/x`, "home-path"],
      [`${USERS}/_agentleewk/x`, "home-path"], // the app's service account
      [`${USERS}/agentlee2/x`, "home-path"],
      [`${USERS}/<you>/x ${USERS}/kim/x`, "home-path"], // the second one on the line
      // The app's own name, exactly, and what is plainly a placeholder.
      [`${USERS}/agentlee/x ${HOME}/agentlee`, ""],
      ["-Us" + "ers-agentlee-app", ""],
      [`${USERS}/<you>/x ${USERS}/<계정>/x ${USERS}/$NAME/x ${HOME}/\${NAME}/x`, ""],
      [`${USERS}/…/x ${USERS}/.../x ${USERS}/*/x ${USERS}/`, ""],
      // A folder of a project, an address.
      [`src${HOME}/Page.tsx https://x.example${HOME}/page nav-ho` + "me-button", ""],
      [`my-app${HOME}/Page.tsx \${ROOT}${HOME}/page ~${HOME}/page ..${HOME}/page`, ""],
    ] as const;
    expect(judged(rows)).toEqual(rows);
  });

  it("setting-default: the five forms a default is written in", () => {
    const rows = [
      [`HOST: z.string().default("${HOST}"),`, "setting-default"],
      [`x.default( '${HOST}' )`, "setting-default"],
      [`x.default(\`${HOST}\`)`, "setting-default"],
      [`const h = process.env.PUBLIC_HOST ?? "${HOST}";`, "setting-default"],
      [`const h = process.env["PUBLIC_HOST"] || '${HOST}';`, "setting-default"],
      [`const h = env.A?.trim() ?? env.B ?? "${HOST}";`, "setting-default"],
      ...["env?.A", 'env?.["A"]', "env!.A", 'env.get("A")', "(env.A as string)", 'env.A ?? ""'].map(
        (read) => [`const h = ${read} ?? "${HOST}";`, "setting-default"] as const,
      ),
      [`HOST="\${PUBLIC_HOST:-${HOST}}"`, "setting-default"],
      ...["${B}", "${B:-x}", "${B:-${C:-x}}", "$(f ${B}).${C}"].map(
        (inner) => [`A="\${A:-${inner}.${HOST}}"`, "setting-default"] as const,
      ),
      [`export const EXAMPLE_HOST = "${HOST}";`, "setting-default"],
      [`const DEFAULT_HOSTS: string[] = ["x.example", "${HOST}"];`, "setting-default"],
      [`DEFAULT_HOST=${HOST}`, "setting-default"],
      // Not a default, or none of the five forms: the address of a service in a text (docs/ops.md §57.11).
      [`우리 주소는 ${HOST} 입니다`, ""],
      [`if (DEFAULT_HOST === "${HOST}") return;`, ""],
      [`PUBLIC_HOST=${HOST}`, ""], // only in a settings sample (below)
      [`const DEFAULT_LIMIT = config.limits.daily;`, ""],
      [`f(env.A, b); g(c ?? "${HOST}")`, ""],
      [`curl "\${A:-\${B:-x}}" https://${HOST}/\${C}`, ""],
      // After the default: another statement, a comment.
      [`const DEFAULT_LIMIT = 3; open("${HOST}");`, ""],
      [`const DEFAULT_LIMIT = 3 // "${HOST}"`, ""],
      [`DEFAULT_LIMIT = "a" # '${HOST}'`, ""],
      [`const DEFAULT_LIMIT = 3; const DEFAULT_HOST = "${HOST}";`, "setting-default"],
      [`const DEFAULT_TEXT = "a; b // c # ${HOST}";`, "setting-default"],
    ] as const;
    expect(judged(rows)).toEqual(rows);

    const sample = [
      [`PUBLIC_HOST=${HOST}`, "setting-default"],
      [`# PUBLIC_HOST=${HOST}`, "setting-default"],
      [`export PUBLIC_HOST="${HOST}"`, "setting-default"],
      ["# PUBLIC_HOST=chat.example.com", ""],
      ["DATA_DIR=./data", ""],
      [`# 주소는 ${HOST}`, ""],
      [`LIMIT=3 # ${HOST}`, ""],
      [`# NAME="a # b" # ${HOST}`, ""],
      [`NAME="a # ${HOST}"`, "setting-default"],
      [`NAME="chat".${HOST}`, "setting-default"],
    ] as const;
    expect(judged(sample, ".env.example")).toEqual(sample);
    expect(judged(sample, "ops/server.env")).toEqual(sample);
    // Lines that end as Windows ends them.
    expect(judged(rows, "notes.txt", "\r\n")).toEqual(rows);
    expect(judged(sample, ".env.example", "\r\n")).toEqual(sample);
    expect(judged([sample[0]], "src/env.ts")).toEqual([[sample[0][0], ""]]);
  });

  it("setting-default: an address anywhere in the value, but not this computer, an example or a file", () => {
    const value = (text: string) => `x.default("${text}")`;
    const rows = [
      [value(`https://${HOST}/a`), "setting-default"],
      [value(`a, b=${HOST}; c`), "setting-default"],
      [value(`*.${HOST}`), "setting-default"],
      [value("mac-mini.local"), "setting-default"],
      [value("http://mac-mini:3000"), "setting-default"],
      [value("ws://u:p" + at + "mac-mini/x"), "setting-default"],
      [value("192.168.0.7"), "setting-default"],
      [value("http://10.0.0.7:3000"), "setting-default"],
      [value("0.0.0.0"), "setting-default"],
      ...[
        "http://[fe80::1]:3000",
        "http://[fe80::]:3000",
        "fe80::",
        "2a00:1:2:3::",
        "x:fe80::1",
        "fe80::1.",
      ].map((text) => [value(text), "setting-default"] as const),
      [value(MAIL), "email setting-default"],
      [value(FOLDER), "home-path setting-default"],
      // `.test` and `.invalid` are reserved for an email, but no example for a setting (as the server sees it).
      [value(`kim${at}maple.test`), "setting-default"],
      [value("maple.test"), "setting-default"],
      [value("maple.invalid"), "setting-default"],
      [value("run.sh"), "setting-default"], // `.sh` is a top-level domain: `./run.sh` says it is a file
      ...["chat.example.com", "https://maple.example/x", `admin${at}example.org`].map(
        (text) => [value(text), ""] as const,
      ),
      ...[
        "localhost",
        "http://localhost:3000",
        "127.0.0.1",
        "http://127.0.0.1:3000",
        "::1",
        "[::1]:3000",
      ].map((text) => [value(text), ""] as const),
      ...["192.0.2.1", "198.51.100.7", "203.0.113.9", "2001:db8::1", "2001:db8::"].map(
        (text) => [value(text), ""] as const,
      ),
      ...["./data/a.b/run.sh", "/opt/maple.app/x", "C:\\\\x\\\\maple.app", "server.log", "master.key"].map(
        (text) => [value(text), ""] as const,
      ),
      ...[
        "app.db",
        "index.js",
        "a.b.json",
        "3000",
        "off",
        "12:30",
        "1.2.3",
        "::",
        "[::]:3000",
        "std::fe",
        "a::before",
        "",
      ].map((text) => [value(text), ""] as const),
    ] as const;
    expect(judged(rows)).toEqual(rows);
  });

  it("a long line takes no longer than its length: 200,000 letters in a default", () => {
    expect(check({}, { "a.ts": `x.default("${"maple".repeat(40_000)}")\n` })).toEqual(passed);
  });
});

describe("every added line, and only those", () => {
  const BINARY = Buffer.from(`\0\x01\n${MAIL}\n`);
  const list = "a\nb\nc\nd\ne\nf\n";
  it.each<[string, Files, Files, string[]]>([
    [
      "a value put in the place of another",
      { "a.md": `x\n${MAIL}\n` },
      { "a.md": `x\nlee${at}maple-house.kr\n` },
      ["a.md:2 email"],
    ],
    [
      "one more on a line that had one",
      { "a.md": `${MAIL}\n` },
      { "a.md": `${MAIL}, lee${at}maple-house.kr\n` },
      ["a.md:1 email"],
    ],
    [
      "one deleted, the same value added in two places",
      { "a.md": `${MAIL}\n${list}` },
      { "a.md": `${list}${MAIL}\n`, "b.md": `\n${MAIL}` },
      ["a.md:7 email", "b.md:2 email"],
    ],
    [
      "a text deleted from a document, now a setting's default",
      { "a.md": `x\n${HOST}\n` },
      { "a.md": "x\n", "b.ts": `x.default("${HOST}")\n` },
      ["b.ts:1 setting-default"],
    ],
    [
      "a line moved within its file",
      { "a.md": `${FOLDER}\n${list}` },
      { "a.md": `${list}${FOLDER}\n` },
      ["a.md:7 home-path"],
    ],
    [
      "a file renamed, its text the same",
      { "a.md": `${list}${MAIL}\n${list}` },
      { "a.md": null, "b.md": `${list}${MAIL}\n${list}` },
      ["b.md:7 email"],
    ],
    [
      "a lock file",
      { "pnpm-lock.yaml": list },
      { "pnpm-lock.yaml": `${list}deprecated: ask ${MAIL}\n` },
      ["pnpm-lock.yaml:7 email"],
    ],
    [
      "a file Git is told not to compare",
      {},
      { ".gitattributes": "*.md -diff\n*.txt binary\n", "a.md": `${MAIL}\n`, "a.txt": `${MAIL}\n` },
      ["a.md:1 email", "a.txt:1 email"],
    ],
    [
      "a file that was not text and now is",
      { "a.dat": Buffer.from("x\0\ny\n") },
      { "a.dat": `x\n${MAIL}\n` },
      ["a.dat:2 email"],
    ],
    [
      "lines that look like a diff's own",
      { "a.md": "-- x\n" },
      { "a.md": `@@ -1 +1 @@\n++ b/x\ndiff --git a b\n${MAIL}` },
      ["a.md:4 email"],
    ],
    [
      "several places in one file, two rules on a line",
      { "a.md": list },
      { "a.md": `a\n${MAIL}\nb\nc\nd\n${MAIL} ${FOLDER}\ne\nf\n` },
      ["a.md:2 email", "a.md:6 email", "a.md:6 home-path"],
    ],
  ])("fails: %s", (_name, base, change, lines) => {
    expect(check(base, change)).toEqual(caught(...lines));
  });

  it.each<[string, Files, Files]>([
    ["the line deleted", { "a.md": `x\n${MAIL}\n` }, { "a.md": "x\n" }],
    ["the file deleted", { "a.md": `${MAIL}\n` }, { "a.md": null }],
    ["another line of the file changed", { "a.md": `${MAIL}\nx\ny` }, { "a.md": `${MAIL}\nx\nz` }],
    ["no file changed", { "a.md": `${MAIL}\n` }, {}],
    [
      "empty files, and files that are not text: new, changed, deleted, once a text",
      { "b.md": "x\n", "b.bin": BINARY, "c.bin": BINARY, "d.bin": "x\n" },
      {
        "a.md": "",
        "b.md": "",
        "a.bin": BINARY,
        "b.bin": Buffer.concat([BINARY, BINARY]),
        "c.bin": null,
        "d.bin": BINARY,
      },
    ],
  ])("passes: %s", (_name, base, change) => {
    expect(check(base, change)).toEqual(passed);
  });

  it("passes: only a file's permissions changed", () => {
    const repo = pullRequest({ "a.sh": `${MAIL}\n` }, {});
    fs.chmodSync(path.join(repo, "a.sh"), 0o755);
    gitIn(repo, "commit", "-qam", "mode");
    expect(run(repo, ["HEAD^"])).toEqual(passed);
  });

  it("the check and this test are checked like any other file (C9 ④)", () => {
    const own = ["scripts/ci/identity-shapes.mjs", "scripts/test/identity-shapes.test.ts"];
    const text = own.map((file) => fs.readFileSync(path.join(root, file), "utf8"));
    expect(check({}, { [own[0]!]: text[0]!, [own[1]!]: text[1]! })).toEqual(passed);
    expect(check({}, { [own[0]!]: `// ${MAIL}\n${text[0]}`, [own[1]!]: `// ${FOLDER}\n${text[1]}` })).toEqual(
      caught(`${own[0]}:1 email`, `${own[1]}:1 home-path`),
    );
  });
});

describe("what the log shows (C9 ②): the whole output", () => {
  it("a path that holds a value, a line break, `::` or any other sign is a number — its place in the list", () => {
    const text = `${MAIL}\n`;
    const result = check(
      {},
      {
        "::error::x.md": text,
        "a b_c-d.md": text,
        "a\nb.md": text,
        [`b/${MAIL}.mp3`]: "x\n",
        [`c${USERS}/kim/x.md`]: text,
        "d/안내.md": text,
        "e.md": "x\n",
      },
    );
    expect(result).toEqual(
      caught(
        "(가린 경로 1):1 email",
        "(가린 경로 2):1 email",
        "a b_c-d.md:1 email",
        "(가린 경로 4) email",
        "(가린 경로 5) home-path",
        "(가린 경로 5):1 email",
        "(가린 경로 6):1 email",
      ),
    );
  });

  it("the old path of a deleted or renamed file counts too: changes.sh would print it", () => {
    const old = `b/${MAIL}.md`;
    expect(check({ [old]: "x\n" }, { [old]: null })).toEqual(caught("(가린 경로 1) email"));
    expect(check({ [old]: "x\n" }, { [old]: null, "a.md": "x\n" })).toEqual(caught("(가린 경로 2) email"));
  });

  it("no merge commit, no such branch, no repository: one fixed line, a failure", () => {
    const repo = pullRequest({}, { "a.md": "x\n" });
    expect(run(repo, ["no-such-branch"])).toEqual(unread);
    expect(run(repo, ["--all"])).toEqual(unread);
    gitIn(repo, "checkout", "-q", "work");
    expect(run(repo)).toEqual(unread);
    expect(run(folder())).toEqual(unread);
  });

  /** A `git` in front of the real one: `script` runs first, with the real one's path in $REAL. */
  function withGit(script: string) {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "git"), `#!/usr/bin/env bash\n${script}\nexec "$REAL" "$@"\n`, {
      mode: 0o755,
    });
    const REAL = execFileSync("bash", ["-c", "command -v git"]).toString().trim();
    return { ...ENV, REAL, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}` };
  }

  it.each([
    [
      "the list of files",
      `[[ "$*" == *--numstat* ]] && { echo "$SAID" >&2; printf '1\\t0\\ta.md\\0'; exit 128; }`,
    ],
    ["the list, cut short", `[[ "$*" == *--numstat* ]] && { printf '1\\t0\\ta.md'; exit 0; }`],
    ["the lines of one file", `[[ "$*" == *--patch*b.md ]] && { echo "$SAID" | tee /dev/stderr; exit 128; }`],
    ["the lines, with nothing said", `[[ "$*" == *--patch*b.md ]] && exit 0`],
    // Of 11 lines: a head (4), a hunk (3), another (4).
    ...[10, 7, 4, 2].map((lines) => [
      `the lines, only ${lines} of them`,
      `[[ "$*" == *--patch*b.md ]] && { "$REAL" "$@" | head -n ${lines}; exit 0; }`,
    ]),
  ])(
    "Git cannot read %s: the same line, nothing of Git's own words or of what was found",
    (_name, script) => {
      const repo = pullRequest({ "b.md": "1\n2\n3\n" }, { "a.md": `${MAIL}\n`, "b.md": "x\n2\ny\nz\n" });
      const env = { ...withGit(script), SAID: `fatal: ${FOLDER}` };
      expect(run(repo, [], env)).toEqual(unread);
    },
  );

  it("the settings of whoever runs it change nothing", () => {
    const repo = pullRequest({ "a.md": `x\n${MAIL}\n` }, { "a.md": null, "sub/b.md": `x\n${MAIL}\n` });
    const config = path.join(folder(), "config");
    fs.writeFileSync(
      config,
      "[color]\nui = always\n[diff]\nrenames = copies\nnoprefix = true\nexternal = false\nrelative = true\n" +
        "context = 5\ninterHunkContext = 5\n",
    );
    const env = { ...ENV, GIT_CONFIG_GLOBAL: config };
    expect(run(repo, [], env)).toEqual(caught("sub/b.md:2 email"));
    expect(run(path.join(repo, "sub"), [], env)).toEqual(caught("sub/b.md:2 email"));
  });
});

describe("which commits", () => {
  it("CI's checkout, two commits deep; one commit deep there is no base, a failure", () => {
    const repo = pullRequest({ "a.md": `${MAIL}\n` }, { "b.md": `${MAIL}\n` });
    const clone = (depth: string) => {
      const dir = path.join(folder(), "clone");
      gitIn(repo, "clone", "-q", "--depth", depth, `file://${repo}`, dir);
      return dir;
    };
    expect(run(clone("2"))).toEqual(caught("b.md:1 email"));
    expect(run(clone("1"))).toEqual(unread);
  });

  it("by hand, with a branch: from where HEAD left it, not what the branch gained since", () => {
    const repo = pullRequest({}, { "a.md": `${MAIL}\n` });
    gitIn(repo, "checkout", "-qb", "mine", "work");
    write(repo, { "b.md": `${FOLDER}\n` });
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-qm", "mine");
    expect(run(repo, ["work"])).toEqual(caught("b.md:1 home-path"));
    expect(run(repo, ["base"])).toEqual(caught("b.md:1 home-path")); // base has merged a.md
  });
});

describe("in ci.yml (C9 ③): every pull request, and a failure stops the merge", () => {
  const ci = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
  const job = (id: string) => new RegExp(`\\n  ${id}:\\n[^]*?(?=\\n  [a-z0-9-]+:\\n|$)`).exec(ci)![0];
  /** A job's steps, comments left out. */
  const steps = (id: string) =>
    job(id)
      .replace(/^ *#.*\n/gm, "")
      .split(/\n {4}steps:\n/)[1]!
      .split(/^(?= {6}- )/m)
      .map((step) => step.trim());

  it("runs right after the checkout, before the step that prints the changed paths, without a condition", () => {
    const [checkout, shapes, diff] = steps("changes");
    expect(checkout).toMatch(/^- uses: actions\/checkout@[^]*fetch-depth: 2 \}$/);
    expect(shapes).toBe("- run: node scripts/ci/identity-shapes.mjs");
    expect(diff).toMatch(/^- id: diff\n/);
    expect(job("changes")).not.toMatch(/^ *(- )?(if|continue-on-error|needs):/m);
    expect(ci).toContain("\non:\n  pull_request:\n    branches: [dev, main]\n\n");
  });

  it("a pull request that changes documentation only is caught", () => {
    expect(check({}, { "README.md": `${MAIL}\n` })).toEqual(caught("README.md:1 email"));
  });

  it.each(["test", "e2e"])("the required check `%s` runs and fails when this step failed", (id) => {
    expect(job(id)).toMatch(/\n {4}needs: \[changes, /);
    expect(job(id)).toContain("\n    if: always()\n");
    expect(job(id)).toContain("CHANGES: ${{ needs.changes.result }}");
    // The step failed: no `docs_only`, the shards skipped.
    const r = spawnSync("bash", [path.join(root, "scripts/ci/aggregate.sh"), "failure", "", "skipped"]);
    expect(r.status).toBe(1);
  });
});
