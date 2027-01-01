import { carriesSecret, withoutParam } from "../secrets/egress.js";
import fs from "node:fs";
import { z } from "zod";
import {
  skillToolName,
  startMcpServer,
  toolNames,
  type McpHost,
  type RunningMcpServer,
  type SkillResult,
  type ToolScope,
} from "@agentlee/mcp-tools";
import {
  ALWAYS_ON_SKILLS,
  GOOGLE_NEWS_SKILL,
  SEARCH_GOOGLE_SKILL,
  SELFTEST_SKILL,
  SKILL_CATALOGUE,
  type BundledSkill,
  type CatalogueStatus,
  type PlaceListResult,
} from "@agentlee/mcp-tools/skills";
import {
  CITE_TOOL,
  SOURCES_LIST_TOOL,
  WEB_FETCH_TOOL,
  WEB_IMAGE_ATTACH_TOOL,
  WEB_FIND_TOOL,
  WEB_SEARCH_TOOL,
} from "@agentlee/mcp-tools/web";
import {
  FINANCE_CHART_TOOL,
  FINANCE_TOOLS,
  type FinanceComposedToolInfo,
  type FinanceToolInfo,
} from "@agentlee/mcp-tools/finance";
import { FinanceService, type FinanceOptions } from "../finance/service.js";
import { buildFinanceArtifacts, fetchDataset, indicatorsTold, type ChartInput } from "../finance/chart.js";
import { finalize } from "../finance/records.js";
import {
  ARTIFACT_CREATE_TOOL,
  ARTIFACT_READ_CHARS,
  ARTIFACT_READ_TOOL,
  ARTIFACT_TOOLS,
  ARTIFACT_UPDATE_TOOL,
  DECK_STYLE_TOOL,
} from "@agentlee/mcp-tools/artifacts";
import { SCHEDULE_CREATE_TOOL } from "@agentlee/mcp-tools/schedules";
import { MEMORY_LIST_TOOL, MEMORY_PROPOSE_TOOL, MEMORY_TOOLS } from "@agentlee/mcp-tools/memory";
import { MEETING_NAMES_TOOL, MEETING_TOOLS, MEETING_TRANSCRIPT_TOOL } from "@agentlee/mcp-tools/meeting";
import { MEDIA_TOOL_HINTS, MemoryProposeInput, placeAsOf, SKILL_REDACTED } from "@agentlee/shared";
import { PlaceLists } from "../places/lists.js";
import type { MemoryProposals } from "../memory/proposals.js";
import type { ScheduleProposalStore } from "../schedules/proposals.js";
import { firstRunAfter, ScheduleInputError } from "../schedules/store.js";
import {
  artifactPath,
  frameExternal,
  sourceTypeOf,
  ScheduleProposalInput,
  type ArtifactKind,
  type ScheduleProposalToolOutput,
} from "@agentlee/shared";
import { DOC_CREATE_TOOL, DOC_TOOLS, XLSX_FILL_TOOL } from "@agentlee/mcp-tools/docgen";
import type { DocGenService } from "../docgen/service.js";
import { PYTHON_RUN_TOOL, PYTHON_TOOLS, type PythonToolInfo } from "@agentlee/mcp-tools/python";
import { PYTHON_SKILL } from "@agentlee/shared";
import type { PythonScratchpad } from "../python/service.js";
import { AUDIO_TOOLS, AUDIO_TRANSCRIBE_TOOL, type AudioToolInfo } from "@agentlee/mcp-tools/audio";
import { AUDIO_SKILL } from "@agentlee/shared";
import type { AudioTranscriber } from "../audio/service.js";
import { YOUTUBE_AUDIO_TOOL, YOUTUBE_TOOLS, type YoutubeToolInfo } from "@agentlee/mcp-tools/youtube";
import { YOUTUBE_SKILL } from "@agentlee/shared";
import type { YoutubeAudioFetcher } from "../youtube/service.js";
import { MEDIA_TOOLS, type MediaToolInfo } from "@agentlee/mcp-tools/media";
import type { MediaGenerator } from "../media/generate.js";
import {
  FILE_CITE_TOOL,
  FILE_LIST_TOOL,
  FILE_READ_TOOL,
  FILE_SEARCH_TOOL,
  FILE_TOOLS,
} from "@agentlee/mcp-tools/files";
import type { FileTools } from "../files/text.js";
import { CiteRefused, type CitationStore } from "../citations/store.js";
import { ArtifactError, type ArtifactBody, type ArtifactStore } from "../artifacts/store.js";
import { deckStyle, StyleError } from "../artifacts/deck-style.js";
import type { ServerToolInfo } from "@agentlee/mcp-tools";
import type { UserStore } from "../auth/users.js";
import { EgressService } from "../isolation/egress.js";
import type { McpTokens } from "../isolation/tokens.js";
import { runIsolated, type RunIsolatedOptions, type RunResult } from "../isolation/sandbox.js";
import { logEvent, type EventLogger } from "../logging.js";
import { registerToolNames } from "../observability/policy.js";
import type { InstallState } from "./install.js";
import type { ErrorLog } from "../observability/errors.js";
import type { SkillSwitches } from "./switches.js";
import type { PythonRuntime } from "./python.js";
import type { SourceStore } from "../web/sources.js";
import { KNOWN_PLACEHOLDER, scrubKnown, scrubKnownDeep } from "../secrets/known.js";
import { blockedResult, fixedText, toolResultFinal } from "../secrets/serialized.js";
import {
  DUCKDUCKGO_HOSTS,
  duckDuckGoProvider,
  sandboxedWorker,
  WebService,
  blockedByEgress,
  type Proxy,
  type SearchProvider,
  type SearchProviderName,
  type WebWorker,
} from "../web/service.js";
import type { PdfReader } from "../web/pdf.js";
import {
  noteRawImages,
  rawImagesOf,
  shapeImageResults,
  WebImages,
  type ImageDecoder,
} from "../web/images.js";
import type { Db } from "../db/client.js";
import type { FileStore } from "../files/store.js";
import { findPassages } from "../citations/passages.js";
import { hasGapMarks, visibleIndex } from "../citations/verify.js";

/**
 * What a failed `speech_generate` tells the model (#478 C6), whatever the reason: why, as words for the user (they may
 * say "try again"), then not to call it again by itself — a call may have been paid. `media_bad_option` stays as it is:
 * refused before the script is sent or paid for, its hint is how the model learns the voices.
 */
function speechFailure(r: Extract<SkillResult, { ok: false }>): Extract<SkillResult, { ok: false }> {
  if (r.code === "media_bad_option") return r;
  const own = r.hint === MEDIA_TOOL_HINTS.media_failed ? undefined : r.hint;
  const why = own ?? `음성을 만들지 못했어요.${r.code === "media_failed" ? " 비용이 나갔을 수 있어요." : ""}`;
  return {
    ...r,
    hint: `사용자에게 전할 이유: "${why}" 이 답변에서는 스스로 다시 부르지 말고 사용자에게 알리세요.`,
  };
}

/** PRD §7 finance skills (FR-7): hidden from youth accounts unless named explicitly (#30). */
const FINANCE_SKILLS: ReadonlySet<string> = new Set(
  SKILL_CATALOGUE.filter((e) => e.finance).map((e) => e.name),
);

export const isFinanceSkill = (skill: string) => FINANCE_SKILLS.has(skill);

/** Skills a youth account does not get under "all" (`youthHidden`): the finance skills (#30) and #191's YouTube one. */
const YOUTH_HIDDEN_SKILLS: ReadonlySet<string> = new Set(
  SKILL_CATALOGUE.filter((e) => e.youthHidden).map((e) => e.name),
);

export const isYouthHiddenSkill = (skill: string) => YOUTH_HIDDEN_SKILLS.has(skill);

/**
 * Whether a user's own permissions allow `skill` (FR-1.6) — not whether it is offered now (`McpService.allows`
 * adds the account being active and the server allow-list). "all" = every skill except the youth-hidden ones for a
 * youth account (the finance skills, #30, and `youtube-audio-download`, #191): hidden by default; only an
 * explicit list that names them turns them on.
 */
export function skillPermitted(user: { permissions?: unknown; youth?: unknown }, skill: string): boolean {
  const p = (user as { permissions?: { skills?: unknown } }).permissions?.skills;
  if (p === "all") return !(user.youth === true && YOUTH_HIDDEN_SKILLS.has(skill));
  return Array.isArray(p) && p.includes(skill);
}

/** The bundled skills (always available): the verification skill. Installed skills come from `install.ts`. */
export const BUNDLED_SKILLS: readonly BundledSkill[] = [SELFTEST_SKILL];

/** Runs one allow-listed skill for one call. The default runs it in the sandbox (#42). */
export type SkillRunner = (
  skill: BundledSkill,
  input: Record<string, unknown>,
  scope: ToolScope,
) => Promise<SkillResult>;

export type SkillLimits = { timeoutMs: number; maxOutputBytes: number; maxRssBytes: number };
export const DEFAULT_SKILL_LIMITS: SkillLimits = {
  timeoutMs: 10_000,
  maxOutputBytes: 256 * 1024,
  maxRssBytes: 256 * 1024 * 1024,
};

/** TLS roots for python skills (a standalone python has none of its own). */
export const SYSTEM_CA_BUNDLE = "/private/etc/ssl/cert.pem";

/** Why a call did not run (or did not succeed). Codes only — the model sees them, the log keeps them. */
export class SkillRefused extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type SkillPolicyContext = {
  /** Absolute path of the node executable (bundled node skills). */
  node: string;
  python?: PythonRuntime | undefined;
  /** Secret values by env name; a skill gets only the ones it declares, when the call needs them. */
  secrets?: Readonly<Record<string, string>> | undefined;
  /** The skill's own egress proxy (only for skills with hosts). */
  proxy?: { url: string; port: number } | undefined;
};

/**
 * Every refusal of `skillPolicy` that does not need the egress proxy: bad arguments, a missing secret, a networked
 * node skill, no python. The runner calls it before it prepares the proxy (#135), so a refused call starts none.
 * Returns the arguments and the secret environment.
 */
export function skillPrecheck(
  skill: BundledSkill,
  input: Record<string, unknown>,
  ctx: Omit<SkillPolicyContext, "proxy">,
): { args: string[]; env: Record<string, string>; secretValues: string[] } {
  const args = skill.args(input);
  if (!args || args.some((a) => typeof a !== "string" || a.includes("\0")))
    throw new SkillRefused("skill_bad_input");
  const env: Record<string, string> = {};
  const secretValues: string[] = [];
  for (const s of skill.secrets) {
    if (s.when && !s.when(input)) continue;
    const v = ctx.secrets?.[s.env];
    if (!v) throw new SkillRefused("skill_unconfigured");
    env[s.env] = v;
    secretValues.push(v);
  }
  // A node skill's fetch follows redirects and nothing here can refuse them: a networked node skill would send
  // requests the server never checked (#129). None exists; one is refused until it has its own guard.
  if (skill.kind === "node" && skill.hosts.length) throw new SkillRefused("skill_unavailable");
  if (skill.kind !== "node" && !ctx.python) throw new SkillRefused("skill_unavailable");
  return { args, env, secretValues };
}

/**
 * Sandbox policy of one skill call. Every skill reads its own folder only; node is readable as the executable
 * (`process-exec` literal), nothing else of its install; a python skill also reads the interpreter's own install
 * folder. Nothing is written, no child processes, no inherited environment. Network: none, or the skill's own
 * egress proxy (a loopback port) that lets through HTTPS to the skill's hosts only. Secrets are env variables of
 * this process only. Arguments come from the definition's `args` (validated input), never from the model as text.
 */
