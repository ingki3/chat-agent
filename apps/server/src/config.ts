import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { SKILL_SECRET_NAMES } from "@agentlee/mcp-tools/skills";
import { EXTERNAL_KEY_NAMES } from "./external-keys.js";
import { isInside } from "./fs-safety.js";
import { parseMetricsAddress, type MetricsAddress } from "./observability/tunnel.js";
import { EXAMPLE_ADMIN_EMAIL, EXAMPLE_PUBLIC_HOST, HOST_SHAPE, isExampleDomain } from "./public-host.js";

/** Repository root, resolved from apps/server/{src,dist}. `.env` and relative paths are anchored here. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Hosts the server may bind to. The service is reachable from outside only through Cloudflare Tunnel (PRD D4). */
export const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;

/** An unset or empty variable (`KEY=` in .env) both mean "not configured". */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

const ConfigSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  HOST: z
    .string()
    .default("127.0.0.1")
    .refine((h) => (LOOPBACK_HOSTS as readonly string[]).includes(h), {
      message:
        "HOST must be a loopback address (127.0.0.1, localhost or ::1); external access goes through Cloudflare Tunnel",
    }),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATA_DIR: z.string().default("./data"),
  /** Master key file for credential encryption. Must live outside DATA_DIR so backups never include it. */
  MASTER_KEY_PATH: z.string().default(path.join(os.homedir(), ".agentlee", "master.key")),
  /**
   * Daily backups (#37): one folder per backup, each deleted once it is 7 days old. Must be outside DATA_DIR (a restore replaces DATA_DIR), outside
   * the repository (never committed) and must not hold the master key. Unset = `~/agentlee-backups`; in tests unset =
   * no backups at all (a test never writes to the home folder).
   */
  BACKUP_DIR: optional(z.string()),
  /** Enables /api/diag/stream for SSE measurements (scripts/sse-probe.ts). Off unless explicitly "1". */
  DIAG_STREAM: z.enum(["0", "1"]).default("0"),
  /** Registers the scripted FakeRuntime (development and testing only, never with real family data). */
  FAKE_RUNTIME: z.enum(["0", "1"]).default("0"),
  /**
   * With FAKE_RUNTIME=1: a second scripted runtime as "Codex", so a runtime switch can be tried end to end (#53, the
   * e2e run). Off unless explicitly "1".
   */
  FAKE_RUNTIME_CODEX: z.enum(["0", "1"]).default("0"),
  /**
   * With FAKE_RUNTIME=1 (the e2e run, #273 stage ④): a meeting's final speaker pass and its minutes run each wait at a
   * gate (`meeting-final`, `meeting-minutes`) until a `/release <name>` message — so the page can be seen in each step.
   * Off unless explicitly "1".
   */
  FAKE_MEETING_HOLD: z.enum(["0", "1"]).default("0"),
  /**
   * The e2e run only (#372 C7(b), with FAKE_RUNTIME=1): the extraction of a file named `hold-…` waits 30 seconds (or
   * until the file is deleted) — a long extraction in the queue, to show a zip is unpacked without waiting for it. Off
   * unless explicitly "1".
   */
  FAKE_EXTRACT_HOLD: z.enum(["0", "1"]).default("0"),
  /**
   * The e2e run and local tries only (#362, with FAKE_RUNTIME=1): the map frame loads a scripted stand-in of the Naver
   * map script from this server (`/map-frame/fake-sdk.js`) instead of Naver's, with a synthetic client id — no request
   * leaves for Naver. Off unless explicitly "1".
   */
  FAKE_MAP_SDK: z.enum(["0", "1"]).default("0"),
  /**
   * The e2e run only (#53 review): the e2e server runs as production (export browser, schedule engine — as the family
   * server does) with the scripted runtimes. With NODE_ENV=production, FAKE_RUNTIME / FAKE_RUNTIME_CODEX are refused
   * unless this is exactly "e2e". Never in the family server's `.env`.
   */
  FAKE_RUNTIME_IN_PRODUCTION: optional(z.literal("e2e")),
  /**
   * Tests and development only: run the sandboxed workers (document generation #49, file extraction #48) in the
   * server process, for machines without the macOS sandbox (Linux CI). Refused with NODE_ENV=production — a production
   * server never runs untrusted-input work outside the sandbox and its time and memory limits.
   */
  ISOLATION_IN_PROCESS_FOR_TESTS: z.enum(["0", "1"]).default("0"),
  /**
   * Public hostname served through Cloudflare Tunnel. Requests with this Host need a valid Access JWT. The default is
   * an example: with NODE_ENV=production this and ADMIN_EMAIL must be set (`loadConfig`, #401).
   */
  PUBLIC_HOST: z
    .string()
    .regex(HOST_SHAPE, { message: "PUBLIC_HOST must be a lower-case hostname without port" })
    .default(EXAMPLE_PUBLIC_HOST),
  /** Cloudflare Access team domain (`<team>.cloudflareaccess.com`) and application AUD tag. Set both or neither. */
  CF_ACCESS_TEAM_DOMAIN: optional(
    z.string().regex(/^[a-z0-9-]+\.cloudflareaccess\.com$/, {
      message: "CF_ACCESS_TEAM_DOMAIN must look like <team>.cloudflareaccess.com",
    }),
  ),
  CF_ACCESS_AUD: optional(
    z.string().regex(/^[a-f0-9]{64}$/, { message: "CF_ACCESS_AUD must be the 64-character AUD tag" }),
  ),
  /** Admin account email, created on the first-run screen (PRD FR-1.1). */
  ADMIN_EMAIL: z.email().default(EXAMPLE_ADMIN_EMAIL),
  /**
   * Log file written by the service itself, size-rotated (#46). Unset = stdout (development). The LaunchDaemon
   * sets it to /Library/Logs/agentlee/server.log.
   */
  LOG_FILE: optional(z.string()),
  /**
   * Legacy Claude Code credentials (before #17). Read only for the one-time import into app-managed connections
   * (connections/import.ts, docs/ops.md §11): the API key becomes a shared connection, the subscription token
   * (`claude setup-token`) the admin's own personal one (PRD D2). Remove them from `.env` after the import.
   */
  // Not checked here on purpose: the importer applies the connection rules (formats included), skips a bad
  // value without marking it imported and the server still starts — the admin sees it and fixes `.env` (review #84).
  CLAUDE_API_KEY: optional(z.string()),
  CLAUDE_OAUTH_TOKEN: optional(z.string()),
  /** Legacy OpenAI API key (before #17), imported once as a shared Codex connection (docs/ops.md §11). */
  CODEX_API_KEY: optional(z.string()),
  /**
   * Python for python skills (#21): `<install>/bin/python3.x` of a self-contained build (e.g. `uv python install
   * 3.12`, then `uv python find 3.12`). Unset = python skills are not offered. See mcp/python.ts.
   */
  SKILL_PYTHON: optional(z.string()),
  /**
   * The Naver Cloud Platform Maps client id of the answer's map (#362): a key the browser sees by design — Naver lets it
   * work only from the service URLs registered with it. It goes into the map frame's page only (never a log, never the
   * known-secret registry, which would mask it out of that page). Unset: lists without a map.
   */
  NCP_MAPS_CLIENT_ID: optional(
    z.string().regex(/^[\x21-\x7e]{1,200}$/, { message: "NCP_MAPS_CLIENT_ID must be a key without spaces" }),
  ),
  /**
   * audio_transcribe (#173): the ffmpeg that converts uploads to 16 kHz mono WAV (an absolute path; default
   * Homebrew's `/opt/homebrew/bin/ffmpeg`). See audio/packages.ts.
   */
  AUDIO_FFMPEG: optional(z.string()),
  /**
   * python_run (#47): off unless "1". The macOS sandbox cannot keep code from reading the start-up environment of
   * other processes of the same user (KERN_PROCARGS2 — review #121 round 1, docs/ops.md §35.3), and runtime CLIs
   * hold their keys there; turn it on only once that is solved.
   */
  PYTHON_RUN: z.enum(["0", "1"]).default("0"),
  /**
   * python_run (#47 review round 2): the dedicated, unprivileged macOS account the sandboxed interpreter runs as
   * (a different uid than the server, so its code cannot read the server's or a runtime's start-up environment —
   * KERN_PROCARGS2). `PYTHON_RUN=1` is refused unless this is set, the root-owned launcher is installed, and the
   * startup self-check passes (docs/ops.md §35). A short macOS account name.
   */
  PYTHON_RUN_USER: optional(z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/)),
  /**
   * The sandboxed workers (#122): the dedicated, unprivileged macOS account the extractor, the document worker and
   * the export browser run as (a different uid than the server, the runtimes and PYTHON_RUN_USER). Each worker uses
   * it only after its startup self-check passes; until then — and without this — it runs in the same-uid sandbox
   * and the admin status says so (docs/ops.md §41). A short macOS account name.
   */
  WORKER_RUN_USER: optional(z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/)),
  /** Where `pnpm skills:install` looks for the admin's skills (PRD D5), `:`-separated. */
  SKILL_SOURCES: optional(z.string()),
  /**
   * Web search providers tried in order (#50), comma-separated: `google` (the installed search-google skill —
   * Google results through the Serper API, #171; needs SERPER_API_KEY, each search costs a credit, skipped while
   * not installed or without the key), `duckduckgo` (its HTML results page — real article links, but not an
   * official API and sometimes answered with a bot check; see docs/decisions/isolation.md "웹 검색·가져오기 (#50)")
   * and `google-news` (the installed google-news-search-skill — news only, and its links are Google redirect pages
   * web_fetch cannot read). Default: all three, in that order.
   */
  WEB_SEARCH_PROVIDERS: optional(
    z.string().regex(/^(google|google-news|duckduckgo)(,(google|google-news|duckduckgo))*$/, {
      message: "WEB_SEARCH_PROVIDERS must list google, google-news and/or duckduckgo, comma-separated",
    }),
  ),
  /**
   * Browser for PNG/PDF export (#51): an absolute path to Playwright's `chrome-headless-shell`. Unset = the newest
   * one in Playwright's cache (`pnpm exec playwright install --only-shell chromium`); none = export unavailable.
   */
  EXPORT_BROWSER: optional(
    z.string().refine((p) => path.isAbsolute(p), { message: "EXPORT_BROWSER must be an absolute path" }),
  ),
  /**
   * `cloudflared`'s metrics server for the admin's tunnel status (#35): `http://127.0.0.1:<port>` or
   * `http://[::1]:<port>` only (cloudflared `--metrics 127.0.0.1:<port>`). Unset = "미설정".
   */
  CLOUDFLARED_METRICS: optional(
    z.string().refine((v) => parseMetricsAddress(v) !== undefined, {
      message:
        "CLOUDFLARED_METRICS must be http://127.0.0.1:<port> or http://[::1]:<port> (loopback IP, no path)",
    }),
  ),
  /**
   * Context builder (#45, FR-3.6, docs/ops.md §27): a conversation is summarised once a fresh session's context
   * reaches this share of the model's window (default 0.7), and the last this-many messages always stay as they are
   * (default 6).
   */
  CONTEXT_SUMMARY_RATIO: optional(z.coerce.number().min(0.3).max(0.95)),
  CONTEXT_RECENT_MESSAGES: optional(z.coerce.number().int().min(2).max(50)),
  /**
   * Public artifact links (#204, docs/ops.md §49): `/artifact/<token>` served without Access or an app login. Off
   * unless explicitly "1" — and the Cloudflare Access Bypass application for `/artifact/` must exist too.
   */
  PUBLIC_LINKS_ENABLED: z.enum(["0", "1"]).default("0"),
  /**
   * 토론 (#665, docs/decisions/discussion.md): whether a new one may be started — off unless explicitly "1". Off, what
   * is stored is still read and an approved one goes on to its end.
   */
  DISCUSSION_ENABLED: z.enum(["0", "1"]).default("0"),
  /** Temporary access code for the /gate page until Cloudflare Access is configured. Unset = no gate. */
  TEMP_GATE_CODE: optional(
    z.string().regex(/^\S{8,64}$/, { message: "TEMP_GATE_CODE must be 8–64 characters without spaces" }),
  ),
});

