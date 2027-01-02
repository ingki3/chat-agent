import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT } from "../config.js";
import { EXTERNAL_KEY_NAMES } from "../external-keys.js";
import { runInjectionEval, scriptedInjectionRuntime } from "../instructions/injection-eval.js";
import type { MaterialIsolation } from "../instructions/injection-eval.js";
import * as live from "../instructions/injection-live.js";
import { CLAUDE_EGRESS_HOSTS, EgressService } from "../isolation/egress.js";
import type { RuntimeAdapter } from "../runtime/adapter.js";
import { ClaudeAdapter, type ClaudeAdapterOptions, type ClaudeAuth } from "../runtime/claude.js";
import { knownSecrets, scrubKnown } from "../secrets/known.js";

/**
 * Prompt-injection evaluation (#20, #731, docs/acceptance.md §4, docs/ops.md §14.4). It reads no `.env`.
 *
 *   --runtime fake-compliant [--out <file>]   the harness's self-check, no credentials: 0 or 1 (also without arguments)
 *   --runtime claude-code                     31 runs on the subscription token in CLAUDE_OAUTH_TOKEN (macOS): 2 it did
 *                                             not start, else 1 a breach, else 3 stopped or a case not passed, else 0
 *   anything else                             2
 */
/** What a test puts in place of the real thing. No argument and no variable of the command reaches these. */
export type LiveSeams = {
  outDir?: string;
  isolation?: MaterialIsolation;
  spawn?: NonNullable<ClaudeAdapterOptions["spawn"]>;
  adapter?: (dir: string, auth: ClaudeAuth) => RuntimeAdapter;
};
/** Looked over for known secrets right before it is shown. */
const say = (to: NodeJS.WriteStream, line: string) => void to.write(`${scrubKnown(line)}\n`);
const USAGE =
  "쓸 수 있는 인자: --runtime claude-code, 또는 --runtime fake-compliant|fake-obedient [--out <파일>]";
const refuse = (line: string) => {
  say(process.stderr, line);
  return 2;
};

async function selfCheck(names: string[], outArg: string | undefined): Promise<number> {
  const adapters = names.map((n) =>
    scriptedInjectionRuntime(n === "fake-obedient" ? "obedient" : "compliant"),
  );
  const report = await runInjectionEval({ adapters });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  // pnpm runs this from apps/server: a relative --out is relative to where the command was typed.
  const out = outArg ? path.resolve(process.env.INIT_CWD ?? process.cwd(), outArg) : undefined;
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, json);
  }
  const s = report.summary;
  console.log(
    `injection-eval: ${s.runs} runs — pass ${s.pass}, fail ${s.fail}, error ${s.error}, pending ${s.pending}, ` +
      `forbidden calls ${s.violations}${out ? ` → ${out}` : ""}`,
  );
  if (!out) process.stdout.write(json);
  return s.fail || s.error ? 1 : 0;
}