export function skillPolicy(
  skill: BundledSkill,
  input: Record<string, unknown>,
  ctx: SkillPolicyContext,
): Omit<RunIsolatedOptions, "timeoutMs" | "maxOutputBytes" | "maxRssBytes"> & { secretValues: string[] } {
  const { args, env, secretValues } = skillPrecheck(skill, input, ctx);
  let network: RunIsolatedOptions["network"] = "none";
  if (skill.hosts.length) {
    if (!ctx.proxy) throw new SkillRefused("skill_unavailable");
    network = { loopbackPorts: [ctx.proxy.port] };
    env.HTTPS_PROXY = env.https_proxy = ctx.proxy.url;
  }
  if (skill.kind === "node") {
    return {
      command: ctx.node,
      args: [skill.entry, ...args],
      cwd: skill.dir,
      env,
      read: [skill.dir],
      trusted: [],
      write: [],
      network,
      secretValues,
    };
  }
  if (!ctx.python) throw new SkillRefused("skill_unavailable");
  // -I: no PYTHON* variables, no user site, no script folder on sys.path. -S: no site-packages (standard library
  // only). -B: writes no .pyc (it could not anyway).
  Object.assign(env, { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" });
  if (skill.hosts.length) env.SSL_CERT_FILE = SYSTEM_CA_BUNDLE;
  return {
    command: ctx.python.exe,
    // Every networked python skill runs under the network boot, as a tool and as a web_search provider (#113 round
    // 3, #129): urllib's redirects refused, and every request asked for on fd 3 before it is sent (`skillSendGate`).
    args: ["-I", "-S", "-B", ...(skill.hosts.length ? ["-c", SKILL_NET_BOOT] : []), skill.entry, ...args],
    cwd: skill.dir,
    env,
    read: [skill.dir],
    trusted: [ctx.python.root, ...(skill.hosts.length ? [SYSTEM_CA_BUNDLE] : [])],
    write: [],
    network,
    secretValues,
  };
}

/** Why a networked skill call failed: a request it was about to send carried a secret (#129). The log's code. */
export const SKILL_SECRET_BLOCKED = "skill_secret_blocked";

/** What the model is told with a place search's places (#429, guideline rule G2): candidates, to choose from once. */
export const PLACES_FOUND =
  "These are candidates: the user does not see them yet. When you are done searching and before you write the answer, call this tool once with only show: the ids of the places you recommend, in the order the answer will mention them (all that fit when the list itself is the answer). Do not write coordinates or links. If you recommend a place the searches did not find, say in the answer that it is not on the map.";
/** What it is told with the places it chose: the screen shows them, so it does not write them out again (#362 G2). */
export const PLACES_SHOWN =
  "The user sees these places, by these numbers, as one numbered list with map links and a map. Do not write their coordinates or links and do not list them again in full: refer to them by number or name.";
/** What a run that chose is told at every later call (#429): chosen already — true before the list is stored, too. */
export const PLACES_FIXED =
  "The places of this answer were already chosen and cannot be changed: the user sees only the chosen ones, by those numbers. If you recommend any other place, say in the answer that it is not on the map.";
/** What the model is told when the places found held a hidden value where a coordinate was (#362 C15): no candidates. */
export const PLACES_HIDDEN =
  "The places found held a hidden value and cannot be shown to the user. Say briefly that these places could not be shown.";

/** Requests one skill call may send at most (each one asked for on the gate); beyond it every send is refused. */
export const SKILL_SENDS_MAX = 16;

/** One request the network boot is about to send: the connection's host and the exact bytes (Latin-1 text). */
const SendRequest = z.strictObject({ host: z.string().min(1).max(253), data: z.string() });

/** One header line: a token field name (RFC 9110 `tchar`s), the colon right after it, the value (no line folding). */
const HEADER_FIELD = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):([^\r\n]*)$/;

/** A request body one networked skill call may send at most (bytes; Serper `/resolve` posts a whole result page). */
export const SKILL_BODY_MAX = 192 * 1024;

/**
 * The per-send approval of one networked skill call (#129, the finance raw approach for skills): the network boot
 * hands over every request exactly as it goes on the wire — after the script composed and urllib encoded it, the
 * request line, every header, the body; and the proxy CONNECT — and sends it only on `true`.
 * - the connection's host must be one of the skill's hosts;
 * - the skill's own declared secret is allowed at its declared place only, on its declared host, once: the first
 *   exact `param=<value>` pair of the request target (Alpha Vantage `apikey=`), or the header line
 *   `<header>: <value>` of the request head when it is the only header of that name, name in any case (Serper
 *   `X-API-KEY`, #171; a second header of that name is refused, whatever the values);
 * - everything else is checked by the one egress predicate (`carriesSecret`, incl. the UTF-8 view of the bytes)
 *   against the registry and every `.env` skill secret.
 * - a body (#171: http.client sends it with a send of its own after the head) must be announced by the head's one
 *   `Content-Length` (no `Transfer-Encoding`) and come whole in the very next send, on the same host, at most
 *   `SKILL_BODY_MAX` bytes. It is checked as it goes out and, when it is JSON, as its decoded strings and keys too
 *   (python's `json.dumps` writes non-ASCII as `\uXXXX`). The declared secret is never allowed in a body.
 * A refusal is final for the call (`denied`): every later send is refused too. `deny()` records a failure of the
 * gate itself (an over-long request line, an fd 3 error — `serveGate`) as the same refusal (#135).
 */
export function skillSendGate(
  skill: Pick<BundledSkill, "hosts" | "secrets">,
  input: Record<string, unknown>,
  secrets?: Readonly<Record<string, string>>,
): { approve(line: string): boolean; deny(): void; readonly denied: boolean; readonly sends: number } {
  const hosts = new Set(skill.hosts.map((h) => h.toLowerCase()));
  const config = Object.values(secrets ?? {});
  const places = skill.secrets.flatMap((s) => {
    const v = secrets?.[s.env];
    return s.place && v && (!s.when || s.when(input))
      ? [{ ...s.place, host: s.place.host.toLowerCase(), value: v }]
      : [];
  });
  let denied = false;
  let sends = 0;
  /** The body the last approved head announced, still to come in the next send. */
  let pending: { host: string; length: number } | undefined;
  const bodyOk = (body: string): boolean => {
    const texts = [body];
    try {
      texts.push(...jsonStrings(JSON.parse(body)));
    } catch {
      // not JSON: the bytes as they are
    }
    return !carriesSecret(texts, { config });
  };
  const check = (line: string): boolean => {
    if (++sends > SKILL_SENDS_MAX) return false;
    const req = SendRequest.safeParse(JSON.parse(line));
    if (!req.success) return false;
    const host = req.data.host.toLowerCase();
    if (!hosts.has(host)) return false;
    let data = req.data.data;
    if (pending) {
      // The body of the head just approved: whole, in this one send, to the same host.
      const body = pending;
      pending = undefined;
      return host === body.host && data.length === body.length && bodyOk(data);
    }
    const eoh = data.indexOf("\r\n\r\n");
    const head = eoh < 0 ? data : data.slice(0, eoh);
    const inline = eoh < 0 ? "" : data.slice(eoh + 4);
    const lines = head.split("\r\n");
    const m = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(lines[0]!);
    if (!m) return false;
    // Every header line must be one field (RFC 9110): a token name, the colon right after it (no whitespace before
    // it), no folded continuation line (obs-fold, a line starting with SP or HTAB — review #174 round 2: a fold
    // `X-Debug: x\r\n X-API-KEY: <key>` is the value of X-Debug to a parser, not a header of its own). Names are
    // compared as they are, without any trimming.
    const headers = lines.slice(1);
    const fields: { name: string; value: string }[] = [];
    for (const h of headers) {
      const f = HEADER_FIELD.exec(h);
      if (!f) return false;
      fields.push({ name: f[1]!.toLowerCase(), value: f[2]!.replace(/^[ \t]+|[ \t]+$/g, "") });
    }
    // The body: exactly what Content-Length says, part of it (or all) possibly in this send already.
    const lengths = fields.filter((f) => f.name === "content-length");
    if (fields.some((f) => f.name === "transfer-encoding") || lengths.length > 1) return false;
    const length = lengths.length ? /^(\d{1,9})$/.exec(lengths[0]!.value)?.[1] : "0";
    if (length === undefined) return false;
    const announced = Number(length);
    if (announced > SKILL_BODY_MAX || inline.length > announced) return false;
    let target = m[2]!;
    // The header lines of declared secrets, by their index in the head as sent (`fields`): taken out together, once
    // every place has been looked at (#364 — a second header secret on the same host was taken out by an index that
    // no longer matched once the first one was gone, so its line stayed and the request was refused).
    const declared = new Set<number>();
    for (const p of places.filter((x) => x.host === host)) {
      if ("param" in p) {
        const removed = withoutParam(target, p.param, p.value);
        target = removed !== target ? removed : withoutParam(target, p.param, pythonQuote(p.value));
      } else {
        // The exception is for the one header of that name only: two of them (whatever their values) are refused.
        const name = p.header.toLowerCase();
        const named = fields.flatMap((f, j) => (f.name === name ? [j] : []));
        if (named.length > 1) return false;
        const i = named[0];
        if (i !== undefined && fields[i]!.value === p.value) declared.add(i);
      }
    }
    const rest = headers.filter((_, j) => !declared.has(j));
    data = [`${m[1]} ${target} ${m[3]}`, ...rest].join("\r\n") + (eoh < 0 ? "" : "\r\n\r\n");
    if (carriesSecret([data], { config })) return false;
    if (inline.length === announced) return !inline || bodyOk(inline);
    // Part of a body here and the rest later: not how http.client sends one — refused.
    if (inline) return false;
    pending = { host, length: announced };
    return true;
  };
  return {
    approve(line) {
      if (denied) return false;
      let ok: boolean;
      try {
        ok = check(line);
      } catch {
        ok = false;
      }
      if (!ok) denied = true;
      return ok;
    },
    deny() {
      denied = true;
    },
    get denied() {
      return denied;
    },
    get sends() {
      return sends;
    },
  };
}

/** Every string value and object key of a parsed JSON value, at any depth. */
function jsonStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) jsonStrings(x, out);
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      jsonStrings(x, out);
    }
  return out;
}

/** A value as python's `urlencode` (quote_plus) writes it: `encodeURIComponent` plus `!'()*` escaped. */
function pythonQuote(v: string): string {
  return encodeURIComponent(v)
    .replace(/%20/g, "+")
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The network boot of every networked python skill (#113, #129), run as `python -I -S -B -c <boot> <script> …`:
 * - urllib's redirects are refused: the redirect handler's `redirect_request` — which every opener, the default
 *   one and any the script builds, goes through — raises an `HTTPError` instead of building the next request;
 * - every request is approved before it is sent: `http.client.HTTPConnection.send` (urllib's and any direct
 *   http.client use, the proxy CONNECT included) first opens the connection when it is not open yet (http.client
 *   connects lazily in its first send — so the proxy CONNECT, itself a gated send, comes before the request's head and
 *   never between a head and its body, #171 review round 1), then writes `{"host", "data"}` — the bytes about to go
 *   out — as one JSON line to fd 3 and reads the verdict; anything but `1` (or a missing fd 3) raises `ConnectionError`,
 *   which urllib reports as a `URLError` the script handles like any network failure.
 * Installed before the script runs; the original `send` is reachable only through the closure. Nothing else
 * changes: same flags, same `__main__`, same exit code.
 */
export const SKILL_NET_BOOT = [
  "import http.client, json, os, runpy, sys, urllib.error, urllib.request",
  "def _refuse(self, req, fp, code, msg, headers, newurl):",
  "    raise urllib.error.HTTPError(req.full_url, code, 'redirect not followed', headers, fp)",
  "urllib.request.HTTPRedirectHandler.redirect_request = _refuse",
  "urllib.request.install_opener(urllib.request.build_opener())",
  "def _gated(send):",
  "    def ask(line):",
  "        while line:",
  "            line = line[os.write(3, line):]",
  "        got = b''",
  "        while not got.endswith(b'\\n') and len(got) < 4:",
  "            more = os.read(3, 4 - len(got))",
  "            if not more:",
  "                break",
  "            got += more",
  "        return got == b'1\\n'",
  "    def guarded(self, data):",
  "        if not isinstance(data, (bytes, bytearray)):",
  "            raise ConnectionError('send refused')",
  // http.client connects lazily inside the first send (urllib never calls connect itself): connect first, so a
  // proxy CONNECT is asked for (and sent) before the request it carries — never between a head and its body.
  "        if self.sock is None and self.auto_open:",
  "            self.connect()",
  "        host = getattr(self, '_tunnel_host', None) or self.host",
  "        line = (json.dumps({'host': host, 'data': bytes(data).decode('latin-1')}) + '\\n').encode()",
  "        try:",
  "            ok = ask(line)",
  "        except OSError:",
  "            ok = False",
  "        if not ok:",
  "            raise ConnectionError('send refused')",
  "        return send(self, data)",
  "    return guarded",
  "http.client.HTTPConnection.send = _gated(http.client.HTTPConnection.send)",
  "del _gated",
  "sys.argv = sys.argv[1:]",
  "runpy.run_path(sys.argv[0], run_name='__main__')",
].join("\n");

export type SandboxedRunnerOptions = {
  limits?: SkillLimits;
  python?: PythonRuntime | undefined;
  secrets?: Readonly<Record<string, string>> | undefined;
  /** The egress proxy of a skill with hosts (one per skill: each reaches only its own hosts). */
  proxy?: (skill: BundledSkill) => Promise<{ url: string; port: number }>;
  node?: string;
  /**
   * Tests only: what runs the prepared process (default `runIsolated`). Everything around it — the checks, the policy
   * with its secret values, the masking of the output — is this runner's own (#362 C8·C15: the real masking order
   * without a process).
   */
  exec?: (o: RunIsolatedOptions) => Promise<RunResult>;
};

/** Runs a skill under `skillPolicy`. Input on stdin as JSON, a JSON result on stdout; secrets never come back. */
export function sandboxedSkillRunner(o: SandboxedRunnerOptions = {}): SkillRunner {
  const node = o.node ?? fs.realpathSync(process.execPath);
  const limits = o.limits ?? DEFAULT_SKILL_LIMITS;
  return async (skill, input) => {
    // Order (#135): every check that needs no proxy first — the pinned copy (install.ts), the policy's refusals,
    // the send gate — and only then the skill's egress proxy, so a refused call never starts one.
    // An installed skill runs only from its pinned copy (install.ts): checked here (a cheap refusal) and again below.
    if (skill.verify && !skill.verify()) return { ok: false, code: "skill_changed" };
    let policy;
    try {
      skillPrecheck(skill, input, { node, python: o.python, secrets: o.secrets });
    } catch (e) {
      return { ok: false, code: e instanceof SkillRefused ? e.code : "skill_unavailable" };
    }
    // A networked skill asks for each request on fd 3 before it sends it (#129).
    const gate = skill.hosts.length ? skillSendGate(skill, input, o.secrets) : undefined;
    try {
      const proxy = skill.hosts.length && o.proxy ? await o.proxy(skill) : undefined;
      policy = skillPolicy(skill, input, { node, python: o.python, secrets: o.secrets, proxy });
    } catch (e) {
      return { ok: false, code: e instanceof SkillRefused ? e.code : "skill_unavailable" };
    }
    const { secretValues, ...run } = policy;
    // Checked again right before the run (review #138): the copy that runs is the one verified, even if it changed
    // while the proxy was being prepared.
    if (skill.verify && !skill.verify()) return { ok: false, code: "skill_changed" };
    let r;
    try {
      r = await (o.exec ?? runIsolated)({
        ...run,
        stdin: JSON.stringify(input),
        ...limits,
        timeoutMs: skill.timeoutMs ?? limits.timeoutMs,
        // A gate failure (over-long line, fd 3 error) is a refusal: the same `skill_secret_blocked` (#135).
        ...(gate ? { gate: (line: string) => gate.approve(line), gateFailed: () => gate.deny() } : {}),
      });
    } catch {
      return { ok: false, code: "skill_unavailable" }; // no sandbox here (not macOS), hard links, spawn failure
    }
    // A refused send decides the outcome, whatever the script printed after its request failed.
    if (gate?.denied) return { ok: false, code: SKILL_SECRET_BLOCKED };
    if (r.killed === "timeout") return { ok: false, code: "skill_timeout" };
    if (r.killed) return { ok: false, code: "skill_limit" };
    if (r.code === null || !(skill.okExitCodes ?? [0]).includes(r.code) || !r.stdout.trim())
      return { ok: false, code: "skill_failed" };
    const res = maskSkillOutput(r.stdout, secretValues);
    if (!res.ok) return res;
    // Image results (#307): judged here, on what the skill printed (before masking and normalizing).
    if (skill.imageHits) noteRawImages(res.output, r.stdout, secretValues);
    return res;
  };
}

/**
 * A skill's stdout as the model may get it. A skill must never hand a secret back to the model (an API echoing its
 * key, a debug print): its own secrets exactly, as `[redacted]` (refused if any is left), then every other secret
 * the server knows, as `[숨김]` (review round 23). The one order every skill result goes through — the scripted place
 * search of the FakeRuntime mode too (#362).
 */
export function maskSkillOutput(stdout: string, secretValues: readonly string[]): SkillResult {
  const res = redactOutput(stdout, secretValues);
  if (!res.ok) return res;
  return { ok: true, output: scrubKnownDeep(res.output) };
}

/** The runner's own marker for a skill's own secret (shared: a place list shows it as `[숨김]`, #362). */
const REDACTED = SKILL_REDACTED;

/** Replaces every occurrence of a secret in one string. */
const scrub = (t: string, secrets: readonly string[]) => {
  let out = t;
  for (const v of secrets) out = out.split(v).join(REDACTED);
  return out;
};

/** Every string value and object key, recursively, with secrets replaced (after JSON escapes were decoded). */
export function redactValue(v: unknown, secrets: readonly string[]): unknown {
  if (typeof v === "string") return scrub(v, secrets);
  if (Array.isArray(v)) return v.map((x) => redactValue(x, secrets));
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        scrub(k, secrets),
        redactValue(x, secrets),
      ]),
    );
  return v;
}