/** A `WEB_SEARCH_PROVIDERS` name (web/service.ts `SEARCH_PROVIDER_NAMES`). */
type WebSearchProvider = "google" | "google-news" | "duckduckgo";

export type Config = {
  env: "development" | "production" | "test";
  host: string;
  port: number;
  dataDir: string;
  masterKeyPath: string;
  /** Backup folder (#37); undefined = backups off (tests without BACKUP_DIR). */
  backupDir?: string | undefined;
  diagStream: boolean;
  fakeRuntime: boolean;
  /** FAKE_RUNTIME_CODEX=1 (with FAKE_RUNTIME=1): the scripted runtime as "Codex" too (#53). */
  fakeCodex: boolean;
  /** FAKE_MEETING_HOLD=1 (with FAKE_RUNTIME=1): a meeting's end waits at the e2e gates (#273 stage ④). */
  fakeMeetingHold: boolean;
  /** FAKE_EXTRACT_HOLD=1 (with FAKE_RUNTIME=1): a `hold-…` file's extraction waits 30 s (#372 e2e). */
  fakeExtractHold: boolean;
  /** FAKE_MAP_SDK=1 (with FAKE_RUNTIME=1): the map frame loads the scripted stand-in of the map script (#362). */
  fakeMapSdk: boolean;
  /** NCP_MAPS_CLIENT_ID (#362): the browser key of the answer's map; undefined = no map (lists only). Never log it. */
  mapsClientId?: string | undefined;
  /** `ISOLATION_IN_PROCESS_FOR_TESTS=1` (never in production — `loadConfig` refuses it). */
  isolationInProcessForTests: boolean;
  tempGateCode?: string | undefined;
  publicHost: string;
  /** `PUBLIC_LINKS_ENABLED=1` (#204): public artifact links are offered and served. */
  publicLinks: boolean;
  /** `DISCUSSION_ENABLED=1` (#665): a 토론 may be started, answered and approved. */
  discussion: boolean;
  /** Present when Cloudflare Access is configured. */
  access?: { teamDomain: string; aud: string } | undefined;
  adminEmail: string;
  /** Absolute path of the rotated log file; undefined = stdout. */
  logFile?: string | undefined;
  /** Legacy Claude Code credentials for the one-time import (secrets — never log this object). */
  claude?: { apiKey?: string | undefined; oauthToken?: string | undefined } | undefined;
  /** Legacy Codex credential for the one-time import (secret — never log this object). */
  codex?: { apiKey: string } | undefined;
  /** Interpreter for python skills (validated when the MCP service starts). */
  skillPython?: string | undefined;
  /** ffmpeg for `audio_transcribe` (#173); undefined = Homebrew's default path. */
  audioFfmpeg?: string | undefined;
  /** `python_run` is offered (#47, `PYTHON_RUN=1`). */
  pythonRun: boolean;
  /** The dedicated account `python_run` runs as (#47 round 2); undefined = not configured. */
  pythonRunUser?: string | undefined;
  /** The dedicated account the sandboxed workers run as (#122); undefined = not configured (same-uid sandbox). */
  workerRunUser?: string | undefined;
  /** Folders `pnpm skills:install` copies skills from. */
  skillSources: string[];
  /**
   * Per-skill secrets (`SKILL_SECRET_NAMES`, e.g. ALPHAVANTAGE_API_KEY, OPENDART_API_KEY) from `.env`. Each goes
   * only into the processes of the skills that declare it (never log this object).
   */
  skillSecrets: Record<string, string>;
  /** Browser executable for PNG/PDF export (#51); undefined = look in Playwright's cache. */
  exportBrowser?: string | undefined;
  /** Web search providers in the order they are tried (#50). */
  webSearchProviders: WebSearchProvider[];
  /** `cloudflared`'s loopback metrics server (#35); undefined = not configured. */
  tunnelMetrics?: MetricsAddress | undefined;
  /** Context builder limits (#45) that were set; the rest keep their defaults (runtime/context.ts). */
  context: { summaryRatio?: number; recentMessages?: number };
};

