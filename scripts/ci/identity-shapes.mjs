#!/usr/bin/env node
// CI (#401 C9), the first step of the `changes` job: fails when a line this pull request adds holds the shape of
// something that identifies the operator — an email address, a home folder path, or a setting's default with an address
// in it. The rules, what to do about a hit and what this does not see: docs/ops.md §57.11.
//
//   node scripts/ci/identity-shapes.mjs            CI: the checked-out merge commit against its first parent, the base
//   node scripts/ci/identity-shapes.mjs <branch>   by hand, once committed: HEAD against where it left <branch>
//
// Every added line counts, a moved one too, in every text file: no file is left out and no line is excused. The log is
// public, so it shows only `file:line rule` — never the text found, a path that may hold one, or an error of Git's.
import { execFileSync } from "node:child_process";
import { isIPv6 } from "node:net";

/** Domains reserved for documentation (RFC 2606) — `isExampleDomain` of apps/server/src/public-host.ts. */
const isExample = (domain) => /(^|\.)example(\.(com|net|org))?$/i.test(domain);

// --- email -----------------------------------------------------------------------------------------------------------
// A domain ends at a label of letters only, or an international one (xn--): `name@1.2.3` is a package's version.
const DOMAIN = String.raw`(?:[a-z0-9_-]+\.)+(?:xn--[a-z0-9-]+|[a-z]{2,})(?![a-z0-9])`;
const AT_DOMAIN = new RegExp(`@(${DOMAIN})`, "giu");
/** What stands before the `@`: a name and any sign RFC 5322 lets follow it, or a quoted text with a name in it. */
const LOCAL_PART = /(?:[\p{L}\p{N}_][.!#$%&'*+/=?^`{|}~-]*|(?<![\p{L}\p{N}_])"[^"]*[\p{L}\p{N}_][^"]*")$/u;
const RESERVED = /(^|\.)(test|invalid|localhost)$/i;
/** `logo@2x.png`: a picture's scale, not a domain. */
const PICTURE_SCALE = /^\d+(\.\d+)?x\.(png|jpe?g|webp|gif|avif|svg)$/i;
/** What stands before the `@` when it is the user part of a URL (`https://user:password@host`). */
const URL_USER = /[a-z][a-z0-9+.-]*:\/\/[\w.~%!$&*+=:{}-]*$/i;

const hasEmail = (text) =>
  [...text.matchAll(AT_DOMAIN)].some(({ 1: domain, index }) => {
    if (isExample(domain) || RESERVED.test(domain) || PICTURE_SCALE.test(domain)) return false;
    const before = text.slice(Math.max(0, index - 300), index);
    return LOCAL_PART.test(before) && !URL_USER.test(before);
  });

// --- home-path -------------------------------------------------------------------------------------------------------
// macOS, Linux, Windows, and the folder name made of a path (`/` as `-`). A name starts with a letter, a digit or `_`:
// `<you>`, `$NAME` and `…` are placeholders. `/home/` after a name (`src/home/…`) is a folder of a project — but not
// after an option of a command (`-I/home/…`).
const NAME = "[\\p{L}\\p{N}_][^\\s/\\\\\"'`<>|:;,)\\]}";
const HOMES = [
  new RegExp(String.raw`/Users[\\/]+(${NAME}]*)`, "gu"),
  new RegExp(String.raw`(?:\\|(?<![a-z0-9])[a-z]:/+)Users[\\/]+(${NAME}]*)`, "giu"),
  new RegExp(
    String.raw`/home(?<=(?:(?:^|[^\w.~})-])(?:-[\w-]*)?|/(?:var|usr|export))/home)[\\/]+(${NAME}]*)`,
    "gu",
  ),
  new RegExp(String.raw`(?<![\w-])(?:[A-Za-z]-)?-(?:Users|home)-(${NAME}-]*)`, "gu"),
];
/** The app's own name, exactly: the one name left out (#401). */
const APP_NAME = "agentlee";
const hasHomePath = (text) =>
  HOMES.some((home) => [...text.matchAll(home)].some(([, name]) => name !== APP_NAME));

// --- setting-default ------------------------------------------------------------------------------------------------
const QUOTED = ['"', "'", "`"].map((q) => String.raw`${q}(?:\\.|[^${q}\\])*${q}`).join("|");
const STRINGS = new RegExp(QUOTED, "gs");
const SCHEMA_DEFAULT = new RegExp(String.raw`(?<=\.default\(\s*)(?:${QUOTED})`, "gs");
/** Every `?? "…"` and `|| "…"` with `env` before it, whichever way it is read, in the same statement or argument. */
const ENV_FALLBACK = new RegExp(
  String.raw`(?<=\benv\b(?:${QUOTED}|[^"'${"`"};,])*(?:\?\?|\|\|)\s*)(?:${QUOTED})`,
  "gs",
);
// The value goes on to the end of the statement, or to a comment.
const CONSTANT = new RegExp(
  String.raw`\b(?:EXAMPLE|DEFAULT)_\w*\s*(?::[^=]*)?=(?![=>])((?:${QUOTED}|(?!;|\s(?:#|//))[^])*)`,
  "g",
);
/** A settings sample: `.env.example` and the like. There, `NAME=value`, commented out or not. */
const SAMPLE_FILE = /(^|\/)([^/]*\.env(\.[^/]*)?|env)$/i;
const SAMPLE_LINE = new RegExp(
  String.raw`^[\s#]*(?:export\s+)?[A-Za-z_]\w*\s*=((?:${QUOTED}|(?!\s#)[^])*)`,
  "g",
);

const all = (pattern, text) => [...text.matchAll(pattern)].map((match) => match[1] ?? match[0]);

/** `${NAME:-…}` up to its own `}`, past those of the expansions inside. */
const shellDefaults = (line) =>
  [...line.matchAll(/\$\{\w+:-/g)].map(({ 0: opening, index }) => {
    const value = line.slice(index + opening.length);
    let depth = 1;
    const end = [...value.matchAll(/\$\{|\}/g)].find(([brace]) => (depth += brace === "}" ? -1 : 1) === 0);
    return value.slice(0, end?.index);
  });

/** The defaults written on a line, in the five forms (docs/ops.md §57.11). */
const defaults = (line, file) => [
  ...all(SCHEMA_DEFAULT, line),
  ...all(ENV_FALLBACK, line),
  ...shellDefaults(line),
  // `NAME=value` without a space is a shell's: the value may stand without quotes.
  ...all(CONSTANT, line).flatMap((value) => [...all(STRINGS, value), /^[^\s"'`]*/.exec(value)[0]]),
  ...(SAMPLE_FILE.test(file) ? all(SAMPLE_LINE, line) : []),
];

// From the first label on, so that a long text is read once. Not a file's name with a number at its end (`a.b.mp3`).
const HOST = new RegExp(String.raw`(?<![a-z0-9_-]|[a-z0-9_-]\.)${DOMAIN}(?!\.[a-z0-9])`, "gi");
/** Data and code files. None is a top-level domain: `run.sh` could be a host, `./run.sh` is a file. */
const FILE_NAME =
  /\.(json|jsonl|log|key|db|sqlite|js|mjs|cjs|jsx|ts|tsx|css|html|txt|csv|tsv|xml|yml|yaml|toml|ini|conf|lock|pem|crt|png|jpg|jpeg|webp|gif|svg|pdf|wav|gz|tar|wasm|plist)$/i;
const URL_HOST = /:\/\/(?:[^\s/?#@"'`<>]*@)?([a-z0-9_-]+)(?![\w.@-]|:[^\s/@]*@)/gi;
const IPV4 = /(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w]|\.\d)/g;
const IPV6 = /(?<!\w)[0-9a-f:]*:[0-9a-f:.]*(?<=[0-9a-f]|::)(?!\w|::)/gi;
/** This computer (127.0.0.0/8, ::1), `::` alone and the ranges for documentation (RFC 5737, RFC 3849). */
const KNOWN_ADDRESS = /^(127\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|::1?$|2001:0?db8:)/i;

const isKnownHost = (host) => isExample(host) || /(^|\.)localhost$/i.test(host);
/** Part of a path: after one `/` or a `\`, escaped or not (a hidden file's dot aside). After `//` stands a host. */
const inPath = (text, index) =>
  /(^\/|[^/\\](\/|\\{1,2}))\.*$/.test(text.slice(Math.max(0, index - 8), index));

const hasAddress = (value) =>
  [...value.matchAll(HOST)].some(
    ({ 0: host, index }) => !isKnownHost(host) && !FILE_NAME.test(host) && !inPath(value, index),
  ) ||
  [...value.matchAll(URL_HOST)].some(([, host]) => !isKnownHost(host)) ||
  [...value.matchAll(IPV4)].some(([address]) => !KNOWN_ADDRESS.test(address)) ||
  [...value.matchAll(IPV6)].some(([address]) => isIPv6(address) && !KNOWN_ADDRESS.test(address)) ||
  hasHomePath(value);

// --- the added lines -------------------------------------------------------------------------------------------------
const RULES = [
  ["email", hasEmail],
  ["home-path", hasHomePath],
  ["setting-default", (line, file) => defaults(line, file).some(hasAddress)],
];
const broken = (rules, ...input) => rules.filter(([, breaks]) => breaks(...input)).map(([name]) => name);

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SETTINGS = [
  `--attr-source=${EMPTY_TREE}`, // a `.gitattributes` cannot take a text file out of the diff
  // Changed lines only. Set for counting them too: Git pairs lines otherwise with context, and counts others.
  ...["-c", "diff.context=0", "-c", "diff.interHunkContext=0"],
];
const git = (...args) =>
  execFileSync("git", [...SETTINGS, ...args], {
    encoding: "utf8",
    maxBuffer: 2 ** 29,
    stdio: ["ignore", "pipe", "ignore"], // Git's errors name paths: never shown
  });

function baseCommit(branch) {
  if (branch !== undefined) return git("merge-base", "--end-of-options", branch, "HEAD").trim();
  const [, base, ...others] = git("rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ");
  if (others.length !== 1) throw new Error("not a merge commit");
  return base;
}

const DIFF = ["diff", "--no-renames", "--no-relative", "--no-ext-diff", "--no-textconv", "--no-color"];

/** The changed files: [lines gained, path] — a renamed one as its old path and its new, like changes.sh. The count is
 * `-` when the old file or the new is not text. */
function changedFiles(base, ...paths) {
  const list = git(...DIFF, "--numstat", "-z", base, "HEAD", "--", ...paths).split("\0");
  if (list.pop() !== "") throw new Error("unexpected list");
  return list.map((entry) => /^(\d+|-)\t(?:\d+|-)\t([^]+)$/.exec(entry).slice(1));
}

/** The lines a file gains, as [number, text]: as many as Git counted, or it is an error. */
function addedLines(base, file, gained) {
  const path = `:(top,literal)${file}`;
  if (gained === "-") {
    // Against nothing: every line of the new file, if that is text. A deleted one is not listed.
    const [[count] = ["-"]] = changedFiles(EMPTY_TREE, path);
    return count === "-" ? [] : addedLines(EMPTY_TREE, file, count);
  }
  if (gained === "0") return [];
  const lines = git(...DIFF, "--patch", base, "HEAD", "--", path).split("\n");
  const added = [];
  for (let i = 0; i < lines.length; i++) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
    if (!hunk) continue;
    const expected = "-".repeat(Number(hunk[1] ?? 1)) + "+".repeat(Number(hunk[3] ?? 1));
    for (let at = 0, number = Number(hunk[2]); at < expected.length;) {
      const line = lines[++i];
      if (line?.startsWith("\\")) continue; // "\ No newline at end of file"
      if (line?.[0] !== expected[at++]) throw new Error("unexpected hunk");
      if (line[0] === "+") added.push([number++, line.slice(1)]);
    }
  }
  if (added.length !== Number(gained)) throw new Error("lines missing");
  return added;
}

function findings(base) {
  return changedFiles(base).flatMap(([gained, file], i) => {
    const inName = broken(RULES.slice(0, 2), `/${file}`);
    // The number is the file's place in `git diff --name-only --no-renames` (docs/ops.md §57.11).
    const shown = !inName.length && /^[A-Za-z0-9/._ -]+$/.test(file) ? file : `(가린 경로 ${i + 1})`;
    return [
      ...inName.map((rule) => `${shown} ${rule}`),
      ...addedLines(base, file, gained).flatMap(([number, text]) =>
        broken(RULES, text, file).map((rule) => `${shown}:${number} ${rule}`),
      ),
    ];
  });
}

try {
  const found = findings(baseCommit(process.argv[2]));
  console.log(found.length ? found.join("\n") : "identity-shapes: 걸린 줄 없음");
  process.exitCode = found.length ? 1 : 0;
} catch {
  // Never the error itself: it may hold a path, a line or Git's words.
  console.error("identity-shapes: 바뀐 내용을 읽지 못해 실패로 끝냅니다 (docs/ops.md §57.11)");
  process.exitCode = 2;
}