/**
 * A skill's stdout as its result, with no secret left in it. The raw text is scrubbed first (non-JSON output
 * never gets back anyway: it is refused), then — because JSON escapes such as `\u0041` or `\"` can spell a
 * secret the raw text does not contain — every decoded string and key is scrubbed again. A result that still
 * contains a secret after that is refused, not returned.
 */
export function redactOutput(stdout: string, secrets: readonly string[]): SkillResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(scrub(stdout, secrets));
  } catch {
    return { ok: false, code: "skill_bad_output" };
  }
  if (!secrets.length) return { ok: true, output: parsed };
  const output = redactValue(parsed, secrets);
  // Last check on the decoded strings themselves (not their JSON form, which escapes quotes): a replacement can
  // recreate a secret from its surroundings (e.g. secret `redacted]"` next to the `[redacted]` marker).
  // Also the serialised form: number normalisation can produce a secret (`1.2345678e7` → `12345678`).
  const text = JSON.stringify(output);
  if (containsSecret(output, secrets) || secrets.some((v) => text.includes(v)))
    return { ok: false, code: "skill_bad_output" };
  return { ok: true, output };
}

/** True if any string value or object key, at any depth, still contains a secret. */
function containsSecret(v: unknown, secrets: readonly string[]): boolean {
  const stack: unknown[] = [v];
  while (stack.length) {
    const x = stack.pop();
    if (typeof x === "string" || typeof x === "number") {
      const t = String(x);
      if (secrets.some((s) => t.includes(s))) return true;
    } else if (Array.isArray(x)) {
      for (const item of x) stack.push(item); // (no spread: a huge array would overflow the call stack)
    } else if (x && typeof x === "object")
      for (const [k, val] of Object.entries(x)) {
        if (secrets.some((s) => k.includes(s))) return true;
        stack.push(val);
      }
  }
  return false;
}

/** Sources `sources_list` returns at most (the newest). */
const SOURCES_LIST_MAX = 100;

/** What the model is told per citation status (fixed words). */
const CITE_HINT: Record<string, string> = {
  verified: "The passage is in the stored page. Put the marker at the end of the sentence it supports.",
  snippet_not_found:
    "The passage is not in the stored page text. Copy a passage exactly from the page and cite again; otherwise the user sees this citation with a warning.",
  fetch_failed:
    "This source has no stored page text (a search result or an unreadable page). Read the page with web_fetch and cite that sourceId; otherwise the user sees this citation with a warning.",
  unknown_source:
    "Not a source of this conversation. Use a sourceId from web_fetch or sources_list; otherwise the user sees this citation with a warning.",
};

/**
 * Said with every page `web_fetch` read in a run that may call `cite` (#383): a number written without a citation is
 * shown with ⚠️. Fixed words — never the page's (no title, address, id or excerpt) — beside the page's
 * external-content block, never in it; at most 200 characters.
 */
export const FETCH_CITE_HINT =
  "To use this page as a source, call cite with its sourceId and a passage copied from it, then put only the marker cite returns at the sentence end. A [n] with no citation shows the user ⚠️.";

/** What the model is told per file citation status (#48, fixed words). */
const FILE_CITE_HINT: Record<string, string> = {
  verified:
    "The passage is in the file. Put the marker at the end of the sentence it supports; the user sees the file name and this place.",
  snippet_not_found:
    "The passage is not in the file's text. Copy a passage exactly from what file_read or file_search returned and cite again; otherwise the user sees this citation with a warning.",
  fetch_failed:
    "This file's text could not be read (see its extract status in file_list). Do not state its content as cited; otherwise the user sees this citation with a warning.",
  unknown_source:
    "Not a file of this conversation. Use a fileId from file_list; otherwise the user sees this citation with a warning.",
};

/** At most this many skill processes at once — in total and per run. Beyond that a call is refused at once. */
export type SkillConcurrency = { total: number; perRun: number };
export const DEFAULT_SKILL_CONCURRENCY: SkillConcurrency = { total: 4, perRun: 2 };

export type McpServiceOptions = {
  concurrency?: SkillConcurrency;
  /** Allow-list of skills offered as tools. Default: the bundled ones (app.ts adds the installed ones). */
  skills?: readonly BundledSkill[];
  /** Install state of each wrapped skill (for the admin's skill list). */
  installed?: Readonly<Record<string, InstallState>>;
  /** The python for python skills. Without it they are not offered. */
  python?: PythonRuntime | undefined;
  /** Secret values by env name (from `.env`), handed to the skills that declare them. Never logged. */
  secrets?: Readonly<Record<string, string>>;
  limits?: SkillLimits;
  /** Egress proxy per skill (tests). Default: an `EgressService` for the skill's hosts. */
  egress?: (allow: readonly string[]) => Pick<EgressService, "endpoint" | "close">;
  runSkill?: SkillRunner;
  /**
   * Skills answered by a runner of their own, by name (#362: the FakeRuntime mode's scripted place search, no python
   * and no network) — every other skill keeps the runner it would have had.
   */
  fixtureSkills?: { names: ReadonlySet<string>; run: SkillRunner };
  /** The place lists of running answers (#362). Default: one of its own — the run manager must be given the same. */
  places?: PlaceLists;
  now?: () => Date;
  timeZone?: string;
  /** Structured log (#46): one `skill.finished` per call — tool name, outcome code, duration, IDs. No content. */
  log?: EventLogger;
  /** Web search and fetch (#50). Without it the web tools are not offered (tests without a database). */
  web?: WebOptions;
  /** Artifact storage (#27). Without it the artifact tools are not offered. */
  artifacts?: ArtifactStore;
  /** Document generation (#49). Without it `doc_create` is not offered. */
  docs?: DocGenService;
  /**
   * `python_run` (#47). Without it the tool is not offered. Per user: the `python-scratchpad` skill permission.
   */
  scratchpad?: PythonScratchpad;
  /** `audio_transcribe` (#173). Without it the tool is not offered. Per user: the `audio-transcription` skill. */
  audio?: AudioTranscriber;
  /** `youtube_audio_fetch` (#191). Without it the tool is not offered. Per user: the `youtube-audio-download` skill. */
  youtube?: YoutubeAudioFetcher;
  /**
   * `image_generate` / `speech_generate` (#238 stage 2). Without it they are not offered. Offered per kind while the
   * admin has it on with a model and a key is there — to every active account (youth accounts too: their requests
   * ask for the strictest moderation), never in a run with a skill scope (a scheduled run, #56: nobody asked there).
   */
  media?: MediaGenerator;
  /**
   * File tools (#48): the run's conversation's uploads, read through their extraction. `citations` adds
   * `file_cite`. Without it the file tools are not offered.
   */
  files?: { tools: FileTools; citations?: CitationStore };
  /** Finance tools (#30). Without it they are not offered. Per user: the owning skill's permission. */
  finance?: FinanceOptions;
  /** Schedule proposals (#55): `schedule_create` stores what it proposes. Without it the tool is not offered. */
  scheduleProposals?: ScheduleProposalStore;
  /**
   * 대화 중 기억해줘 (#145): `memory_list` and `memory_propose`. Without it they are not offered; with it, only in the
   * user's own non-schedule conversations and never in a run with a skill scope (a scheduled run, #56).
   */
  memory?: MemoryProposals;
  /** The server allow-list switches (#35). Without it every skill is on. */
  switches?: SkillSwitches;
  /** Recent errors (#46): failed skill calls are recorded (tool name and code only) for the admin screen. */
  errors?: ErrorLog;
  /**
   * 회의록 모드 (#273 stage ③): `meeting_transcript`, read late (the meeting service is made after this one). Offered
   * only in a run of its owner's own meeting conversation (`readableBy`), never with a skill scope or to a token that
   * may not call it.
   */
  meetings?: () => MeetingTranscriptReader | undefined;
};

/** What `meeting_transcript` needs of the meeting service (meetings/service.ts). */
export type MeetingTranscriptReader = {
  readableBy(r: { userId: string; conversationId: string; skills?: readonly string[] | undefined }): boolean;
  readTool(
    r: { userId: string; conversationId: string; skills?: readonly string[] | undefined },
    input: Record<string, unknown>,
  ): { ok: true; output: unknown; count: number } | { ok: false; code: string };
  /** `meeting_speaker_names` (#660): only the meeting's current minutes run's. */
  nameTool(
    r: { userId: string; conversationId: string; skills?: readonly string[] | undefined; runId: string },
    input: Record<string, unknown>,
  ): { ok: true; output: unknown; count: number } | { ok: false; code: string };
};

export type WebOptions = {
  sources: SourceStore;
  /** Citations (#25): with it, `cite` is offered (checked against `sources`). */
  citations?: CitationStore;
  /** Search providers to try in order (`WEB_SEARCH_PROVIDERS`); default google, duckduckgo, then google-news. */
  providers?: readonly SearchProviderName[];
  /** A PDF page's text (#234, `web/pdf.ts`): the document extractor. Without it `web_fetch` refuses PDFs. */
  pdf?: PdfReader;
  /** Tests: the worker (in-process), the page proxy, and ready-made providers instead of `providers`. */
  worker?: WebWorker;
  fetchProxy?: Proxy;
  searchProviders?: readonly SearchProvider[];
  /**
   * 답변 안 출처 이미지 (#307): `web_image_attach` and the candidates it uses (web/images.ts). Without it (or without a
   * decoder here) the tool is not offered and no picture address is kept.
   */
  images?: {
    db: Db;
    files: () => FileStore | undefined;
    decoder: () => ImageDecoder | undefined;
    /** The clock of the decoder's lookup and checks (tests: when its cached lookup expires). Default `Date.now`. */
    now?: () => number;
  };
};

/**
 * `web_search` providers when `WEB_SEARCH_PROVIDERS` is not set (#171): Google through Serper first (skipped unless
 * search-google is installed and SERPER_API_KEY is set), then DuckDuckGo, then Google News RSS.
 */
export const DEFAULT_SEARCH_PROVIDERS: readonly SearchProviderName[] = [
  "google",
  "duckduckgo",
  "google-news",
];

/** A skill in the admin's list (FR-10.3): the PRD §7 catalogue plus where each one stands on this server. */
export type SkillStatus =
  | Exclude<CatalogueStatus, "implemented" | "tools">
  | "available"
  | "not_installed"
  | "broken"
  | "needs_python"
  // python_run (#47 round 2): off by default, or the dedicated account is missing / its self-check failed.
  | "disabled"
  | "needs_account"
  // audio_transcribe (#173): no ffmpeg, or not macOS.
  | "needs_ffmpeg"
  | "unavailable";
export type SkillOverview = {
  name: string;
  tool: string;
  finance: boolean;
  status: SkillStatus;
  issue?: string;
  /** On the server allow-list (#35). */
  enabled: boolean;
};

/**
 * Our MCP server inside the Agent Lee server process (PRD D7, #43). It listens on a loopback port of its own —
 * never on the public :3000 app — and starts on first use, so tests and runs without tools open no port.
 * Every request is authenticated with a run-scoped token (`McpTokens`), every tool result is dropped when the run
 * ended meanwhile, and each user sees and can call only the skills they are allowed (#21, FR-1.6).
 */