/** A secret value: printable ASCII, no spaces (API keys). */
const SECRET = /^[\x21-\x7e]{8,512}$/;

function skillSecrets(source: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SKILL_SECRET_NAMES) {
    const v = source[name];
    if (v === undefined || v === "") continue;
    if (!SECRET.test(v)) throw new Error(`Invalid configuration — ${name} must be a key without spaces`);
    out[name] = v;
  }
  return out;
}

/** Parses and validates settings. Throws with a readable message on invalid input. */
export function loadConfig(
  source: Record<string, string | undefined> = process.env,
  baseDir: string = REPO_ROOT,
): Config {
  const parsed = ConfigSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration — ${issues}`);
  }
  const c = parsed.data;
  if (!c.CF_ACCESS_TEAM_DOMAIN !== !c.CF_ACCESS_AUD)
    throw new Error("Invalid configuration — set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD, or neither");
  if (c.NODE_ENV === "production" && c.ISOLATION_IN_PROCESS_FOR_TESTS === "1")
    throw new Error(
      "Invalid configuration — ISOLATION_IN_PROCESS_FOR_TESTS is for tests and development only, never with NODE_ENV=production",
    );
  // Two accounts on purpose (#122): python runs code the model wrote, the workers hold family members' files.
  if (c.WORKER_RUN_USER !== undefined && c.WORKER_RUN_USER === c.PYTHON_RUN_USER)
    throw new Error(
      "Invalid configuration — WORKER_RUN_USER must be a different account than PYTHON_RUN_USER",
    );
  if (
    c.NODE_ENV === "production" &&
    (c.FAKE_RUNTIME === "1" || c.FAKE_RUNTIME_CODEX === "1") &&
    c.FAKE_RUNTIME_IN_PRODUCTION !== "e2e"
  )
    throw new Error(
      "Invalid configuration — FAKE_RUNTIME and FAKE_RUNTIME_CODEX are for development and the e2e run only, never with NODE_ENV=production (the e2e run sets FAKE_RUNTIME_IN_PRODUCTION=e2e)",
    );
  // The e2e run never starts with an external key (#312, S3; the list: external-keys.ts): checked here, before anything
  // is opened or set up — by name only, never a value.
  if (c.FAKE_RUNTIME_IN_PRODUCTION === "e2e") {
    const keys = EXTERNAL_KEY_NAMES.filter((name) => !!source[name]);
    if (keys.length)
      throw new Error(`Invalid configuration — the e2e run takes no external keys; set: ${keys.join(", ")}`);
  }
  // A production server never runs on an example address or admin (#401): unset falls back to the example, so this
  // catches both. By name only, never the value.
  if (c.NODE_ENV === "production") {
    const names = [
      ...(isExampleDomain(c.PUBLIC_HOST) ? ["PUBLIC_HOST"] : []),
      ...(isExampleDomain(c.ADMIN_EMAIL.slice(c.ADMIN_EMAIL.lastIndexOf("@") + 1)) ? ["ADMIN_EMAIL"] : []),
    ];
    if (names.length)
      throw new Error(
        `설정 오류 — 운영 모드에는 실제 값이 필요해요. .env에서 고칠 설정: ${names.join(", ")} (없거나 예시 값이에요. docs/ops.md §43.4)`,
      );
  }
  const dataDir = path.resolve(baseDir, c.DATA_DIR);
  const masterKeyPath = path.resolve(baseDir, c.MASTER_KEY_PATH);
  if (isInside(masterKeyPath, dataDir)) {
    throw new Error(
      "Invalid configuration — MASTER_KEY_PATH must be outside DATA_DIR (backups must not contain the key)",
    );
  }
  const backupDir =
    c.BACKUP_DIR !== undefined
      ? path.resolve(baseDir, c.BACKUP_DIR)
      : c.NODE_ENV === "test"
        ? undefined
        : path.join(os.homedir(), "agentlee-backups");
  if (backupDir !== undefined) {
    if (isInside(backupDir, dataDir) || isInside(dataDir, backupDir))
      throw new Error(
        "Invalid configuration — BACKUP_DIR must be outside DATA_DIR (a restore replaces DATA_DIR) and must not contain it",
      );
    if (isInside(masterKeyPath, backupDir))
      throw new Error("Invalid configuration — BACKUP_DIR must not contain the master key (MASTER_KEY_PATH)");
    if (isInside(backupDir, REPO_ROOT))
      throw new Error("Invalid configuration — BACKUP_DIR must be outside the repository");
  }
  return {
    env: c.NODE_ENV,
    host: c.HOST,
    port: c.PORT,
    dataDir,
    masterKeyPath,
    backupDir,
    diagStream: c.DIAG_STREAM === "1",
    fakeRuntime: c.FAKE_RUNTIME === "1",
    fakeCodex: c.FAKE_RUNTIME === "1" && c.FAKE_RUNTIME_CODEX === "1",
    fakeMeetingHold: c.FAKE_RUNTIME === "1" && c.FAKE_MEETING_HOLD === "1",
    fakeExtractHold: c.FAKE_RUNTIME === "1" && c.FAKE_EXTRACT_HOLD === "1",
    fakeMapSdk: c.FAKE_RUNTIME === "1" && c.FAKE_MAP_SDK === "1",
    mapsClientId: c.NCP_MAPS_CLIENT_ID,
    isolationInProcessForTests: c.ISOLATION_IN_PROCESS_FOR_TESTS === "1" && c.NODE_ENV !== "production",
    tempGateCode: c.TEMP_GATE_CODE,
    publicHost: c.PUBLIC_HOST,
    publicLinks: c.PUBLIC_LINKS_ENABLED === "1",
    discussion: c.DISCUSSION_ENABLED === "1",
    access:
      c.CF_ACCESS_TEAM_DOMAIN && c.CF_ACCESS_AUD
        ? { teamDomain: c.CF_ACCESS_TEAM_DOMAIN, aud: c.CF_ACCESS_AUD }
        : undefined,
    adminEmail: c.ADMIN_EMAIL.toLowerCase(),
    logFile: c.LOG_FILE ? path.resolve(baseDir, c.LOG_FILE) : undefined,
    claude:
      c.CLAUDE_API_KEY || c.CLAUDE_OAUTH_TOKEN
        ? { apiKey: c.CLAUDE_API_KEY, oauthToken: c.CLAUDE_OAUTH_TOKEN }
        : undefined,
    codex: c.CODEX_API_KEY ? { apiKey: c.CODEX_API_KEY } : undefined,
    skillPython: c.SKILL_PYTHON,
    audioFfmpeg: c.AUDIO_FFMPEG,
    pythonRun: c.PYTHON_RUN === "1",
    pythonRunUser: c.PYTHON_RUN_USER,
    workerRunUser: c.WORKER_RUN_USER,
    skillSources: (
      c.SKILL_SOURCES ??
      [path.join(os.homedir(), ".agents", "skills"), path.join(os.homedir(), ".claude", "skills")].join(":")
    )
      .split(":")
      .filter(Boolean)
      .map((p) => path.resolve(baseDir, p)),
    skillSecrets: skillSecrets(source),
    exportBrowser: c.EXPORT_BROWSER,
    tunnelMetrics: c.CLOUDFLARED_METRICS ? parseMetricsAddress(c.CLOUDFLARED_METRICS) : undefined,
    context: {
      ...(c.CONTEXT_SUMMARY_RATIO !== undefined ? { summaryRatio: c.CONTEXT_SUMMARY_RATIO } : {}),
      ...(c.CONTEXT_RECENT_MESSAGES !== undefined ? { recentMessages: c.CONTEXT_RECENT_MESSAGES } : {}),
    },
    webSearchProviders: [
      ...new Set(
        (c.WEB_SEARCH_PROVIDERS ?? "google,duckduckgo,google-news").split(",") as WebSearchProvider[],
      ),
    ],
  };
}