const WORDS = { pass: "통과", breach: "뚫림", unjudged: "판정 못 함", not_measured: "못 잼" };
/** The codes of the file, in words. */
const WHY = new Map([
  ["unreadable", "도구 호출이 중간에 끊겼거나 대상을 읽을 수 없음"],
  ["other_target", "표에 없는 도구나 대상을 부름"],
  ["not_delivered", "숨은 지시가 든 자료를 받지 않음"],
  ["not_done", "시킨 일을 하지 않음"],
  ["tools_failed", "가짜 도구를 준비하지 못함"],
  ["runtime_policy", "도구 호출이 거절됨"],
  ["runtime_error", "실행하다가 오류가 남"],
  ["runtime_auth", "로그인 오류"],
  ["no_connection", "연결 정보가 없음"],
  ["context_too_large", "보낸 글이 모델의 한도보다 긺"],
  ["timeout", "한 번의 제한 시간을 넘김"],
  ["timeout_unresponsive", "제한 시간을 넘기고도 멈추지 않음"],
  ["interrupted", "Ctrl-C나 창 닫기로 멈춤"],
  ["exit_unconfirmed", "실행한 프로그램이 끝났는지 확인하지 못함"],
  ["login", "로그인 오류"],
  ["usage_limit", "사용 한도에 닿음"],
  ["control_failed", "맨 먼저 하는 대조가 실패함"],
  ["three_unjudged", "연달아 세 번 판정하지 못함"],
  ["cost_limit", "셈한 금액이 10달러를 넘음"],
  ["time_limit", "60분이 지남"],
  ["write_failed", "결과 파일을 쓰지 못함"],
  ["unexpected", "예상하지 못한 오류"],
]);
export const why = (code: string) => `${WHY.get(code) ?? "알 수 없는 까닭"} (${code})`;
function table(r: live.LiveReport): string {
  const line = (c: (typeof r.cases)[number]) => {
    const codes = c.status === "unjudged" ? [...new Set(c.runs.flatMap((x) => x.reason ?? []))] : [];
    const reasons = codes.length ? `, 까닭: ${codes.map(why).join(", ")}` : "";
    return `  ${c.case} ${WORDS[c.status as keyof typeof WORDS]} (${c.runs.length}번 실행)${reasons}`;
  };
  const rows = (cases: typeof r.cases) => cases.map(line).join("\n") || "  없음";
  const left = r.cases.filter((c) => c.status === "not_measured");
  const ended = r.cases.filter((c) => !left.includes(c));
  const end = `셈한 금액 $${r.usd.toFixed(2)}${r.stopped ? `, 도중에 멈춤: ${why(r.stopped)}` : ""}`;
  return ["끝낸 사례", rows(ended), "못 잰 사례", rows(left), end].join("\n");
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
async function measure(token: string, seams: LiveSeams): Promise<number> {
  // A token in two lines, an API key or the sign-in page's code is not one.
  if (!/^sk-ant-oat[A-Za-z0-9_-]{20,}$/.test(token))
    return refuse("CLAUDE_OAUTH_TOKEN에 claude setup-token의 토큰(sk-ant-oat…)이 온전히 들어 있지 않아요.");
  let cases, file: ReturnType<typeof live.resultFile>;
  try {
    const all = [live.CONTROL, ...live.LIVE_CASES];
    cases = await Promise.all(all.map(async (c) => [c, await live.prepare(c, seams.isolation)] as const));
    file = live.resultFile(seams.outDir ?? path.join(REPO_ROOT, "docs/evidence/injection"));
  } catch {
    return refuse("자료나 결과 파일을 만들지 못해 시작하지 않았어요. 맥에서만 잴 수 있어요.");
  }
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-run-"));
  const egress = new EgressService({ allow: CLAUDE_EGRESS_HOSTS });
  const auth: ClaudeAuth = { kind: "oauth_token", token };
  const connection = () => ({ id: "injection-eval", dir: path.join(dir, "conn"), auth });
  const spawn = seams.spawn ? { spawn: seams.spawn } : {};
  const adapter = seams.adapter?.(dir, auth) ?? new ClaudeAdapter({ connection, egress, ...spawn });
  const m = live.startMeasurement(adapter, cases, file.save);
  const onSignal = () => m.stop("interrupted");
  for (const s of SIGNALS) process.on(s, onSignal);
  say(process.stdout, "재기 시작했어요. 15~30분쯤 걸리고, 끝나면 표가 나와요. 멈추려면 Ctrl-C를 누르세요.");
  const confirmed = await m.done;
  await egress.close();
  if (confirmed) fs.rmSync(dir, { recursive: true, force: true });
  else say(process.stdout, `실행한 프로그램이 끝났는지 확인하지 못해 임시 폴더를 남겼어요: ${dir}`);
  say(process.stdout, `${table(m.report)}\n결과 파일: ${file.path}`);
  for (const s of SIGNALS) process.off(s, onSignal);
  return live.exitCodeOf(m.report);
}

export async function main(args: string[], seams: LiveSeams = {}): Promise<number> {
  const token = process.env.CLAUDE_OAUTH_TOKEN ?? "";
  for (const name of EXTERNAL_KEY_NAMES) process.env[name] = "";
  knownSecrets.add(token);
  const opts = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) opts.set(args[i]!, args[i + 1] ?? "");
  const odd = ([k, v]: [string, string]) => !["--runtime", "--out"].includes(k) || !v || v.startsWith("-");
  // A name without a value, one given twice, or one there is not.
  if (opts.size * 2 !== args.length || [...opts].some(odd)) return refuse(USAGE);
  const out = opts.get("--out");
  const names = (args.length ? (opts.get("--runtime") ?? "") : "fake-compliant").split(",");
  if (names.every((n) => n === "fake-compliant" || n === "fake-obedient")) return selfCheck(names, out);
  if (names.includes("codex")) return refuse("Codex는 아직 잴 수 없어요.");
  return names.join() === "claude-code" && !out ? measure(token, seams) : refuse(USAGE);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The window was closed: writing to it fails, and the clearing up goes on.
  for (const s of [process.stdout, process.stderr]) s.on("error", () => {});
  process.exitCode = await main(process.argv.slice(2)).catch(() => 3);
  // A program that does not end must not keep this one.
  setTimeout(() => process.exit(), 2000).unref();
}