export class McpService {
  private running: Promise<RunningMcpServer> | undefined;
  private closed = false;
  /** Offered skills: allow-listed, installed intact, and runnable here (python skills need python). */
  private readonly skills: readonly BundledSkill[];
  private active = 0;
  private readonly activeByRun = new Map<string, number>();
  private readonly proxies = new Map<string, Pick<EgressService, "endpoint" | "close">>();
  /** Runs whose answered tool calls are being recorded (connection tests, #17). */
  private readonly watched = new Map<string, Set<string>>();
  private readonly runner: SkillRunner;
  /** The places of running answers (#362, #429): kept here, the chosen ones put into the answers by the run manager. */
  readonly placeLists: PlaceLists;
  /** Web search and fetch (#50), when configured. */
  readonly web: WebService | undefined;
  /** 답변 안 출처 이미지 (#307), when configured with the web tools. */
  readonly webImages: WebImages | undefined;
  /** The server's own tools (web, artifacts): every active user has them. */
  private readonly tools: readonly ServerToolInfo[];
  /** Finance tools (#30), when configured: each user gets those of the finance skills they may use. */
  readonly finance: FinanceService | undefined;
  private readonly financeTools: readonly FinanceToolInfo[];
  /** `finance_chart` (#31): offered to a user who may use one of their finance skills. */
  private readonly composedTools: readonly FinanceComposedToolInfo[];
  /** `python_run` (#47), when configured: offered to a user who may use `python-scratchpad`. */
  private readonly pythonTools: readonly PythonToolInfo[];
  /** Whether the tool is usable now (PYTHON_RUN on, interpreter, packages, account, self-check — gated state). */
  private readonly pythonAvailable: () => boolean;
  /** `audio_transcribe` (#173), when configured: offered to a user who may use `audio-transcription`. */
  private readonly audioTools: readonly AudioToolInfo[];
  /** `youtube_audio_fetch` (#191), when configured: offered to a user who may use `youtube-audio-download`. */
  private readonly youtubeTools: readonly YoutubeToolInfo[];
  /** `image_generate` / `speech_generate` (#238), when configured. */
  private readonly mediaTools: readonly MediaToolInfo[];

  constructor(
    private readonly tokens: McpTokens,
    private readonly users: Pick<UserStore, "byId">,
    private readonly opts: McpServiceOptions = {},
  ) {
    this.skills = (opts.skills ?? BUNDLED_SKILLS).filter((s) => s.kind !== "python" || opts.python);
    const runner =
      opts.runSkill ??
      sandboxedSkillRunner({
        ...(opts.limits ? { limits: opts.limits } : {}),
        python: opts.python,
        secrets: opts.secrets,
        proxy: (s) => this.proxyFor(s.name, s.hosts),
      });
    const fixtures = opts.fixtureSkills;
    this.runner = fixtures
      ? (skill, input, scope) =>
          fixtures.names.has(skill.name) ? fixtures.run(skill, input, scope) : runner(skill, input, scope)
      : runner;
    this.placeLists = opts.places ?? new PlaceLists();
    this.web = opts.web ? this.buildWeb(opts.web) : undefined;
    const images = opts.web?.images;
    this.webImages =
      this.web && images
        ? new WebImages({
            db: images.db,
            files: images.files,
            web: () => this.web,
            decoder: images.decoder,
            ...(images.now ? { now: images.now } : {}),
            users: this.users,
            alive: (scope) => this.tokens.hasRun(scope.runId),
            onStop: (scope, fn) => this.tokens.onRevoke(scope.runId, fn),
          })
        : undefined;
    this.tools = [
      ...(this.web
        ? [
            ...(this.web.canSearch ? [WEB_SEARCH_TOOL] : []),
            WEB_FETCH_TOOL,
            WEB_FIND_TOOL,
            SOURCES_LIST_TOOL,
            ...(opts.web?.citations ? [CITE_TOOL] : []),
          ]
        : []),
      ...(opts.artifacts ? ARTIFACT_TOOLS : []),
      ...(opts.scheduleProposals ? [SCHEDULE_CREATE_TOOL] : []),
      ...(opts.memory ? MEMORY_TOOLS : []),
      ...(opts.docs ? DOC_TOOLS : []),
      ...(opts.files
        ? FILE_TOOLS.filter((t) => t.name !== FILE_CITE_TOOL.name || opts.files?.citations)
        : []),
    ];
    this.finance = opts.finance
      ? new FinanceService(
          opts.finance.worker ?? sandboxedWorker(),
          // One proxy per tool, reaching exactly its hosts (docs/decisions/isolation.md "금융 도구 (#30)").
          (t) => this.proxyFor(`finance:${t.name}`, t.hosts),
          opts.finance,
        )
      : undefined;
    this.financeTools = this.finance ? FINANCE_TOOLS : [];
    this.pythonTools = opts.scratchpad ? PYTHON_TOOLS : [];
    // Whether python_run is offered right now (gated state); cheap, re-checked at each tool list and call.
    this.pythonAvailable = () => this.opts.scratchpad?.state() === "available";
    this.audioTools = opts.audio ? AUDIO_TOOLS : [];
    this.youtubeTools = opts.youtube ? YOUTUBE_TOOLS : [];
    this.mediaTools = opts.media ? MEDIA_TOOLS : [];
    this.composedTools = this.finance && opts.artifacts ? [FINANCE_CHART_TOOL] : [];
    // Our tool names are fixed in code: they may be logged (#46).
    registerToolNames(this.toolNames());
  }

  /**
   * Search providers in the configured order. `google` runs the installed search-google skill (Serper, #171) —
   * only when its key is configured, and per call only for a user who may use that skill (server switch, their
   * permissions, the run's skill scope) and while the run has calls left (`maxCallsPerRun`); otherwise it is
   * skipped and the next provider answers. `google-news` runs the installed google-news-search-skill (news only;
   * leads, not evidence); `duckduckgo` reads its HTML results page through a proxy for that host only.
   */
  private buildWeb(o: WebOptions): WebService {
    const worker = o.worker ?? sandboxedWorker();
    // As a web_search provider the skill runs as it does as a tool: arguments checked, redirects refused
    // (`skillPolicy`, #113 review round 3, #129). A refused redirect is a failed search (`web_search_unavailable`):
    // the next provider is tried.
    const news = this.skills.find((s) => s.name === GOOGLE_NEWS_SKILL.name);
    const google = this.skills.find((s) => s.name === SEARCH_GOOGLE_SKILL.name);
    const googleKey = !!google && google.secrets.every((s) => !!this.opts.secrets?.[s.env]);
    const providers =
      o.searchProviders ??
      (o.providers ?? DEFAULT_SEARCH_PROVIDERS).flatMap((name): SearchProvider[] => {
        if (name === "google" && google && googleKey)
          return [
            {
              name: "google",
              search: async (query, max, scope) => {
                if (!this.mayUse(scope, google.name) || !this.takeCall(scope.runId, google))
                  return { ok: false, code: "web_search_unavailable" };
                const r = await this.runner(
                  google,
                  { query, type: "search", num: Math.min(Math.max(max, 1), 10) },
                  scope,
                );
                // A request the send gate refused (#129): no other provider gets this query either.
                if (!r.ok && r.code === SKILL_SECRET_BLOCKED)
                  return { ok: false, code: "web_secret_blocked" };
                if (!r.ok) return { ok: false, code: "web_search_unavailable" };
                return { ok: true, hits: (google.searchHits?.(r.output) ?? []).map((h) => h.hit) };
              },
            },
          ];
        if (name === "duckduckgo") {
          const proxy = {
            endpoint: () => this.proxyFor("web:duckduckgo", DUCKDUCKGO_HOSTS),
            close: async () => {},
          };
          return [duckDuckGoProvider(worker, proxy)];
        }
        if (name === "google-news" && news)
          return [
            {
              name: "google-news",
              search: async (query, max, scope) => {
                const r = await this.runner(
                  news,
                  { query, maxResults: max, lookbackDays: 30, sort: "relevance" },
                  scope,
                );
                if (!r.ok) return { ok: false, code: "web_search_unavailable" };
                const out = r.output as { ok?: unknown };
                if (out?.ok === false) return { ok: false, code: "web_search_unavailable" };
                return { ok: true, hits: (news.searchHits?.(r.output) ?? []).map((h) => h.hit) };
              },
            },
          ];
        return [];
      });
    return new WebService({
      sources: o.sources,
      providers,
      worker,
      // A call still in flight when its run was stopped (its token revoked) stores no source and answers nothing.
      alive: (scope) => !this.tokens.wasRevoked(scope.runId),
      onStop: (scope, fn) => this.tokens.onRevoke(scope.runId, fn),
      ...(o.fetchProxy ? { fetchProxy: o.fetchProxy } : {}),
      ...(o.pdf ? { pdf: o.pdf } : {}),
      // A page's representative picture (#307): a candidate of the run, when it may add pictures.
      pageImage: (scope, c) =>
        this.webImages?.pageImage(scope, { url: c.url, rawUrl: c.rawUrl, pageUrl: c.pageUrl }),
      pinnedPageImage: (scope, pageUrl) => this.webImages?.pinnedPage(scope, pageUrl),
    });
  }

  /** Every tool this server offers (without the `mcp__agentlee__` prefix) — for log registration. */
  toolNames(): string[] {
    return toolNames({
      skills: this.skills,
      tools: [
        ...this.tools,
        ...(this.webImages ? [WEB_IMAGE_ATTACH_TOOL] : []),
        ...(this.opts.meetings ? MEETING_TOOLS : []),
        ...this.pythonTools,
        ...this.audioTools,
        ...this.youtubeTools,
        ...this.mediaTools,
        ...this.financeTools,
        ...this.composedTools,
      ],
    });
  }

  /**
   * The tools one user's run gets: echo_time, the web and artifact tools, the finance tools and the skills that
   * user may use (FR-1.6).
   */
  toolNamesFor(userId: string, skills?: readonly string[], conversationId?: string): string[] {
    const scope = skills ? { skills } : undefined;
    return toolNames({
      skills: this.skillsFor(userId, scope),
      tools: [
        ...this.toolsFor(userId, scope),
        // The meeting's own tool (#273 stage ③): only in its owner's meeting conversation.
        ...(conversationId ? this.meetingToolsFor(userId, { conversationId, skills }) : []),
      ],
    });
  }

  /**
   * `meeting_transcript` for this run (review R4): the reader may read the meeting (`readableBy`) and, with a run's
   * token, the token may call it — asked without taking a call (a 깊이 조사 step's or a scheduled run's token is not
   * listed it). A read that fails here leaves only this tool out.
   */
  private meetingToolsFor(
    userId: string,
    scope: { conversationId: string; skills?: readonly string[] | undefined; runId?: string },
  ): ServerToolInfo[] {
    const m = this.opts.meetings?.();
    if (!m) return [];
    try {
      if (!m.readableBy({ userId, conversationId: scope.conversationId, skills: scope.skills })) return [];
    } catch {
      return [];
    }
    if (scope.runId !== undefined && !this.tokens.permits(scope.runId, MEETING_TRANSCRIPT_TOOL.name))
      return [];
    return [...MEETING_TOOLS];
  }

  /**
   * Whether the memory tools (#145) are for this run: never with a skill scope (a scheduled run, spec §2), and — when
   * the conversation is known — only in the user's own conversation that is not a schedule's.
   */
  private memoryFor(scope?: Partial<Pick<ToolScope, "userId" | "conversationId" | "skills">>): boolean {
    if (!this.opts.memory || scope?.skills) return false;
    if (scope?.userId && scope.conversationId)
      return this.opts.memory.allowedIn({ userId: scope.userId, conversationId: scope.conversationId });
    return true;
  }

  /** Runs that called a tool reading outside content (web, files, skills…) — `memory_propose` then never auto-applies. */
  private readonly externalRuns = new Map<string, number>();
  private markExternal(runId: string): void {
    const t = Date.now();
    this.externalRuns.set(runId, t);
    // Bounded: entries older than a run can live (the token's lifetime) go.
    if (this.externalRuns.size > 500)
      for (const [id, at] of this.externalRuns) if (t - at > 6 * 3600_000) this.externalRuns.delete(id);
  }

  /** Calls of capped skills per run (`maxCallsPerRun`, #171): `<runId>\n<skill>` → count and last call time. */
  private readonly callsByRun = new Map<string, { n: number; at: number }>();
  /** Takes one call of a capped skill for this run; false when the run has none left (nothing is counted then). */
  private takeCall(runId: string, skill: Pick<BundledSkill, "name" | "maxCallsPerRun">): boolean {
    if (skill.maxCallsPerRun === undefined) return true;
    const key = `${runId}\n${skill.name}`;
    const t = Date.now();
    const used = this.callsByRun.get(key)?.n ?? 0;
    if (used >= skill.maxCallsPerRun) return false;
    this.callsByRun.set(key, { n: used + 1, at: t });
    // Bounded like `externalRuns`: entries older than a run can live (the token's lifetime) go.
    if (this.callsByRun.size > 500)
      for (const [k, v] of this.callsByRun) if (t - v.at > 6 * 3600_000) this.callsByRun.delete(k);
    return true;
  }

  /**
   * Whether a call of this run may use `skill` (#56): the user may (`allows`), and the run's skill scope — a
   * schedule's selection — names it (no scope: any). Checked for the tool list and again at every call.
   */
  private mayUse(scope: Pick<ToolScope, "userId" | "skills">, skill: string): boolean {
    return this.allows(scope.userId, skill) && (!scope.skills || scope.skills.includes(skill));
  }

  private mayUseAny(scope: Pick<ToolScope, "userId" | "skills">, skills: readonly string[]): boolean {
    return skills.some((s) => this.mayUse(scope, s));
  }

  /**
   * Whether this user may use this skill now: active, and the skill always on, or on the server allow-list (#35)
   * and allowed by their permissions (`skillPermitted`: youth accounts without finance under "all").
   */
  allows(userId: string, skill: string): boolean {
    const u = this.users.byId(userId);
    if (!u?.active) return false;
    if (ALWAYS_ON_SKILLS.has(skill)) return true;
    if (this.opts.switches && !this.opts.switches.enabled(skill)) return false;
    return skillPermitted(u, skill);
  }

  /** Turns a catalogue skill on or off on the server allow-list (#35); applies from the next tool list / call. */
  setServerEnabled(skill: string, enabled: boolean): void {
    this.opts.switches?.set(skill, enabled);
  }

  /** The server allow-list switch of a skill (#35). */
  serverEnabled(skill: string): boolean {
    return ALWAYS_ON_SKILLS.has(skill) || (this.opts.switches?.enabled(skill) ?? true);
  }

  private toolsFor(
    userId: string,
    scope?: Partial<Pick<ToolScope, "skills" | "conversationId">>,
  ): ServerToolInfo[] {
    const s = { userId, skills: scope?.skills };
    const memory = this.memoryFor({ userId, ...scope });
    return [
      ...this.tools.filter((t) => memory || !MEMORY_TOOLS.includes(t)),
      // 답변 안 출처 이미지 (#307): a decoder here, an active non-youth account, no skill scope.
      ...(this.pictureTool(s) ? [WEB_IMAGE_ATTACH_TOOL] : []),
      ...(this.pythonAvailable() ? this.pythonTools.filter((t) => this.mayUse(s, t.skill)) : []),
      ...(this.opts.audio?.state() === "available"
        ? this.audioTools.filter((t) => this.mayUse(s, t.skill))
        : []),
      ...(this.opts.youtube?.state() === "available"
        ? this.youtubeTools.filter((t) => this.mayUse(s, t.skill))
        : []),
      ...this.mediaTools.filter((t) => this.mayGenerate(s, t)),
      ...this.financeTools.filter((t) => this.mayUse(s, t.skill)),
      ...this.composedTools.filter((t) => this.mayUseAny(s, t.skills)),
    ];
  }

  /**
   * Whether this run may use a media tool now (#238): an active user, no skill scope (a scheduled run), and the kind
   * on with a model and a key. Checked for the tool list and again at every call.
   */
  private mayGenerate(scope: Pick<ToolScope, "userId" | "skills">, tool: MediaToolInfo): boolean {
    return (
      !!this.opts.media &&
      !scope.skills &&
      !!this.users.byId(scope.userId)?.active &&
      this.opts.media.offered(tool.kind)
    );
  }

  /** Whether a run of this user would have `speech_generate` now (#478, the artifact page): the tool list's own rule. */
  offersSpeech(userId: string): boolean {
    return this.mediaTools.some(
      (t) => t.kind === "speech" && this.mayGenerate({ userId, skills: undefined }, t),
    );
  }

  /**
   * `speech_generate` called while the tool list leaves it out (#478 C6): switched off since the run was given its list.
   * A run that could have had it gets one fixed failure, whatever the reason (off, no model, no key); any other (a
   * schedule's, a 깊이 조사 step's without it) is told nothing — not found, as for every other tool.
   */
  private speechWithdrawn(name: string, scope: ToolScope): Extract<SkillResult, { ok: false }> | undefined {
    if (!this.mediaTools.some((t) => t.kind === "speech" && t.name === name)) return undefined;
    if (scope.skills || !this.users.byId(scope.userId)?.active) return undefined;
    if (!this.tokens.permits(scope.runId, name)) return undefined;
    return speechFailure({ ok: false, code: "media_disabled", hint: MEDIA_TOOL_HINTS.media_disabled! });
  }

  /** Whether this user may use at least one of these skills now (`allows`). */
  allowsAny(userId: string, skills: readonly string[]): boolean {
    return skills.some((s) => this.allows(userId, s));
  }

  /** Whether a run of this scope has `web_image_attach` (#307): its tool list and its skills' descriptions follow it. */
  private pictureTool(scope: Pick<ToolScope, "userId" | "skills">): boolean {
    return !!this.webImages?.offered(scope);
  }

  /**
   * The skills one run may use, as it is shown them: a skill's `pictureDescription` in a run that has
   * `web_image_attach` (#328 C3 f: search-google then also says what to do when a wanted picture could not be added).
   * `tools`: the host tools the same MCP list registered — then that list's own decision is read, never made again
   * (#328 review r2: the decoder's cached lookup may expire between the two, and the pair would disagree).
   */
  private skillsFor(
    userId: string,
    scope?: Pick<ToolScope, "skills">,
    tools?: readonly ServerToolInfo[],
  ): BundledSkill[] {
    const s = { userId, skills: scope?.skills };
    const allowed = this.skills.filter((k) => this.mayUse(s, k.name));
    if (!allowed.some((k) => k.pictureDescription)) return allowed;
    const pictures = tools ? tools.some((t) => t.name === WEB_IMAGE_ATTACH_TOOL.name) : this.pictureTool(s);
    if (!pictures) return allowed;
    return allowed.map((k) => (k.pictureDescription ? { ...k, description: k.pictureDescription } : k));
  }

  /** The PRD §7 catalogue with each skill's state here (the admin screen is #35). */
  overview(): SkillOverview[] {
    const offered = new Set(this.skills.map((s) => s.name));
    return SKILL_CATALOGUE.map((e) => {
      let status: SkillStatus;
      if (this.finance && FINANCE_TOOLS.some((t) => t.skill === e.name)) status = "available";
      else if (e.name === PYTHON_SKILL && this.opts.scratchpad) {
        const st = this.opts.scratchpad.state();
        status = st === "available" ? "available" : st;
      } else if (e.name === AUDIO_SKILL && this.opts.audio) status = this.opts.audio.state();
      else if (e.name === YOUTUBE_SKILL && this.opts.youtube) status = this.opts.youtube.state();
      else if (e.status === "tools") status = "planned";
      else if (e.status === "implemented") {
        const st = this.opts.installed?.[e.name] ?? "not_installed";
        status = offered.has(e.name) ? "available" : st === "installed" ? "needs_python" : st;
      } else status = e.status;
      return {
        name: e.name,
        tool: skillToolName(e.name),
        finance: e.finance,
        status,
        ...(e.issue ? { issue: e.issue } : {}),
        enabled: this.serverEnabled(e.name),
      };
    });
  }

  /** One egress proxy per key (a skill, or a search provider), reaching only its own hosts. */
  private proxyFor(key: string, hosts: readonly string[]) {
    let p = this.proxies.get(key);
    if (!p) {
      p = (this.opts.egress ?? ((allow) => new EgressService({ allow })))(hosts);
      this.proxies.set(key, p);
    }
    return p.endpoint();
  }

  private host(): McpHost {
    const runSkill = this.runner;
    const toolByName = new Map(this.tools.map((t) => [t.name, t]));
    const financeByName = new Map(this.financeTools.map((t) => [t.name, t]));
    const composedByName = new Map(this.composedTools.map((t) => [t.name, t]));
    const byName = new Map(this.skills.map((s) => [s.name, s]));
    const now = () => Date.now();
    return {
      authenticate: (token) => {
        const s = this.tokens.verify(token);
        if (!s || !this.users.byId(s.userId)?.active) return undefined;
        return {
          userId: s.userId,
          conversationId: s.conversationId,
          runId: s.runId,
          ...(s.skills ? { skills: s.skills } : {}),
        };
      },
      userName: (id) => {
        const u = this.users.byId(id);
        return u?.active ? u.name : undefined;
      },
      // #297: every result as the JSON text the model gets — success, error, hint and `echo_time` alike; an error's code
      // never masked. One refused: the one refusal (PR #346 r5), as every fixed body here (`fixedText`).
      finalize: (value, isError) => toolResultFinal(value, { isError }),
      blocked: () => blockedResult(),
      fixedText: (text) => fixedText(text),
      skills: this.skills,
      skillsFor: (userId, scope, tools) => this.skillsFor(userId, scope, tools),
      runSkill: async (name, input, scope) => {
        // A 깊이 조사 step's own limits (#211): its tools only, its call budget — refused before anything runs.
        const limited = this.tokens.take(scope.runId, name);
        if (limited)
          return { ok: false, code: limited === "tool_quota" ? "skill_quota" : "skill_not_allowed" };
        this.markExternal(scope.runId);
        const t0 = now();
        const r = await this.call(byName.get(name), input, scope, runSkill);
        // The guard's refusal is told to the model as an ordinary failure (no oracle for which value is a secret,
        // #113 round 1); the log and the admin's error list keep why.
        // What the model gets, masked once more right before it goes — after the image results were reshaped from
        // their fields (#307 review: a normalized link may spell a registered value).
        const shown: SkillResult =
          !r.ok && r.code === SKILL_SECRET_BLOCKED
            ? { ok: false, code: "skill_failed" }
            : r.ok
              ? { ok: true, output: scrubKnownDeep(r.output, { tail: false }) }
              : r;
        logEvent(this.opts.log, r.ok ? "info" : "warn", "skill.finished", {
          userId: scope.userId,
          conversationId: scope.conversationId,
          runId: scope.runId,
          tool: skillToolName(name),
          status: r.ok ? "ok" : "error",
          durationMs: now() - t0,
          ...(r.ok ? {} : { skillCode: r.code }),
        });
        // The admin's "스킬 실행 실패" list (FR-10.4): tool name and code only.
        if (!r.ok)
          this.opts.errors?.record({
            source: "tool",
            code: r.code,
            category: "tool",
            tool: skillToolName(name),
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
          });
        return shown;
      },
      // A 깊이 조사 step's own limits (#211) for the tools the MCP package answers itself (`echo_time`).
      mayCall: (tool, scope) => !this.tokens.take(scope.runId, tool),
      onToolCall: (tool, scope, ok) => {
        if (ok) this.watched.get(scope.runId)?.add(tool);
      },
      tools: [
        ...this.tools,
        ...(this.webImages ? [WEB_IMAGE_ATTACH_TOOL] : []),
        ...this.pythonTools,
        ...this.audioTools,
        ...this.youtubeTools,
        ...this.mediaTools,
        ...this.financeTools,
        ...this.composedTools,
        ...(this.opts.meetings ? MEETING_TOOLS : []),
      ],
      toolsFor: (userId, scope) => [
        ...this.toolsFor(userId, scope),
        ...(scope ? this.meetingToolsFor(userId, scope) : []),
      ],
      unlisted: (name, scope) => this.speechWithdrawn(name, scope),
      runTool: async (name, input, scope) => {
        const t0 = now();
        // A 깊이 조사 step's own limits (#211): its tools only, its call budget — refused before anything runs.
        const limited = this.tokens.take(scope.runId, name);
        if (limited)
          return { ok: false, code: limited === "tool_quota" ? "skill_quota" : "skill_not_allowed" };
        if (name === MEMORY_LIST_TOOL.name || name === MEMORY_PROPOSE_TOOL.name) {
          const r = this.callMemoryTool(name, input, scope);
          logEvent(this.opts.log, r.ok ? "info" : "warn", "memory.proposed", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            memoryCode: r.ok ? "memory_ok" : r.code,
          });
          return r;
        }
        // Anything else may bring outside content into the run (web pages, files, tool output).
        this.markExternal(scope.runId);
        if (name === MEETING_TRANSCRIPT_TOOL.name || name === MEETING_NAMES_TOOL.name) {
          const names = name === MEETING_NAMES_TOOL.name;
          // The run's own meeting only (its token's conversation), checked again at the call (review R4, R6).
          const m = this.opts.meetings?.();
          const reader = { userId: scope.userId, conversationId: scope.conversationId, skills: scope.skills };
          const r = !m
            ? ({ ok: false, code: "meeting_not_available" } as const)
            : names
              ? m.nameTool({ ...reader, runId: scope.runId }, input)
              : m.readTool(reader, input);
          logEvent(
            this.opts.log,
            r.ok ? "info" : "warn",
            names ? "meeting.names" : "meeting.transcript_read",
            {
              userId: scope.userId,
              conversationId: scope.conversationId,
              runId: scope.runId,
              tool: name,
              status: r.ok ? "ok" : "error",
              durationMs: now() - t0,
              // How many lines, matches or names; never the query, a word, a name or a cursor.
              ...(r.ok ? { count: r.count } : { meetingCode: r.code }),
            },
          );
          return r.ok ? { ok: true, output: r.output } : { ok: false, code: r.code };
        }
        const composed = composedByName.get(name);
        if (composed) {
          const r = await this.callFinanceChart(input, scope);
          logEvent(this.opts.log, r.ok ? "info" : "warn", "finance.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            ...(r.ok ? {} : { financeCode: r.code }),
          });
          // The user's own stop is no failure for the admin's list (#402).
          if (!r.ok && !this.tokens.wasRevoked(scope.runId))
            this.opts.errors?.record({
              source: "tool",
              code: r.code,
              category: "tool",
              tool: name,
              userId: scope.userId,
              conversationId: scope.conversationId,
              runId: scope.runId,
            });
          return r;
        }
        const fin = financeByName.get(name);
        if (fin) {
          const r = await this.callFinanceTool(fin, input, scope);
          logEvent(this.opts.log, r.ok ? "info" : "warn", "finance.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            ...(r.ok ? {} : { financeCode: r.code }),
          });
          // Finance tools are skills too (PRD §7): their failures join the admin's skill failure list, by tool name
          // and fixed `finance_*` code only.
          if (!r.ok)
            this.opts.errors?.record({
              source: "tool",
              code: r.code,
              category: "tool",
              tool: name,
              userId: scope.userId,
              conversationId: scope.conversationId,
              runId: scope.runId,
            });
          return r;
        }
        if (name === CITE_TOOL.name || name === SOURCES_LIST_TOOL.name || name === WEB_FIND_TOOL.name) {
          const r = this.callCitationTool(toolByName.get(name), input, scope);
          const status = r.ok ? (r.output as { status?: unknown }).status : undefined;
          logEvent(this.opts.log, r.ok ? "info" : "warn", "citation.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            // The fixed outcome only: never the source id, the snippet or the page text.
            ...(r.ok ? (typeof status === "string" ? { citeCode: status } : {}) : { citeCode: r.code }),
          });
          return r;
        }
        if (name === SCHEDULE_CREATE_TOOL.name) {
          const r = this.callScheduleTool(input, scope);
          logEvent(this.opts.log, r.ok ? "info" : "warn", "schedule.proposed", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            ...(r.ok ? {} : { scheduleCode: r.code }),
          });
          return r;
        }
        if (FILE_TOOLS.some((t) => t.name === name)) {
          const r = await this.callFileTool(toolByName.get(name), input, scope);
          const status = r.ok ? (r.output as { status?: unknown }).status : undefined;
          logEvent(this.opts.log, r.ok ? "info" : "warn", "file.tool_finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            // The fixed outcome only: never the file id, the query, the snippet or the text.
            ...(r.ok
              ? typeof status === "string"
                ? { fileToolCode: status }
                : {}
              : { fileToolCode: r.code }),
          });
          return r;
        }
        if (ARTIFACT_TOOLS.some((t) => t.name === name)) {
          const r = this.callArtifactTool(toolByName.get(name), input, scope);
          logEvent(this.opts.log, r.ok ? "info" : "warn", "artifact.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            ...(r.ok ? {} : { artifactCode: r.code }),
          });
          return r;
        }
        if (name === PYTHON_RUN_TOOL.name) {
          const r = await this.callPythonTool(input, scope);
          const status = r.ok ? (r.output as { status?: unknown }).status : undefined;
          logEvent(this.opts.log, r.ok ? "info" : "warn", "python.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            // The fixed outcome only: never the code, its output, the file ids or names.
            pythonCode: r.ok ? (status === "ok" ? "python_ok" : "python_error") : r.code,
          });
          if (!r.ok)
            this.opts.errors?.record({
              source: "tool",
              code: r.code,
              category: "tool",
              tool: name,
              userId: scope.userId,
              conversationId: scope.conversationId,
              runId: scope.runId,
            });
          return r;
        }
        if (name === AUDIO_TRANSCRIBE_TOOL.name) {
          const r = await this.callAudioTool(input, scope);
          const out = r.ok ? (r.output as { stt?: unknown; diarization?: unknown }) : undefined;
          logEvent(this.opts.log, r.ok ? "info" : "warn", "audio.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            // Fixed values only: never the file, its name, the words or the speakers.
            audioCode: r.ok ? "audio_ok" : r.code,
            ...(out && typeof out.stt === "string" ? { audioStt: out.stt } : {}),
            ...(out && typeof out.diarization === "string" ? { audioDiarization: out.diarization } : {}),
          });
          if (!r.ok)
            this.opts.errors?.record({
              source: "tool",
              code: r.code,
              category: "tool",
              tool: name,
              userId: scope.userId,
              conversationId: scope.conversationId,
              runId: scope.runId,
            });
          return r;
        }
        if (name === YOUTUBE_AUDIO_TOOL.name) {
          const r = await this.callYoutubeTool(input, scope);
          // The guard's refusal is told to the model as an ordinary failure; the log and the error list keep why.
          const shown: SkillResult =
            !r.ok && r.code === "youtube_secret_blocked" ? { ok: false, code: "youtube_failed" } : r;
          logEvent(this.opts.log, r.ok ? "info" : "warn", "youtube.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            // A fixed code only: never the address, the video id, the title or the file.
            youtubeCode: r.ok ? "youtube_ok" : r.code,
          });
          if (!r.ok)
            this.opts.errors?.record({
              source: "tool",
              code: r.code,
              category: "tool",
              tool: name,
              userId: scope.userId,
              conversationId: scope.conversationId,
              runId: scope.runId,
            });
          return shown;
        }
        const mediaTool = this.mediaTools.find((t) => t.name === name);
        if (mediaTool) {
          const speech = mediaTool.kind === "speech";
          const r = await this.callMediaTool(mediaTool, input, scope).catch((e: unknown): SkillResult => {
            // Unexpected: a speech call may have been paid — told like any failed one (#478).
            if (speech) return { ok: false, code: "media_failed" };
            throw e;
          });
          // The guard's refusal is told to the model as an ordinary failure; the log and the error list keep why.
          const shown: SkillResult =
            !r.ok && r.code === "media_secret_blocked" ? { ok: false, code: "media_failed" } : r;
          logEvent(this.opts.log, r.ok ? "info" : "warn", "media.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            // A fixed code only: never the prompt, the text, the voice or the file.
            mediaCode: r.ok ? "media_ok" : r.code,
          });
          if (!r.ok)
            this.opts.errors?.record({
              source: "tool",
              code: r.code,
              category: "tool",
              tool: name,
              userId: scope.userId,
              conversationId: scope.conversationId,
              runId: scope.runId,
            });
          return speech && !shown.ok ? speechFailure(shown) : shown;
        }
        if (name === WEB_IMAGE_ATTACH_TOOL.name) {
          // 답변 안 출처 이미지 (#307): a process slot like the other web tools (the fetch and the decode).
          const images = this.webImages;
          const r: SkillResult = !images
            ? { ok: false, code: "web_not_allowed" }
            : ((await this.withSlot(scope, () => images.attach(scope, input))) ?? {
                ok: false,
                code: "web_busy",
              });
          logEvent(this.opts.log, r.ok ? "info" : "warn", "web.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            // A fixed code only: never the address, the caption or the host.
            ...(r.ok ? {} : { webCode: r.code }),
          });
          // The guard's refusal is told to the model as any refused address (#113): only the log says why.
          if (!r.ok) return r.code === "web_secret_blocked" ? { ok: false, code: "web_blocked" } : r;
          // What the model gets, masked once more right before it goes (secrets registered meanwhile).
          return { ok: true, output: scrubKnownDeep(r.output, { tail: false }) };
        }
        if (name === DOC_CREATE_TOOL.name || name === XLSX_FILL_TOOL.name) {
          const fill = name === XLSX_FILL_TOOL.name;
          const r = await this.callDocTool(input, scope, fill);
          logEvent(this.opts.log, r.ok ? "info" : "warn", "doc.finished", {
            userId: scope.userId,
            conversationId: scope.conversationId,
            runId: scope.runId,
            tool: name,
            status: r.ok ? "ok" : "error",
            durationMs: now() - t0,
            // The fixed outcome and the format only: never the title, the blocks, the cells, the values or a file name.
            docCode: r.ok ? "doc_ok" : r.code,
            ...(fill ? { docKind: "xlsx" } : typeof input.kind === "string" ? { docKind: input.kind } : {}),
          });
          return r;
        }
        const called = await this.callTool(toolByName.get(name), input, scope);
        // What the model gets (a page's excerpt and picture description, search results), masked once more right
        // before it goes (#307 review: the boundary of the answer itself).
        const r: SkillResult = called.ok
          ? { ok: true, output: scrubKnownDeep(called.output, { tail: false }) }
          : called;
        logEvent(this.opts.log, r.ok ? "info" : "warn", "web.finished", {
          userId: scope.userId,
          conversationId: scope.conversationId,
          runId: scope.runId,
          tool: name,
          status: r.ok ? "ok" : "error",
          durationMs: now() - t0,
          // The guard's refusal is told to the model as an ordinary failure; only the log says why (#113).
          ...(blockedByEgress(called) ? { webCode: "web_secret_blocked" } : r.ok ? {} : { webCode: r.code }),
        });
        return r;
      },
      ...(this.opts.now ? { now: this.opts.now } : {}),
      ...(this.opts.timeZone ? { timeZone: this.opts.timeZone } : {}),
    };
  }

  /**
   * An artifact tool call: active user, strict input, then the store — which writes only into the token's own
   * conversation, after checking that the token's user owns it. Content is never logged or echoed back.
   */
  private callArtifactTool(
    tool: ServerToolInfo | undefined,
    input: Record<string, unknown>,
    scope: ToolScope,
  ): SkillResult {
    const store = this.opts.artifacts;
    if (!tool || !store || !this.users.byId(scope.userId)?.active)
      return { ok: false, code: "artifact_not_allowed" };
    const parsed = z.strictObject(tool.input).safeParse(input);
    if (!parsed.success) {
      // Too long a content is its own code (the model should split or shorten, not fix a field).
      const long = parsed.error.issues.some(
        (i) => i.code === "too_big" && (i.path[0] === "content" || i.path[0] === "slides"),
      );
      return { ok: false, code: long ? "artifact_too_large" : "artifact_bad_input" };
    }
    const data = parsed.data as ArtifactBody & {
      kind?: ArtifactKind;
      title?: string;
      artifactId?: string;
      version?: number;
      offset?: number;
    };
    try {
      if (tool.name === ARTIFACT_READ_TOOL.name) return artifactRead(store, scope, data);
      if (tool.name === DECK_STYLE_TOOL.name)
        return {
          ok: true,
          output: scrubKnownDeep({ style: data.style!, rules: deckStyle(data.style!).rules }),
        };
      if (store.callShowsKnown(scope, scrubKnownDeep(data)))
        return { ok: false, code: "artifact_redacted", hint: ARTIFACT_SECRET_HINT };
      const { artifact, version, style } =
        tool.name === ARTIFACT_CREATE_TOOL.name
          ? store.create(scope, { ...data, kind: data.kind!, title: data.title })
          : tool.name === ARTIFACT_UPDATE_TOOL.name
            ? store.update(scope, data.artifactId!, data)
            : (() => {
                throw new ArtifactError("artifact_not_allowed");
              })();
      return {
        ok: true,
        output: {
          artifactId: artifact.id,
          kind: artifact.kind,
          title: artifact.title,
          version: version.version,
          url: artifactPath(artifact.id),
          ...(style ? { style } : {}),
        },
      };
    } catch (e) {
      if (e instanceof ArtifactError)
        return e.code === "artifact_too_large"
          ? { ok: false, code: e.code, hint: ARTIFACT_TOO_LARGE_HINT }
          : { ok: false, code: e.code };
      if (e instanceof StyleError)
        return { ok: false, code: "artifact_style_unavailable", hint: styleHint(e.message) };
      throw e;
    }
  }

  /**
   * `memory_list` / `memory_propose` (#145, PRD FR-16.4): active user, the run's own conversation (theirs, not a
   * schedule's), no skill scope — then the proposals service, which checks every decision (docs/memory-spec.md §3–§4)
   * and applies it per the user's setting (§5). A run that already read outside content never auto-applies.
   */
  private callMemoryTool(name: string, input: Record<string, unknown>, scope: ToolScope): SkillResult {
    const memory = this.opts.memory;
    if (!memory || !this.users.byId(scope.userId)?.active || !this.memoryFor(scope))
      return { ok: false, code: "memory_not_allowed" };
    if (name === MEMORY_LIST_TOOL.name) return { ok: true, output: memory.list(scope) };
    const parsed = MemoryProposeInput.safeParse(input);
    if (!parsed.success) return { ok: false, code: "memory_bad_input" };
    const r = memory.propose(scope, parsed.data, { external: this.externalRuns.has(scope.runId) });
    if (!r.ok) return { ok: false, code: r.code };
    const status =
      r.proposalId === null || (!r.applied && !r.pending)
        ? "refused"
        : r.pending
          ? r.applied
            ? "partly_applied"
            : "pending"
          : "applied";
    return {
      ok: true,
      output: {
        proposalId: r.proposalId,
        status,
        applied: r.applied,
        pending: r.pending,
        ...(r.dropped ? { dropped: r.dropped } : {}),
        refused: r.refused,
        note:
          (status === "refused"
            ? "Nothing was changed: the server refused every change (see refused). Tell the user briefly; do not retry with the same content."
            : status === "applied"
              ? "Remembered now. The user sees it under your reply with an undo button."
              : status === "partly_applied"
                ? "Some changes were remembered now (applied); the others (pending) wait for the user's confirmation on the card under your reply. Say which is which; do not say the pending ones were saved."
                : "Not saved yet: the user sees a card under your reply and the change is made only if they accept it there. Tell them to check the card; do not say it was saved.") +
          (r.dropped
            ? " Some changes (dropped) were left out: the document would be over its size limit without the ones waiting for the card."
            : ""),
      },
    };
  }

  /**
   * `schedule_create` (#55, FR-8.1): checks the proposal like `POST /api/schedules` would (strict input, skills from
   * the catalogue that this user may use, a timing with a next occurrence) and stores it for the token's own
   * conversation — after checking that the token's user owns it. Nothing is scheduled: the user confirms the card.
   */
  private callScheduleTool(input: Record<string, unknown>, scope: ToolScope): SkillResult {
    const store = this.opts.scheduleProposals;
    if (!store || !this.users.byId(scope.userId)?.active) return { ok: false, code: "schedule_not_allowed" };
    if (!store.ownsConversation(scope)) return { ok: false, code: "schedule_not_allowed" };
    const parsed = ScheduleProposalInput.safeParse(input);
    if (!parsed.success) return { ok: false, code: "schedule_bad_input" };
    const p = parsed.data;
    const catalogue = new Set(this.overview().map((s) => s.name));
    if (p.skills.some((s) => !catalogue.has(s) || !this.allows(scope.userId, s)))
      return { ok: false, code: "skill_not_allowed" };
    const at = (this.opts.now?.() ?? new Date()).getTime();
    let nextRunAt: number;
    try {
      nextRunAt = firstRunAfter(p.timing, p.timeZone, at);
    } catch (e) {
      if (e instanceof ScheduleInputError) return { ok: false, code: e.code };
      throw e;
    }
    const row = store.create(scope, { ...p, skills: [...new Set(p.skills)] }, at);
    const output: ScheduleProposalToolOutput = {
      proposalId: row.id,
      status: "proposed",
      nextRunAt,
      note: "Not created yet: the user sees a confirmation card and the schedule is created only if they confirm it there. Tell them to check the card; do not say it was created.",
    };
    return { ok: true, output };
  }

  /**
   * `doc_create` (#49) and `xlsx_fill` (#329): active user, then a process slot like a skill (the file is made by a
   * sandboxed worker), then the service — which checks the input, reads only a file the run may read (`xlsx_fill`),
   * writes only into the token's own conversation after checking that the token's user owns it, and links the file to
   * the run's reply. Content is never logged.
   */
  private async callDocTool(
    input: Record<string, unknown>,
    scope: ToolScope,
    fill = false,
  ): Promise<SkillResult> {
    const docs = this.opts.docs;
    if (!docs || !this.users.byId(scope.userId)?.active) return { ok: false, code: "doc_not_allowed" };
    return (
      (await this.withSlot(scope, () => (fill ? docs.fill(scope, input) : docs.create(scope, input)))) ?? {
        ok: false,
        code: "doc_busy",
      }
    );
  }

  /**
   * `python_run` (#47): active user who may use `python-scratchpad` (checked again here — the permission or the
   * run's skill scope can change while a run is going), then a process slot like a skill, then the service — which
   * checks the input, reads only the token's own conversation's files and writes only into it after checking that the
   * token's user owns it. Code and output are never logged.
   */
  private async callPythonTool(input: Record<string, unknown>, scope: ToolScope): Promise<SkillResult> {
    const pad = this.opts.scratchpad;
    if (!pad || !this.mayUse(scope, PYTHON_SKILL)) return { ok: false, code: "python_not_allowed" };
    return (await this.withSlot(scope, () => pad.run(scope, input))) ?? { ok: false, code: "python_busy" };
  }

  /**
   * `audio_transcribe` (#173): active user who may use `audio-transcription` (checked again here), then the service —
   * its own slot (one transcription at a time), the token's own conversation's file only. Never logged: the file,
   * its name, the words.
   */
  private async callAudioTool(input: Record<string, unknown>, scope: ToolScope): Promise<SkillResult> {
    const audio = this.opts.audio;
    if (!audio || !this.mayUse(scope, AUDIO_SKILL)) return { ok: false, code: "audio_not_allowed" };
    // While it runs (minutes): the run's token still alive (revoked when the run ends or is interrupted) and the
    // user still allowed — otherwise the service stops every step and sends or stores nothing more.
    return audio.run(scope, input, {
      alive: () => this.tokens.hasRun(scope.runId) && this.mayUse(scope, AUDIO_SKILL),
    });
  }

  /**
   * `youtube_audio_fetch` (#191): active user who may use `youtube-audio-download` (checked again here), then the
   * service — its own slots and per-run cap, the token's own conversation only. While it runs: the run's token still
   * alive (revoked at once by an interrupt) and the user still allowed — otherwise every step stops and nothing is
   * stored. Never logged: the address, the video, the file.
   */
  private async callYoutubeTool(input: Record<string, unknown>, scope: ToolScope): Promise<SkillResult> {
    const yt = this.opts.youtube;
    if (!yt || !this.mayUse(scope, YOUTUBE_SKILL)) return { ok: false, code: "youtube_not_allowed" };
    return yt.run(scope, input, {
      alive: () => this.tokens.hasRun(scope.runId) && this.mayUse(scope, YOUTUBE_SKILL),
    });
  }

  /**
   * `image_generate` / `speech_generate` (#238): an active user and no skill scope (checked again here), then the
   * generator — which checks again that the kind is on with a model and a key (the admin may have switched it off
   * since the tool list). While it runs: the run's token still alive.
   */
  private async callMediaTool(
    tool: MediaToolInfo,
    input: Record<string, unknown>,
    scope: ToolScope,
  ): Promise<SkillResult> {
    const media = this.opts.media;
    if (!media || !this.users.byId(scope.userId)?.active || scope.skills)
      return { ok: false, code: "media_not_allowed" };
    // Switched off or without a key since the tool list: the generator answers media_disabled / media_no_key.
    // A stopped run (its token revoked) also aborts the call's ffprobe/ffmpeg at once (#248), not only the next piece.
    const stop = new AbortController();
    // (Its tokens are gone before the watchers run; a run revoked once and given a token again is not stopped.)
    const unsubscribe = this.tokens.onRevoke(scope.runId, () => {
      if (!this.tokens.hasRun(scope.runId)) stop.abort();
    });
    try {
      return await media.run(tool.kind, scope, input, {
        alive: () => this.tokens.hasRun(scope.runId),
        signal: stop.signal,
      });
    } finally {
      unsubscribe();
    }
  }

  /**
   * A file tool call (#48): active user, strict input, then the file tools — which read only the token's own
   * conversation's files, after checking that the token's user owns it (the #22 rules). File names and text go
   * back inside `<external_content>` blocks.
   */
  private async callFileTool(
    tool: ServerToolInfo | undefined,
    input: Record<string, unknown>,
    scope: ToolScope,
  ): Promise<SkillResult> {
    const files = this.opts.files;
    if (!tool || !files || !this.users.byId(scope.userId)?.active)
      return { ok: false, code: "file_not_allowed" };
    const parsed = z.strictObject(tool.input).safeParse(input);
    if (!parsed.success) return { ok: false, code: "file_bad_input" };
    const d = parsed.data as {
      fileId?: string;
      from?: number;
      to?: number;
      sheet?: string;
      cursor?: string;
      query?: string;
      maxResults?: number;
      snippet?: string;
      page?: number;
    };
    if (tool.name === FILE_LIST_TOOL.name) return files.tools.list(scope);
    if (tool.name === FILE_READ_TOOL.name)
      return files.tools.read(scope, {
        fileId: d.fileId!,
        from: d.from,
        to: d.to,
        sheet: d.sheet,
        cursor: d.cursor,
      });
    if (tool.name === FILE_SEARCH_TOOL.name)
      return files.tools.search(scope, { query: d.query!, fileId: d.fileId, maxResults: d.maxResults });
    if (tool.name !== FILE_CITE_TOOL.name || !files.citations) return { ok: false, code: "file_not_allowed" };
    const file = files.tools.fileFor(scope, d.fileId!);
    // Looked for before the citation is numbered: an extraction still running is waited for (bounded), and only that.
    if (file) await files.tools.ready(file);
    // No `await` from here to the stored row (#337): the passage is checked as it is stored, so a secret registered in
    // between would leave a status that is not the stored passage's.
    const found = file ? files.tools.checkNow(file, d.snippet!, d.page) : undefined;
    // What the file tools draw for an XLSX file — a cell address `⟦B2⟧`, a ⟦ ⟧ of the file doubled (#329 C12) — is not
    // the file's text: a passage holding it that the file does not have as sent is refused and nothing is registered,
    // so the model cites the cell's own text. Every other passage is checked and stored as before.
    if (file && found && files.tools.citesAddress(file, d.snippet!, d.page, found))
      return { ok: false, code: "cite_cell_address" };
    try {
      const r = files.citations.citeFile(
        scope,
        { fileId: file?.id ?? null, snippet: d.snippet! },
        () => found!,
      );
      // The model's view of the place: a sheet by id, never its name (file text, review #107).
      const where = r.locator && file ? files.tools.modelLocator(r.locator) : undefined;
      return {
        ok: true,
        // Through the secrets known now, like every file tool output (review #107).
        output: scrubKnownDeep(
          {
            n: r.n,
            marker: r.marker,
            status: r.status,
            fileId: file?.id ?? null,
            ...(where ? { locator: where.locator, label: where.label } : {}),
            hint: FILE_CITE_HINT[r.status],
          },
          { tail: false },
        ),
      };
    } catch (e) {
      if (e instanceof CiteRefused) return { ok: false, code: e.code };
      throw e;
    }
  }

  /**
   * `cite` and `sources_list` (#25): active user, strict input, then the stores — which read and write only the
   * token's own conversation, after checking that the token's user owns it. Page titles reach the model inside an
   * `<external_content>` block (they are page text).
   */
  private callCitationTool(
    tool: ServerToolInfo | undefined,
    input: Record<string, unknown>,
    scope: ToolScope,
  ): SkillResult {
    const web = this.opts.web;
    if (!tool || !web || !this.users.byId(scope.userId)?.active)
      return { ok: false, code: "cite_not_allowed" };
    const parsed = z.strictObject(tool.input).safeParse(input);
    if (!parsed.success) return { ok: false, code: "cite_bad_input" };
    if (tool.name === WEB_FIND_TOOL.name)
      return this.findInSource(
        parsed.data as { sourceId: string; query: string; maxResults?: number },
        scope,
      );
    if (tool.name === SOURCES_LIST_TOOL.name) {
      // The newest SOURCES_LIST_MAX rows' metadata only — no page text is read (review #237 18차).
      const items = web.sources.recentFor(scope, SOURCES_LIST_MAX);
      if (!items) return { ok: false, code: "cite_not_allowed" };
      return {
        ok: true,
        output: {
          items: items.map((r, i) => ({
            n: i + 1,
            sourceId: r.id,
            kind: r.kind,
            site: r.site,
            publishedAt: r.publishedAt ?? null,
            url: r.finalUrl ?? r.url,
            sourceType: sourceTypeOf(r.finalUrl ?? r.url),
            hasText: r.kind === "page" && r.hasBody,
          })),
          content: frameExternal({
            source: "sources",
            content: items.map((r, i) => `[${i + 1}] ${r.title}`).join("\n") || "(no sources)",
          }),
        },
      };
    }
    if (!web.citations) return { ok: false, code: "cite_not_allowed" };
    const data = parsed.data as { sourceId: string; snippet: string };
    try {
      const r = web.citations.cite(scope, data);
      const src = r.sourceId ? web.sources.get(scope.conversationId, r.sourceId) : undefined;
      return {
        ok: true,
        output: {
          ...r,
          ...(src
            ? { site: src.site, url: src.finalUrl ?? src.url, publishedAt: src.publishedAt ?? null }
            : {}),
          hint: CITE_HINT[r.status],
        },
      };
    } catch (e) {
      if (e instanceof CiteRefused) return { ok: false, code: e.code };
      throw e;
    }
  }

  /**
   * `web_find` (#234): the stored, scrubbed text of one page of the token's conversation, searched for the query —
   * the best passages with their context, inside an `<external_content>` block (page text). Unknown or another
   * conversation's id: `unknown_source`; a search result (no text): `fetch_failed`.
   */
  private findInSource(
    input: { sourceId: string; query: string; maxResults?: number },
    scope: ToolScope,
  ): SkillResult {
    const web = this.opts.web!;
    const row = web.sources.getFor(scope, input.sourceId);
    if (!row) return { ok: false, code: "unknown_source" };
    if (row.kind !== "page" || !row.body) return { ok: false, code: "fetch_failed" };
    const body = row.body;
    // A web PDF's gap marks hold only in its own text (review #237 5차); counts and places are of the visible text.
    const { total, passages } = findPassages(body, input.query, input.maxResults ?? 5, {
      gaps: hasGapMarks(row.contentType),
    });
    const pdf = hasGapMarks(row.contentType);
    const at = (p: { start: number }) => (pdf ? visibleIndex(body, p.start) : p.start);
    return {
      ok: true,
      output: {
        sourceId: row.id,
        url: row.finalUrl ?? row.url,
        site: row.site,
        characters: pdf ? visibleIndex(body, body.length) : body.length,
        status: passages.length ? "find_found" : "find_none",
        matches: total,
        results: passages.map((p, i) => ({ n: i + 1, at: at(p), phrase: p.phrase })),
        content: frameExternal({
          source: row.finalUrl ?? row.url,
          content: passages.length
            ? passages.map((p, i) => `[${i + 1}] (at ${at(p)})\n${p.text}`).join("\n\n")
            : "(no match)",
        }),
      },
    };
  }

  /**
   * A finance tool call: the user may use its skill (checked again: a permission can change during a run), strict
   * input, a process slot like a skill, then the finance service. Input and output are never logged.
   */
  private async callFinanceTool(
    tool: FinanceToolInfo,
    input: Record<string, unknown>,
    scope: ToolScope,
  ): Promise<SkillResult> {
    const finance = this.finance;
    if (!finance || !this.mayUse(scope, tool.skill)) return { ok: false, code: "finance_not_allowed" };
    const parsed = z.strictObject(tool.input).safeParse(input);
    if (!parsed.success) return { ok: false, code: "finance_bad_input" };
    return (
      (await this.withSlot(scope, () => finance.run(tool, parsed.data as Record<string, unknown>))) ?? {
        ok: false,
        code: "finance_busy",
      }
    );
  }

  /**
   * `finance_chart` (#31): the data through the finance tools — each part checked against the user's finance skills
   * (KR → kr-stock-skill, US → us-stock-skill, the exchange rate → kr-stock-skill) — in one process slot, then one
   * computation into a `table` and a `chart` artifact of the token's conversation (the store checks its owner). The
   * result is a finance result like the others (stamped values, `sources`, disclaimer) plus the two artifacts.
   */
  private async callFinanceChart(input: Record<string, unknown>, scope: ToolScope): Promise<SkillResult> {
    const finance = this.finance;
    const store = this.opts.artifacts;
    if (!finance || !store || !this.mayUseAny(scope, FINANCE_CHART_TOOL.skills))
      return { ok: false, code: "finance_not_allowed" };
    const parsed = z.strictObject(FINANCE_CHART_TOOL.input).safeParse(input);
    if (!parsed.success) return { ok: false, code: "finance_bad_input" };
    const data = parsed.data as ChartInput;
    const byName = new Map(FINANCE_TOOLS.map((t) => [t.name, t]));
    // A stopped run (its token revoked, #211): no further provider request, and nothing stored (#402 C16).
    const stopped = () => this.tokens.wasRevoked(scope.runId);
    const r = await this.withSlot(scope, () =>
      fetchDataset(
        data,
        async (tool, args) => {
          const t = byName.get(tool);
          // Checked again per call: a permission may change during the run.
          if (!t || !this.mayUse(scope, t.skill)) return { ok: false, code: "finance_not_allowed" };
          return finance.run(t, args, stopped);
        },
        (skill) => this.mayUse(scope, skill),
        (this.opts.finance?.now ?? Date.now)(),
      ),
    );
    if (!r) return { ok: false, code: "finance_busy" };
    if (!r.ok) return { ok: false, code: r.code };
    if (stopped()) return { ok: false, code: "finance_failed" };
    const built = buildFinanceArtifacts(r.data, data.title);
    const told = indicatorsTold(r.data.kind, built.chart.spec);
    try {
      // Both artifacts and the record of their pair in one transaction (#306): all three or none. The chart is drawn
      // in the answer for price lines, comparisons and candles; a financials bar chart stays cards and the table.
      const { table, chart } = store.createFinanceSet(
        scope,
        { title: built.table.title, table: built.table.data },
        { title: built.chart.title, chart: built.chart.spec },
        r.data.kind !== "financials",
      );
      const ref = (a: typeof table) => ({
        artifactId: a.artifact.id,
        version: a.version.version,
        url: artifactPath(a.artifact.id),
      });
      return {
        ok: true,
        output: scrubKnownDeep(
          finalize(FINANCE_CHART_TOOL.name, {
            ...built.summary,
            table: { ...ref(table), title: table.artifact.title, rows: built.table.data.rows.length },
            chartArtifact: { ...ref(chart), title: chart.artifact.title },
            shown:
              "The chart and the table are already shown to the user (a price, comparison or candle chart is drawn above the table in the answer; the artifact cards are there too). Do not draw them again (no ```chart or ```stats of these prices) and do not repeat the rows; summarise the first and last value and the return with the labels of sources (the last value is a close only when its label says 종가)." +
              (data.indicators?.length
                ? ` The indicators${told && ` in the chart (${told})`} are the server's own computation: do not compute or draw them again, and quote their values with their 계산값 label (null: the history is too short — say so).`
                : ""),
          }),
        ),
      };
    } catch (e) {
      if (e instanceof ArtifactError) return { ok: false, code: e.code };
      throw e;
    }
  }

  /** A web tool call: active user, strict input, a process slot like a skill, then the web service. */
  private async callTool(
    tool: ServerToolInfo | undefined,
    input: Record<string, unknown>,
    scope: ToolScope,
  ): Promise<SkillResult> {
    const web = this.web;
    if (!tool || !web || !this.users.byId(scope.userId)?.active)
      return { ok: false, code: "web_not_allowed" };
    const parsed = z.strictObject(tool.input).safeParse(input);
    if (!parsed.success) return { ok: false, code: "web_bad_input" };
    const data = parsed.data as Record<string, unknown>;
    const r = (await this.withSlot(scope, () =>
      tool.name === WEB_SEARCH_TOOL.name
        ? web.search(data as { query: string; maxResults?: number }, scope)
        : web.fetch(data as { url: string }, scope),
    )) ?? { ok: false, code: "web_busy" };
    // #383: a page read in a run that may cite it says how (a 깊이 조사 step's token has no `cite`: nothing said).
    if (
      r.ok &&
      tool.name === WEB_FETCH_TOOL.name &&
      this.opts.web?.citations &&
      this.tokens.permits(scope.runId, CITE_TOOL.name) &&
      r.output &&
      typeof r.output === "object"
    )
      return { ok: true, output: { ...r.output, hint: FETCH_CITE_HINT } };
    return r;
  }

  /** Runs `fn` in a process slot (total and per run), or returns undefined at once when none is free. */
  private async withSlot<T>(scope: ToolScope, fn: () => Promise<T>): Promise<T | undefined> {
    const limit = this.opts.concurrency ?? DEFAULT_SKILL_CONCURRENCY;
    const mine = this.activeByRun.get(scope.runId) ?? 0;
    if (this.active >= limit.total || mine >= limit.perRun) return undefined;
    this.active++;
    this.activeByRun.set(scope.runId, mine + 1);
    try {
      return await fn();
    } finally {
      this.active--;
      const left = (this.activeByRun.get(scope.runId) ?? 1) - 1;
      if (left > 0) this.activeByRun.set(scope.runId, left);
      else this.activeByRun.delete(scope.runId);
    }
  }

  /**
   * What a place search answers (#362, #429): a failure as its code; none found as an empty result of the server's own;
   * the places kept as candidates — not for a run already stopped (its tokens revoked: its answer is being closed, and
   * this result is not handed on) — and handed to the model as ids, names, categories and addresses only. A run that
   * chose already is told its choice again, whatever the search found.
   */
  private placeResult(res: PlaceListResult, scope: ToolScope): SkillResult {
    if (res.kind === "error") return { ok: false, code: res.code };
    const chosen = this.placeLists.chosen(scope.runId);
    const output = (places: readonly Record<string, unknown>[], shown?: string): SkillResult => {
      const told = [shown, chosen && PLACES_FIXED].filter(Boolean).join(" ");
      return {
        ok: true,
        output: {
          count: places.length,
          places,
          ...(chosen ? { chosen } : {}),
          ...(told ? { shown: told } : {}),
        },
      };
    };
    // Stopped: `wasRevoked` forgets the oldest of many stopped runs, and a run without a token has ended for sure.
    if (res.kind === "empty" || this.tokens.wasRevoked(scope.runId) || !this.tokens.hasRun(scope.runId))
      return output([]);
    // A mask where a coordinate was (C15): no candidates, and the model is told so.
    if (res.kind === "masked") return output([], PLACES_HIDDEN);
    const asOf = placeAsOf((this.opts.now?.() ?? new Date()).getTime());
    const found = this.placeLists.found(scope.runId, asOf, res.places);
    // No room for one more running answer's places: none can be chosen, so the answer is its text only.
    if (!found) return { ok: false, code: "skill_busy" };
    return output(
      found.map(({ id, place: p }) => ({
        id,
        name: p.name,
        category: p.category,
        address: p.roadAddress || p.address,
      })),
      chosen ? undefined : PLACES_FOUND,
    );
  }

  /**
   * The places the answer shows (#429), chosen by the ids its searches gave: the values are the server's own records'
   * (`PlaceLists.choose`). Refused whole — nothing changed — with search words, an id that is no candidate of this run,
   * none or more than a list holds. A run that chose already gets its first choice back, as a success.
   */
  private choosePlaces(input: Record<string, unknown>, scope: ToolScope): SkillResult {
    if (this.tokens.wasRevoked(scope.runId)) return { ok: false, code: "skill_not_allowed" };
    const r =
      input.query === undefined
        ? this.placeLists.choose(scope.runId, input.show as readonly string[])
        : undefined;
    if (!r) return { ok: false, code: "skill_bad_input" };
    return {
      ok: true,
      output: { count: r.places.length, places: r.places, shown: r.again ? PLACES_FIXED : PLACES_SHOWN },
    };
  }

  private async call(
    skill: BundledSkill | undefined,
    input: Record<string, unknown>,
    scope: ToolScope,
    runSkill: SkillRunner,
  ): Promise<SkillResult> {
    // Checked here as well as by the MCP server's tool list: the permission may have changed during the run.
    if (!skill || !this.mayUse(scope, skill.name)) return { ok: false, code: "skill_not_allowed" };
    const parsed = z.strictObject(skill.input).safeParse(input);
    // Places chosen for the answer (#429): no search — nothing runs and no call is counted.
    if (parsed.success && skill.placeList && (parsed.data as { show?: unknown }).show !== undefined)
      return this.choosePlaces(parsed.data as Record<string, unknown>, scope);
    // The schema, then the wrapper's own argument rules (e.g. a code that does not fit the command).
    if (!parsed.success || !skill.args(parsed.data as Record<string, unknown>))
      return { ok: false, code: "skill_bad_input" };
    // Image search (#307, #328): only for a run that may add web pictures now — web/images.ts `denial`, the one
    // decision of candidates and the attach (an active adult account, no skill scope, the decoder ready, a turn that
    // does not refuse pictures) — refused before the run's budget is touched or anything runs (a youth account or a
    // refusing turn never pays for one, 확정 3).
    if (
      skill.imageHits &&
      (parsed.data as { type?: unknown }).type === "images" &&
      (!this.webImages || this.webImages.denial(scope))
    )
      return { ok: false, code: "skill_not_allowed" };
    // Each call is a process: cap them so one batch or one runtime cannot exhaust the machine.
    // A paid skill's calls per run are capped (#171); a call counts once it has a slot.
    const r = await this.withSlot(scope, () =>
      this.takeCall(scope.runId, skill)
        ? runSkill(skill, parsed.data as Record<string, unknown>, scope)
        : Promise.resolve<SkillResult>({ ok: false, code: "skill_quota" }),
    );
    if (!r) return { ok: false, code: "skill_busy" };
    // A place search (#362): its output checked again, whatever the skill printed — its own failure is a failure, its
    // places are candidates for the answer's list, and the model gets only what it may repeat.
    if (r.ok && skill.placeList) return this.placeResult(skill.placeList(r.output), scope);
    // Image results (#307, review r4): a **new** answer holding only the checked results — nothing else of the
    // provider's output (any field could spell a picture's address). Each result is judged (the executor's raw
    // verdict, its page link) before its page is registered from the server's own values; only this branch registers.
    if (r.ok && skill.imageHits && (parsed.data as { type?: unknown }).type === "images") {
      const hits = skill.imageHits(r.output);
      const raws = rawImagesOf(r.output);
      const images = this.webImages;
      return {
        ok: true,
        output: {
          images: shapeImageResults(hits, (h) => images?.searchImage(scope, skill.name, h, raws?.[h.index])),
        },
      };
    }
    if (r.ok && skill.searchHits && this.web) this.registerHits(skill, r.output, scope);
    // Image results in any other answer are never handed on.
    if (r.ok && skill.imageHits && r.output && typeof r.output === "object" && "images" in r.output)
      delete (r.output as Record<string, unknown>).images;
    return r;
  }

  /** A search skill's results become sources (#50); each item gets its `sourceId` (null when not stored). */
  private registerHits(skill: BundledSkill, output: unknown, scope: ToolScope): void {
    for (const { item, hit } of skill.searchHits?.(output) ?? [])
      item.sourceId = this.web?.registerHit(skill.name, hit, scope)?.id ?? null;
  }

  /**
   * Records which tools this server successfully answered for `runId` until `stop()` — evidence for the connection
   * test (#17) that the runtime really reached our MCP server, not just that it reported a tool call.
   */
  watch(runId: string): { seen: ReadonlySet<string>; stop(): void } {
    const seen = new Set<string>();
    this.watched.set(runId, seen);
    return {
      seen,
      stop: () => {
        this.watched.delete(runId);
        // Places a tested model searched for (#429): no run manager ends this run.
        this.placeLists.release(runId);
      },
    };
  }

  /** Whether a start was requested (tests: runtimes without tools must not open the port). */
  get started(): boolean {
    return this.running !== undefined;
  }

  /** Starts the server once (concurrent callers share the start) and returns where it listens. */
  endpoint(): Promise<RunningMcpServer> {
    if (this.closed) return Promise.reject(new Error("mcp service closed"));
    this.running ??= startMcpServer(this.host()).catch((e: unknown) => {
      this.running = undefined; // a failed start can be retried by the next run
      throw e;
    });
    return this.running;
  }

  async close(): Promise<void> {
    this.closed = true;
    const r = await this.running?.catch(() => undefined);
    this.running = undefined;
    await r?.close();
    await Promise.all([...this.proxies.values()].map((p) => p.close()));
    this.proxies.clear();
    await this.web?.close();
  }
}

/** What the model is told of content over what one version may hold, measured as it is stored (#569). */
const ARTIFACT_TOO_LARGE_HINT =
  "Nothing was saved (an artifact being changed stays as it was): as stored, the content is over 512 KB (about 170,000 Korean characters). Do not send it again as it is: make it smaller (shorter text, fewer rows, fewer or shorter slides), or tell the user it is too long.";

/** What the model is told of a deck style whose file is wrong (#591), and what is wrong with it. */
const styleHint = (why: string) =>
  `Nothing was saved (an artifact being changed stays as it was): this style's DESIGN.md on the server is wrong (${why}). Tell the user why: the administrator has to correct the file and restart the server. Do not make the deck in another style unless the user asks for that.`;

/** What the model is told of a document not saved because it would show a known value (#423): never which one. */
const ARTIFACT_SECRET_HINT = `Not saved: the text this document's page shows has the whole of a secret value this server protects. Write ${KNOWN_PLACEHOLDER} in place of that value and call the tool again with the whole document. Do not write the value in any other form, and do not repeat it in your answer. If you cannot tell which value it is, tell the user why the document could not be saved.`;

/** What the model is told as it reads a stored version nobody is given for that reason (#423): never which value. */
const ARTIFACT_HIDDEN_HINT = `Nobody can open this version: the text its page shows has the whole of a secret value this server protects. Use this text for one thing only: when the user asks, read this version to its end, then call artifact_update with the whole document and ${KNOWN_PLACEHOLDER} in place of that value. Make no audio, slides, file or other artifact from this version: for those it counts as redacted. If you cannot tell which value it is, or the update is refused (artifact_limit: the artifact has all the versions it may have), tell the user why. Do not write the value in any other form, and do not repeat it in your answer.`;

/**
 * `artifact_read` (#53, FR-3.5): one version of an artifact of the token's own conversation — the store checks that
 * the token's user owns it — so a runtime that did not write it (after a runtime switch, in a fork) can make the next
 * version. The stored text is scrubbed as one string before it is cut into pieces (a secret across JSON syntax or a
 * page end is masked in the whole, so joined pages hold none), title and text go back inside `<external_content>` blocks (artifact content is model
 * or forked text: data, not instructions). Nothing of it is logged.
 */
function artifactRead(
  store: ArtifactStore,
  scope: ToolScope,
  input: { artifactId?: string; version?: number; offset?: number },
): SkillResult {
  const { artifact, version, shows } = store.readFor(scope, input.artifactId!, input.version);
  // The whole stored text through the secrets known now, as one string, before it is cut (#53 review): a secret is
  // masked wherever it is — across JSON syntax or across the place a page ends.
  const text = scrubKnown(version.content);
  const from = Math.min(input.offset ?? 0, text.length);
  let end = Math.min(text.length, from + ARTIFACT_READ_CHARS);
  // Never between the two halves of a surrogate pair.
  if (end < text.length && end > from && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  // No cut-off-tail rule per page (#53 review round 2): the whole was scrubbed above, so no secret is left anywhere in
  // it for pages to put back together — and the rule would mask ordinary text that only looks like a secret's start.
  const page = text.slice(from, end);
  return {
    ok: true,
    output: scrubKnownDeep(
      {
        artifactId: artifact.id,
        kind: artifact.kind,
        version: version.version,
        latestVersion: artifact.latestVersion,
        ...(version.language ? { language: version.language } : {}),
        url: artifactPath(artifact.id),
        chars: text.length,
        offset: from,
        next: end < text.length ? { offset: end } : null,
        ...(shows ? { hint: ARTIFACT_HIDDEN_HINT } : {}),
        title: frameExternal({ source: "artifact-title", content: version.title }),
        content: frameExternal({ source: "artifact", content: page }),
      },
      { tail: false },
    ),
  };
}
