import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import fastifyStatic from "@fastify/static";
import type { JWTVerifyGetKey } from "jose";
import {
  APP_BUILD_HEADER,
  AUDIO_SKILL,
  buildIdFromHtml,
  YOUTUBE_EGRESS_HOSTS,
  type HealthResponse,
} from "@agentlee/shared";
import { createAccessVerifier } from "./auth/access-jwt.js";
import { registerCsrf, registerSession, registerTrustBoundary } from "./auth/plugin.js";
import { registerAuthRoutes, type AuthRouteOptions } from "./auth/routes.js";
import { UserStore } from "./auth/users.js";
import { installRouteRules, registerResourceCheck } from "./authz/resources.js";
import { registerAccountSettings, registerUserAdmin, type UserAdminOptions } from "./users/routes.js";
import { DefaultsService } from "./users/defaults.js";
import { registerAdminSystemRoutes, type SystemRouteOptions } from "./admin/routes.js";
import { AccessSyncService, type AccessSyncOptions } from "./access/service.js";
import { registerAccessRoutes } from "./access/routes.js";
import { BackupService, type BackupServiceOptions } from "./backup/backup.js";
import { FileWriteLock } from "./backup/lock.js";
import { registerBackupRoutes } from "./backup/routes.js";
import { ScheduleEngine, type ScheduleEngineOptions, type ScheduleHandler } from "./schedules/engine.js";
import { RuntimeScheduleHandler, scheduleUsable, ScheduleWarnings } from "./schedules/handler.js";
import { registerScheduleRoutes } from "./schedules/routes.js";
import { compactOnce } from "./secrets/compact.js";
import { fixtureFinanceWorker } from "./runtime/fake-finance.js";
import { ScheduleStore } from "./schedules/store.js";
import { ScheduleProposalStore } from "./schedules/proposals.js";
import { SkillSwitches } from "./mcp/switches.js";
import { registerConversationRoutes } from "./conversations/routes.js";
import { ConversationStore, settingsOf } from "./conversations/store.js";
import { RuntimeRegistry } from "./runtime/adapter.js";
import { FakeRuntime } from "./runtime/fake.js";
import { claudeFromStore } from "./runtime/claude-config.js";
import { codexFromStore } from "./runtime/codex-config.js";
import { importEnvConnections, pendingImportTests } from "./connections/import.js";
import { ChatgptTokenService, type TokenPost } from "./connections/chatgpt.js";
import { SubscriptionLoginService, type DeviceLoginProvider } from "./connections/login.js";
import { cleanupLeftoverLogins, CodexDeviceLogin, type ProcessIdentity } from "./runtime/codex-login.js";
import { registerConnectionRoutes } from "./connections/routes.js";
import { ConnectionService } from "./connections/service.js";
import { ConnectionStore } from "./connections/store.js";
import { ConnectionTester } from "./connections/tester.js";
import { UsageStore } from "./usage/store.js";
import { registerUsageRoutes } from "./usage/routes.js";
import { UsageService, type UsageServiceOptions } from "./usage/service.js";
import { DEFAULT_TIME_ZONE } from "./notifications/quiet.js";
import {
  CLAUDE_EGRESS_HOSTS,
  CODEX_CHATGPT_EGRESS_HOSTS,
  CODEX_EGRESS_HOSTS,
  CODEX_LOGIN_EGRESS_HOSTS,
  EgressService,
} from "./isolation/egress.js";
import { registerRunRoutes } from "./runtime/routes.js";
import { RunManager, type RunManagerOptions } from "./runtime/runs.js";
import type { runIsolated } from "./isolation/sandbox.js";
import { McpTokens } from "./isolation/tokens.js";
import { McpService, type McpServiceOptions } from "./mcp/service.js";
import { mcpOptionsFromConfig, registerSkillRoutes } from "./mcp/routes.js";
import { SourceStore } from "./web/sources.js";
import { CitationStore } from "./citations/store.js";
import { fixtureImages, fixtureWebWorker } from "./runtime/fake-citations.js";
import { ArtifactStore } from "./artifacts/store.js";
import { registerArtifactRoutes, type AppPage } from "./artifacts/routes.js";
import { findBrowser, onRenderReapIncomplete, startRenderSweeps } from "./artifacts/browser.js";
import { diagramBundle } from "./artifacts/diagrams.js";
import { Renderer } from "./artifacts/export.js";
import { MOTION_VIDEO_LIMITS, MotionVideos } from "./artifacts/motion-video.js";
import { registerSourceRoutes } from "./web/routes.js";
import { registerReferenceRoutes } from "./references/routes.js";
import { FileStore, type FileStoreOptions } from "./files/store.js";
import { registerFileRoutes } from "./files/routes.js";
import { SharePolicy } from "./shares/projection.js";
import { registerShareRoutes } from "./shares/routes.js";
import { PublicLinkStore } from "./public-links/store.js";
import { registerPublicLinkRoutes, type PublicLinkLimits } from "./public-links/routes.js";
import { ShareStore } from "./shares/store.js";
import { ForkService } from "./shares/fork.js";
import { notifyResultSubscribers } from "./shares/notify.js";
import { DocGenService } from "./docgen/service.js";
import { DocSlots } from "./docgen/slots.js";
import { docRunnerKind, inProcessDocRunner, sandboxedDocRunner, type DocRunner } from "./docgen/runner.js";
import {
  extractorKind,
  FileExtracts,
  inProcessExtractor,
  ocrCapability,
  sandboxedExtractor,
  type ExtractRunner,
  type FileExtractsOptions,
  type OcrCapability,
} from "./files/extract.js";
import { FileTools } from "./files/text.js";
import { BigUploads, type BigUploadsOptions } from "./files/big-upload.js";
import { inProcessUnzipper, sandboxedUnzipper, ZipIntake, type UnzipRunner } from "./files/zip.js";
import { pythonRuntimeEnv, scratchpadState, type ScratchpadState } from "./python/packages.js";
import { sandboxedPythonRunner, type PythonRunner } from "./python/runner.js";
import { PythonScratchpad, removeTree } from "./python/service.js";
import { audioState, type AudioState } from "./audio/packages.js";
import { fillShaders, sandboxedAudioRunner, type AudioRunner } from "./audio/runner.js";
import { Shaders } from "./audio/shaders.js";
import { AudioFallbackSwitch, AudioTranscriber, makeAudioWorkdir } from "./audio/service.js";
import { Dictation, registerDictationRoutes, type DictationOptions } from "./audio/dictation.js";
import { openRouterClient, type FallbackClient } from "./audio/openrouter.js";
import { registerAudioRoutes } from "./audio/routes.js";
import { OpenRouterKeys } from "./media/keys.js";
import { MediaSettingsStore } from "./media/settings.js";
import { MediaBudget } from "./media/budget.js";
import { MediaAdminService } from "./media/service.js";
import { registerMediaRoutes } from "./media/routes.js";
import { fixtureOpenRouterFetch, fixtureSpeechAudio } from "./media/fixture.js";
import { MediaGenerator } from "./media/generate.js";
import { MediaRecovery, MediaSettler } from "./media/settle.js";
import { sandboxedUpright, type Upright } from "./media/upright.js";
import { VideoJobs, type VideoJobsOptions } from "./media/video-jobs.js";
import { fixtureVideoProbe, sandboxedVideoProbe, type VideoProbe } from "./media/video-probe.js";
import { registerVideoRoutes } from "./media/video-routes.js";
import { ComposeJobs, type ComposeJobsOptions } from "./media/compose-jobs.js";
import { fixtureComposer, sandboxedComposer, type Composer } from "./media/compose-run.js";
import { registerComposeRoutes } from "./media/compose-routes.js";
import { sandboxedSpeechAudio, sweepSpeechScratch, type SpeechAudio } from "./media/speech-audio.js";
import type { SpeechSplitLimits } from "./media/speech-split.js";
import { youtubeState, type YoutubeState } from "./youtube/packages.js";
import { sandboxedYoutubeRunner, type YoutubeRunner } from "./youtube/runner.js";
import { YoutubeAudioFetcher } from "./youtube/service.js";
import { accountFromConfig, type ProbeRunner } from "./python/account.js";
import { workerAccountFromConfig, type WorkerKind } from "./workers/account.js";
import { accountOrSandboxDocRunner } from "./workers/docgen.js";
import { extractorPdfReader } from "./web/pdf.js";
import {
  figureOf,
  fixtureImageDecoder,
  sandboxedImageDecoder,
  sweepWebImageScratch,
  WebImageStore,
  type ImageDecoder,
} from "./web/images.js";
import { accountOrSandboxExtractor } from "./workers/extract.js";
import {
  computeFingerprints,
  defaultFingerprintSources,
  installedFingerprints,
  kindFingerprint,
  type WorkerFingerprints,
} from "./workers/bundle.js";
import { sweepWorkerScratch } from "./workers/run.js";
import {
  docJobCheck,
  extractJobCheck,
  renderJobCheck,
  selfCheckWorker,
  WorkerGates,
} from "./workers/selfcheck.js";
import { AccountSelfCheckGate, selfCheckAccount, type SelfCheckResult } from "./python/selfcheck.js";
import { storagePaths } from "./storage/paths.js";
import type { Db } from "./db/client.js";
import { SettingsStore } from "./db/settings-store.js";
import { KEY_LEN } from "./crypto/secrets.js";
import { registerNotificationRoutes } from "./notifications/routes.js";
import { NotificationService, type NotificationServiceOptions } from "./notifications/service.js";
import { loadOrCreateVapidKeys } from "./notifications/vapid.js";
import { AppEvents } from "./events.js";
import { isApiPath, isApiRequest, isArtifactPath, isPublicLinkPath, routerPath } from "./paths.js";
import { MERMAID_FRAME_PATH, registerMermaidFrame } from "./mermaid-frame.js";
import { FAKE_MAP_SDK_PATH, MAP_FRAME_PATH, registerMapFrame } from "./map-frame.js";
import type { Config } from "./config.js";
import { registerDiag, type DiagOptions } from "./diag.js";
import { isGatePath, registerGate, type GateOptions } from "./gate.js";
import { BASE_HEADERS } from "./headers.js";
import { logEvent, loggerOptions, rotatingFile } from "./logging.js";
import { ErrorLog } from "./observability/errors.js";
import { classifyError, registerRoutePattern } from "./observability/policy.js";
import { registerErrorHandling, registerErrorRoutes } from "./observability/routes.js";
import { registerResponseScrub, scrubResponse } from "./secrets/http.js";
import { StoredRescrub, type RescrubOptions } from "./secrets/rescrub.js";
import { ConversationPurge, JOBS_START_MS, type PurgeOptions } from "./conversations/purge.js";
import { MeetingService, MeetingSwitch, type MeetingLimits } from "./meetings/service.js";
import { registerMeetingRoutes } from "./meetings/routes.js";
import { fixtureAudioState, fixtureLiveWorker, fixtureMeetingRunner } from "./meetings/fixture.js";
import type { TranslationLimits } from "./meetings/translate.js";
import { sandboxedLiveWorker, type LiveWorkerFactory } from "./meetings/live-worker.js";
import type { Speech, unsaid } from "./meetings/provisional.js";
import { MemoryDocs } from "./memory/service.js";
import { claimIfStale, linkMemoryDeletion, reclaimStaleSessions } from "./memory/linkage.js";
import { registerMemoryRoutes } from "./memory/routes.js";
import { MemoryProposals } from "./memory/proposals.js";
import { registerMemoryProposalRoutes } from "./memory/proposal-routes.js";
import { DreamingStore } from "./dreaming/store.js";
import { DreamingRunner } from "./dreaming/runner.js";
import { DreamingEngine } from "./dreaming/engine.js";
import { registerDreamingRoutes } from "./dreaming/routes.js";
import { ResearchEngine, type ResearchEngineDeps } from "./research/engine.js";
import { registerResearchRoutes } from "./research/routes.js";
import { ResearchStore } from "./research/store.js";
import { primeStoredSecrets, registerConfigSecrets } from "./secrets/sources.js";

const VERSION = "0.0.0";
const here = path.dirname(fileURLToPath(import.meta.url));
/** Built SPA (apps/web/dist), resolved from apps/server/{src,dist}. */
export const DEFAULT_WEB_DIST = path.resolve(here, "../../web/dist");
const WEB_ROOT = path.resolve(here, "../../web");

/** Content-Security-Policy for app pages in production. Dev mode skips it because Vite HMR needs inline scripts. */
export const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

export { isApiPath };

declare module "fastify" {
  interface FastifyInstance {
    /**
     * 새 버전 안내 (#262): the build of the web app this server serves — its entry file name, read from the built
     * `index.html` — sent on every `/api` answer as `X-App-Build`. Undefined without a built UI (development, tests).
     */
    readonly appBuild: string | undefined;
    /** Accounts and sessions; undefined when the app is built without a database (some tests). */
    users: UserStore | undefined;
    appEvents: AppEvents;
    conversations: ConversationStore | undefined;
    runs: RunManager | undefined;
    mcp: McpService | undefined;
    /** Recent errors (admin, #46); undefined without a database. */
    errors: ErrorLog | undefined;
    /** Inbox, quiet hours and web push (#34); undefined without a database. Publishing points call `publish`. */
    notifications: NotificationService | undefined;
    /** Runtime connections (#17); undefined without a database. */
    connections: ConnectionService | undefined;
    /** Artifacts (#27); undefined without a database. */
    artifacts: ArtifactStore | undefined;
    /** Public artifact links (#204); undefined without a database. */
    publicLinks: PublicLinkStore | undefined;
    /** Usage records (#44) and their price tables (#32); undefined without a database. */
    usageStore: UsageStore | undefined;
    /** Usage screens and the daily cost check (#32); undefined without a database. */
    usage: UsageService | undefined;
    /**
     * 미디어 생성 (#238): the OpenRouter key resolver, the admin's settings and the per-user daily budget (stage 2–3
     * tools read these); undefined without a database.
     */
    media:
      | {
          keys: OpenRouterKeys;
          settings: MediaSettingsStore;
          budget: MediaBudget;
          admin: MediaAdminService;
          tools: MediaGenerator;
          settler: MediaSettler;
          recovery: MediaRecovery;
          /** 영상 생성 (#238 stage 3): the cards and the job engine. */
          video: VideoJobs;
          /** 멀티미디어 합성 (#238 stage 4): the jobs and their engine. */
          compose: ComposeJobs;
        }
      | undefined;
    /**
     * The data folder's file-write lock (#37): every writer of files under `files/`, `artifacts/` or `sources/`
     * writes inside `fileWrites.write()`, so a backup's snapshot of rows and files is from one moment.
     */
    fileWrites: FileWriteLock;
    /** Uploaded files (#22); undefined without a database. */
    files: FileStore | undefined;
    /** Big audio and video uploads under way (#376); undefined without a database. */
    bigUploads: BigUploads | undefined;
    /** Text extraction of uploads (#48); undefined without a database. */
    fileExtracts: FileExtracts | undefined;
    /** Daily backups (#37); undefined without BACKUP_DIR or with an in-memory database. */
    backups: BackupService | undefined;
    /** Background rescrub of stored rows when a secret is registered (round 25); undefined without a database. */
    storedRescrub: StoredRescrub | undefined;
    /**
     * Schedules (#33): the store, the engine (#56: the real handler unless a test brings its own) and the connection
     * warnings (FR-11.8). undefined without a database.
     */
    schedules:
      | { store: ScheduleStore; engine: ScheduleEngine | undefined; warnings: ScheduleWarnings | undefined }
      | undefined;
    /** Schedules proposed by `schedule_create` (#55); undefined without a database. */
    scheduleProposals: ScheduleProposalStore | undefined;
    /** What deleting a conversation does beyond its rows (#54): runtime session state, notifications, the WAL. */
    purge: ConversationPurge | undefined;
    /** 내 지침 (#144); undefined without a database. */
    memory: MemoryDocs | undefined;
    /** 대화 중 기억해줘 (#145): the tool's bundles (cards) and the setting; undefined without a database. */
    memoryProposals: MemoryProposals | undefined;
    /** 기억 정리 (#146); undefined without a database. */
    dreaming: { store: DreamingStore; engine: DreamingEngine; runner: DreamingRunner } | undefined;
    /** 깊이 조사 (#211); undefined without a database. */
    research: ResearchEngine | undefined;
    /** 회의록 모드 (#273); undefined without a database. */
    meetings: MeetingService | undefined;
  }
}

export type BuildOptions = {
  /** Directory of the built SPA. Defaults to apps/web/dist. */
  webDist?: string;
  /** Attach Vite in middleware mode (one port for UI + API in development). */
  vite?: boolean;
  logger?: boolean;
  /** Log destination (tests capture it). Implies logging on; otherwise LOG_FILE, else stdout. */
  logStream?: NodeJS.WritableStream;
  /** Timing overrides for the diagnostic stream (tests). The route exists only when config.diagStream is set. */
  diag?: DiagOptions;
  /** Rate-limit/clock overrides for the temporary gate (tests). Active only when config.tempGateCode is set. */
  gate?: Omit<GateOptions, "code">;
  /** Database for accounts and sessions. Without it nobody can sign in and private routes answer 401. */
  db?: Db;
  /** Access JWT key source override (tests sign with a local JWKS). */
  accessKeys?: JWTVerifyGetKey;
  /** Login rate-limit/clock overrides (tests). */
  auth?: AuthRouteOptions;
  events?: AppEvents;
  /**
   * PNG/PDF export (#51). Default: the sandboxed browser found by `findBrowser` (none in the test environment —
   * tests bring their own renderer).
   */
  renderer?: Pick<Renderer, "render">;
  /** A moving picture's MP4 (#758): its limits (tests). */
  motionLimits?: Partial<typeof MOTION_VIDEO_LIMITS>;
  /** Runtime adapters (tests pass FakeRuntime instances). Default: real adapters (#15/#16), FakeRuntime if FAKE_RUNTIME=1. */
  runtimes?: RuntimeRegistry;
  runs?: RunManagerOptions;
  /** MCP server overrides (tests: skill runner, clock). */
  mcp?: McpServiceOptions;
  /**
   * Web tool overrides (tests: an in-process worker, stub proxies and providers), merged into the web options
   * that hold the app's own source and citation stores.
   */
  web?: Partial<Omit<NonNullable<McpServiceOptions["web"]>, "sources" | "citations" | "images">>;
  /**
   * 답변 안 출처 이미지 (#307): the picture decoder (default: the sandboxed ffmpeg beside AUDIO_FFMPEG; the e2e server a
   * scripted one; tests none unless given).
   */
  webImageDecoder?: () => ImageDecoder | undefined;
  /** The picture decoder's clock (tests: its cached lookup expiring, #328 review r2). Default `Date.now`. */
  webImagesNow?: () => number;
  /** SSE timing overrides (tests). */
  sse?: { heartbeatMs?: number };
  /** User-admin overrides (tests). */
  userAdmin?: UserAdminOptions;
  /** Cloudflare Access sync (#36): the API base (tests: a loopback mock server), fetch, clock, retry wait. */
  accessSync?: AccessSyncOptions;
  /**
   * Master key for stored secrets (VAPID private key, push subscriptions). index.ts passes the real one; without
   * it (tests) an ephemeral key is used, which production refuses.
   */
  masterKey?: Buffer;
  /** Push transport / clock overrides (tests). */
  notifications?: NotificationServiceOptions;
  /** Connection test overrides (tests: a short timeout). */
  connectionTest?: { timeoutMs?: number };
  /**
   * Codex ChatGPT login (#18). `device`: how a device-code login is started (default: the pinned app-server in its
   * sandbox; tests script it); `tokenPost`: the token endpoint for refreshes (tests: a fake).
   */
  subscription?: {
    device?: DeviceLoginProvider;
    tokenPost?: TokenPost;
    /** Tests: how a left-over login process is identified (default: `ps`). */
    identify?: (pid: number) => ProcessIdentity | undefined;
    maxActiveLogins?: number;
  };
  /** Usage screens (#32): time zone and clock overrides (tests). */
  usage?: UsageServiceOptions;
  /** Dev-mode HMR WebSocket port (loopback only, separate from the app port). */
  hmrPort?: number;
  /** System status overrides (tests: the tunnel probe). */
  system?: Pick<SystemRouteOptions, "tunnel">;
  /**
   * Backups (#37): clock and test hooks. The daily schedule runs outside tests; `schedule: true` turns it on in a
   * test.
   */
  backup?: BackupServiceOptions & { schedule?: boolean };
  /** Uploads (#22): clock and test hooks. */
  files?: FileStoreOptions;
  /**
   * Document generation (#49): how the worker runs. Default: sandboxed (`sandboxedDocRunner`); in-process only with
   * the test switch `ISOLATION_IN_PROCESS_FOR_TESTS=1` outside production (`docRunnerKind`) or a test's own runner.
   */
  docs?: { runner?: DocRunner };
  /**
   * `python_run` (#47): how the code runs (default: the sandboxed interpreter, `sandboxedPythonRunner` — there is no
   * other way outside a test's own runner) and what this server can run (default: `scratchpadState` from SKILL_PYTHON
   * and the installed packages; in tests nothing, unless given).
   */
  /**
   * `audio_transcribe` (#173): how the steps run (default: the sandboxed ffmpeg and python, `sandboxedAudioRunner`),
   * what this server can run (default: `audioState` from SKILL_PYTHON, ffmpeg and `pnpm audio:install`; in tests
   * nothing, unless given) and the OpenRouter client (default: from OPENROUTER_API_KEY; tests mock it).
   */
  /**
   * `youtube_audio_fetch` (#191): how the steps run (default: the sandboxed yt-dlp and ffmpeg), what this server can
   * run (default: `youtubeState` from SKILL_PYTHON, ffmpeg and `pnpm youtube:install`; in tests nothing, unless
   * given) and its egress proxy (default: one for `YOUTUBE_EGRESS_HOSTS`; tests give a fake one).
   */
  youtube?: {
    runner?: YoutubeRunner;
    state?: () => YoutubeState;
    proxy?: () => Promise<{ url: string; port: number }>;
  };
  audio?: {
    runner?: AudioRunner;
    state?: () => AudioState;
    fallback?: FallbackClient;
  };
  /** Speech into the composer (#477): how it runs and what this server can run — defaults as the meetings' below. */
  dictation?: Partial<Omit<DictationOptions, "dataDir" | "allowed" | "log">>;
  /**
   * 회의록 모드 (#273): how the steps run (default: the sandboxed ffmpeg and python of `audio_transcribe`; the
   * FAKE_RUNTIME server a scripted one), what this server can run (default: `audioState`; in tests nothing, unless
   * given), `start`: run the worker as the lock-holding start does (`dataLock`), shorter waits, a clock, free space.
   */
  /** Tests: the connection store's clock (its usage limits recorded and compared) — the meetings' clock with it. */
  connectionsNow?: () => number;
  meetings?: {
    runner?: AudioRunner;
    /** Tests: the default runner over a scripted process, with a cache folder of the test's own (#291). */
    process?: { run: typeof runIsolated; cacheDir: () => string };
    state?: () => AudioState;
    start?: boolean;
    limits?: Partial<MeetingLimits>;
    now?: () => number;
    freeBytes?: (dataDir: string) => number;
    /** The live stream's own re-read (default 5 s, stage ③). */
    recheckMs?: number;
    /** 실시간 번역 (#287): its batches' limits (tests: no waits). */
    translation?: Partial<TranslationLimits>;
    /** #286: the provisional worker (default: the sandboxed `live.py`; FAKE_RUNTIME a scripted one; tests none). */
    liveWorker?: LiveWorkerFactory;
    /** #282: the confirmed units' speech check (default `speechIn`; tests: the scripted pieces' stand-in). */
    speech?: (pcm: Buffer) => Speech;
    /** #653: where a unit's answer has no words for its speech (default `unsaid`; tests: nowhere). */
    unsaid?: typeof unsaid;
  };
  /**
   * 미디어 생성 (#238): OpenRouter's answers (tests mock it; the FAKE_RUNTIME e2e run uses a scripted one — no
   * real call either way) and the budget's clock.
   */
  media?: {
    fetchImpl?: typeof fetch;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    /** Tests: run the start-up recovery as the lock-holding start does (`dataLock`). */
    recoverAtStart?: boolean;
    /** Tests: whether the recovery retries in the background. */
    recovery?: { background?: boolean };
    /**
     * Long speech (#248): the ffmpeg that measures (decodes) and joins the pieces (default: the sandboxed ones beside
     * AUDIO_FFMPEG; in tests none, unless given) and the piece sizing (tests: short pieces).
     */
    speechAudio?: () => SpeechAudio | undefined;
    split?: SpeechSplitLimits;
    /** What turns a photo upright (#743; default: the sandboxed ffmpeg; in tests none, unless given). */
    upright?: () => Upright | undefined;
    /**
     * 영상 생성 (#238 stage 3). `start`: run the job engine as the lock-holding start does (`dataLock`) — tests drive
     * it with `tick()`; `probe`: the MP4 check (default: the sandboxed ffprobe; in tests none, unless given);
     * `limits`: shorter waits.
     */
    video?: { start?: boolean; probe?: () => VideoProbe | undefined; limits?: VideoJobsOptions["limits"] };
    /**
     * 멀티미디어 합성 (#238 stage 4). `start`: run the job engine as the lock-holding start does (`dataLock`);
     * `composer`: ffmpeg/ffprobe (default: the sandboxed ones beside AUDIO_FFMPEG; in tests none, unless given);
     * `limits`: shorter waits.
     */
    compose?: {
      start?: boolean;
      composer?: () => Composer | undefined;
      limits?: ComposeJobsOptions["limits"];
    };
  };
  python?: {
    runner?: PythonRunner;
    state?: () => ScratchpadState;
    probe?: ProbeRunner;
    /** Tests: the account gate to use (to watch it), and a self-check to run in its place (runs even in tests). */
    gate?: AccountSelfCheckGate;
    selfCheck?: (signal: AbortSignal) => Promise<SelfCheckResult>;
  };
  /**
   * The sandboxed workers' account (#122). Tests: the gates to use (to watch or pre-verify them), and a self-check
   * to run in place of the real one (runs even in tests).
   */
  workers?: {
    gates?: WorkerGates;
    selfCheck?: (kind: WorkerKind, signal: AbortSignal) => Promise<SelfCheckResult>;
  };
  /**
   * Schedules (#33): the run handler (default: the real one, #56 — a turn in the schedule's result conversation),
   * engine timing overrides, and `start: true` to run the engine in a test (it runs by itself only in a server that
   * holds the data folder lock, `dataLock`).
   */
  schedules?: {
    handler?: ScheduleHandler;
    start?: boolean;
    engine?: ScheduleEngineOptions;
    now?: () => number;
    /** The real handler's test limits (#56): an attempt's conversation run timeout. */
    runtime?: { runTimeoutMs?: number };
  };
  /**
   * 기억 정리 (#146): a clock, the model call's time limit, and `start: true` to run the schedule in a test (it runs by
   * itself only in a server that holds the data folder lock).
   */
  dreaming?: { now?: () => number; timeoutMs?: number; start?: boolean; maxSleepMs?: number };
  /** 깊이 조사 (#211): tests bring a manual clock, other limits and a short SSE heartbeat. */
  research?: Partial<Pick<ResearchEngineDeps, "clock" | "limits" | "prompts">> & { heartbeatMs?: number };
  /**
   * The data folder lock this process holds (index.ts, `openStorageForWrite`, #37). The schedule engine starts only
   * with it and stops as soon as it is no longer held — it never runs on storage that is not this process's.
   */
  dataLock?: { held: () => boolean };
  /** Tests: the deletion jobs' retry timings and clock (#54), and their wait after the start (#470). */
  purge?: Pick<PurgeOptions, "retryMs" | "maxRetryMs" | "now" | "startMs">;
  /** Tests: public link rate limits and clock (#204). */
  publicLinks?: { limits?: Partial<PublicLinkLimits>; now?: () => number };
  /** Tests: the background rescrub's retry timings (the compaction's `VACUUM` retry included). */
  rescrub?: Pick<
    RescrubOptions,
    "retryMs" | "maxRetryMs" | "compactRetryMs" | "maxCompactRetryMs" | "delayMs"
  >;
  /**
   * Extraction (#48): the runner (default: the sandboxed worker), OCR (default: tesseract.js with the pinned
   * language data, `ocrCapability`) and a clock.
   */
  extract?: FileExtractsOptions & { runner?: ExtractRunner; ocr?: () => OcrCapability };
  /** Zips (#372): a test's own unpacking runner, clock and step hook (never set by a real server). */
  zips?: { runner?: UnzipRunner; now?: () => number; onFormatChecked?: () => void };
  /** Big uploads (#376): a test's limits, clock, free-space reading and failure hook (never set by a real server). */
  bigUploads?: Pick<BigUploadsOptions, "limits" | "now" | "freeBytes" | "fault" | "writeAt">;
};

/**
 * FAKE_EXTRACT_HOLD (the e2e run, #372 C7(b)): the extraction of a file named `hold-…` waits 30 seconds first — a
 * long extraction in the queue — or until that file is deleted (its test is done with it: the queue goes on at once,
 * so other specs of the run wait no longer than they must). Any other file, and every server without the switch,
 * extracts as before.
 */
function heldForE2e(runner: ExtractRunner, on: boolean, stored: (fileId: string) => boolean): ExtractRunner {
  if (!on) return runner;
  return async (job) => {
    if (job.file.name.startsWith("hold-"))
      await new Promise<void>((resolve) => {
        const end = () => {
          clearTimeout(t);
          clearInterval(gone);
          resolve();
        };
        const t = setTimeout(end, 30_000);
        const gone = setInterval(() => {
          if (!stored(job.file.id)) end();
        }, 250);
        job.signal.addEventListener("abort", end, { once: true });
      });
    return runner(job);
  };
}

/**
 * The database is DATA_DIR's own `agentlee.db`: the opened file, links resolved, is the plain file at that place
 * (review #102 — an `agentlee.db` that is a link to another database is not this folder's). Both as the disk spells
 * them: a name in other letter case is the same file (#470). By path, not inode: a hard link elsewhere is not it.
 * "memory" for an in-memory database, "other" for any other file.
 */
function databaseOf(db: Db, dataDir: string): "own" | "memory" | "other" {
  if (db.$client.memory) return "memory";
  try {
    const own = storagePaths(dataDir).db;
    const real = fs.realpathSync.native;
    return fs.lstatSync(own).isFile() && real(db.$client.name) === real(own) ? "own" : "other";
  } catch {
    return "other";
  }
}

/** Tests without a master key: one throwaway key per database, so rebuilding the app on it still decrypts. */
const ephemeralKeys = new WeakMap<Db, Buffer>();
function ephemeralKey(db: Db): Buffer {
  let key = ephemeralKeys.get(db);
  if (!key) ephemeralKeys.set(db, (key = crypto.randomBytes(KEY_LEN)));
  return key;
}

export async function buildApp(config: Config, opts: BuildOptions = {}): Promise<FastifyInstance> {
  // Review round 23: every secret this server holds is known before anything can produce output.
  registerConfigSecrets(config);
  /** Set once the built UI is attached (end of this function); every `/api` answer names it (#262). */
  let appBuild: string | undefined;
  const logOn = opts.logStream !== undefined || (opts.logger ?? config.env !== "test");
  const logDest = opts.logStream ?? (config.logFile ? rotatingFile(config.logFile) : undefined);
  const app = Fastify({
    logger: logOn ? loggerOptions(logDest) : false,
    // Errors Fastify raises before routing (bad percent-encoding, …) skip the error handler and every hook, and
    // their default body repeats the raw URL. Answer them with a fixed body and the usual security headers.
    frameworkErrors: (err, req, res) => {
      const reply = res as unknown as FastifyReply;
      logEvent(req.log, "info", "request.error", { err, errorCode: "bad_request", category: "client" });
      reply.headers(BASE_HEADERS).header("Cache-Control", "no-store");
      if (config.env === "production") reply.header("Content-Security-Policy", APP_CSP);
      if (appBuild && isApiPath(req.url)) reply.header(APP_BUILD_HEADER, appBuild);
      // #297 (PR #346 r6): past every hook — through the response hook's own check here (its fixed code never masked).
      reply.code(400).type("application/json; charset=utf-8");
      return reply.send(scrubResponse(reply, JSON.stringify({ error: "invalid_request" })));
    },
  });
  const startedAt = Date.now();
  /** The SPA's index.html for app routes the server answers itself (`/a/:id`); set once the UI is attached. */
  let appPage: AppPage = async () => undefined;

  // First, before any route exists: every route that could address a resource must declare its permission.
  installRouteRules(app);
  // Route patterns are what logs and the error list may name (observability/policy.ts).
  app.addHook("onRoute", (route) => registerRoutePattern(route.url));
  // Every JSON and text response is scrubbed of known secrets, whichever route made it (round 25).
  registerResponseScrub(app);

  // Read by openSse too (hijacked replies skip onSend).
  app.decorate("appBuild", { getter: () => appBuild });
  app.addHook("onSend", async (req, reply, payload) => {
    reply.headers(BASE_HEADERS);
    if (appBuild && isApiRequest(req)) reply.header(APP_BUILD_HEADER, appBuild);
    // A route that sets its own CSP keeps it (artifact originals, #27: a stricter, sandboxing one).
    if (config.env === "production" && !reply.hasHeader("Content-Security-Policy"))
      reply.header("Content-Security-Policy", APP_CSP);
    return payload;
  });

  const events = opts.events ?? new AppEvents();
  app.decorate("fileWrites", new FileWriteLock());
  const users = opts.db ? new UserStore(opts.db, events) : undefined;
  app.decorate("appEvents", events);
  app.decorate("users", users);
  app.decorate("conversations", opts.db ? new ConversationStore(opts.db) : undefined);
  const errors = opts.db ? new ErrorLog(opts.db) : undefined;
  app.decorate("errors", errors);
  if (errors) {
    // Retention must not depend on new errors arriving.
    const prune = setInterval(() => errors.prune(), 3600_000);
    prune.unref();
    app.addHook("onClose", async () => clearInterval(prune));
  }
  // Before any route or plugin, so every one inherits it: sanitised error bodies, logs and recent-error entries.
  registerErrorHandling(app, errors);
  const verifier = config.access
    ? createAccessVerifier({ ...config.access, ...(opts.accessKeys ? { keys: opts.accessKeys } : {}) })
    : undefined;

  // Hook order matters — all of these run before every route, static file and Vite middleware:
  // trust boundary (Host / Access JWT) → temporary code gate (edge only) → CSRF → session → route rules.
  registerTrustBoundary(app, { config, verifier });
  if (config.tempGateCode) registerGate(app, { ...opts.gate, code: config.tempGateCode });
  registerCsrf(app, config);
  registerSession(app, users);
  // After the login check: resource load + policy (404 / 403).
  registerResourceCheck(app);
  if (users) {
    registerAuthRoutes(app, { config, users, ...opts.auth });
    registerUserAdmin(app, users, opts.userAdmin);
    if (!opts.masterKey && config.env === "production") throw new Error("buildApp: master key required");
    const masterKey = opts.masterKey ?? ephemeralKey(opts.db!);
    // Stored rows are scrubbed again whenever a secret that may already be stored is registered (round 25) —
    // and once now, for everything registered at startup.
    // Old free space from before `secure_delete` (#111): compacted once, before anything is served or backed up.
    compactOnce(opts.db!, app.log);
    const storedRescrub = new StoredRescrub(opts.db!, {
      log: app.log,
      // 회의록 모드 (#273): each meeting masked whole, the words it holds back included.
      meetings: { remask: (id, o) => app.meetings?.remask(id, o) ?? false },
      // #297 (PR #346 r2): research jobs whose plan or checkpoint was replaced end failed — the engine is told.
      research: { lost: (ids) => app.research?.lost(ids) },
      ...opts.rescrub,
    });
    app.decorate("storedRescrub", storedRescrub);
    // #362 round 5: a message's place lists are read as stored once every registered value was applied to every row.
    app.conversations?.settlePlacesBy(() => storedRescrub.unsettled());
    app.addHook("onClose", async () => {
      storedRescrub.close();
      await storedRescrub.idle();
    });
    primeStoredSecrets(opts.db!, masterKey);
    storedRescrub.schedule({ all: true });
    const settingsStore = new SettingsStore(opts.db!, masterKey);
    // Cloudflare Access sync (#36): the user routes record what the Access list must follow.
    const accessSync = new AccessSyncService(opts.db!, users, settingsStore, events, {
      ...opts.accessSync,
      aud: config.access?.aud,
    });
    app.decorate("accessSync", accessSync);
    accessSync.start();
    app.addHook("onClose", async () => accessSync.close());
    registerAccessRoutes(app, { users, access: accessSync, config });
    // Runtime connections (#17): credentials encrypted with the master key, resolved per run by the adapters.
    const connectionStore = new ConnectionStore(
      opts.db!,
      masterKey,
      config.dataDir,
      opts.connectionsNow ? { now: opts.connectionsNow } : {},
    );
    // ChatGPT logins (#18): tokens refreshed by the server, never by a runtime process.
    const chatgptTokens = new ChatgptTokenService(connectionStore, {
      log: app.log,
      ...(opts.subscription?.tokenPost ? { post: opts.subscription.tokenPost } : {}),
    });
    const egressFor = (allow: readonly string[]) => {
      const egress = new EgressService({ allow });
      app.addHook("onClose", async () => egress.close());
      return egress;
    };
    const runtimes = opts.runtimes ?? new RuntimeRegistry();
    // FAKE_RUNTIME=1 (e2e, manual testing): the scripted runtime as "Claude Code", with the service default model
    // (Opus 5.5, D3) next to the fake ones so a user with nothing set starts where a real one would (#19).
    if (!opts.runtimes && config.fakeRuntime) {
      runtimes.register(
        new FakeRuntime({
          runTools: true,
          // FAKE_MEETING_HOLD=1 (the e2e run): the minutes run waits at its gate (#273 stage ④).
          ...(config.fakeMeetingHold ? { minutesGate: "meeting-minutes" } : {}),
          models: [
            {
              id: "fake-large",
              label: "Fake Large",
              efforts: ["low", "medium", "high"],
              defaultEffort: "medium",
            },
            { id: "fake-small", label: "Fake Small", efforts: [] },
            {
              id: "claude-opus-5-5",
              label: "Opus 5.5",
              efforts: ["low", "medium", "high"],
              defaultEffort: "high",
            },
            // 회의록 모드 실시간 번역 (#287): the translation model, so a meeting can be translated end to end (scripted —
            // never a real model). Not `cheap`: summaries stay on the run's model as before.
            {
              id: "claude-haiku-5-5",
              label: "Haiku 5.5",
              efforts: ["low", "medium", "high"],
              defaultEffort: "low",
            },
          ],
        }),
      );
      // FAKE_RUNTIME_CODEX=1 too: the same scripted runtime as "Codex" (#53: a runtime switch end to end).
      if (config.fakeCodex)
        runtimes.register(
          new FakeRuntime({
            id: "codex",
            runTools: true,
            // (Its one model is its cheap one too: what is written beside the chat stays on it, #668.)
            models: [{ id: "fake-codex", label: "Fake Codex", efforts: [], cheap: true }],
          }),
        );
    } else if (!opts.runtimes) {
      // Runtime CLIs reach the internet only through an egress proxy (allow-listed API hosts, no private
      // addresses) — one per runtime and way of signing in, so each reaches only its own provider's hosts.
      // Both real runtimes are always there; whether a user can run one depends on their connections (#17).
      // Tests bring their own runtimes (opts.runtimes) and never start a real CLI.
      if (config.env !== "test") {
        runtimes.register(claudeFromStore(connectionStore, users, egressFor(CLAUDE_EGRESS_HOSTS)));
        runtimes.register(
          codexFromStore(connectionStore, users, egressFor(CODEX_EGRESS_HOSTS), {
            tokens: chatgptTokens,
            egress: egressFor(CODEX_CHATGPT_EGRESS_HOSTS),
          }),
        );
      }
    }
    // Our MCP server (#43): its own loopback port, started on the first run of a runtime that uses tools.
    const mcpTokens = new McpTokens();
    // Usage records (#44): replies and connection tests write here, keyed on run and attempt. Each write is costed
    // from the current price table (#32) and then checked against the daily cost threshold (notify only).
    // The daily cost notification goes to every active admin (the inbox re-checks the role before sending).
    const usageService = new UsageService(
      opts.db!,
      settingsStore,
      (amountUsd, thresholdUsd, pastDay) => {
        for (const admin of connectionStore.admins())
          notifications.publish(admin, {
            kind: "daily_cost",
            amountUsd,
            thresholdUsd,
            url: "/admin",
            ...(pastDay ? { pastDay } : {}),
          });
      },
      app.log,
      { timeZone: DEFAULT_TIME_ZONE, ...opts.usage },
    );
    // One media clock (#251 r3): the media rows (reserve, update, recovery), the budget, the generator and the
    // late-cost settler all read it — whichever of `media.now` / `usage.now` a test gives.
    const mediaNow = opts.media?.now ?? opts.usage?.now ?? Date.now;
    const usage = new UsageStore(opts.db!, opts.usage?.now ?? Date.now, {
      onRecorded: (at) => usageService.checkDailyCost(at),
      mediaNow,
    });
    app.decorate("usageStore", usage);
    // 미디어 생성 (#238 stage 1): the admin's OpenRouter key (else .env's), models, limits and the daily budget.
    const openRouterKeys = new OpenRouterKeys(settingsStore, config.skillSecrets.OPENROUTER_API_KEY);
    const mediaSettings = new MediaSettingsStore(settingsStore);
    // Never openrouter.ai from the FAKE_RUNTIME (e2e) server: a scripted OpenRouter there (also for the audio fallback).
    const mediaFetchImpl =
      opts.media?.fetchImpl ?? (config.fakeRuntime ? fixtureOpenRouterFetch() : undefined);
    const mediaFetch = mediaFetchImpl ? { fetchImpl: mediaFetchImpl } : {};
    // video_generate (#238 stage 3): its cards and jobs (made below; the generator and the admin's writes ask for it).
    const videoRef: { jobs?: VideoJobs } = {};
    const composeRef: { jobs?: ComposeJobs; composer?: () => Composer | undefined } = {};
    const mediaAdmin = new MediaAdminService({
      // Stage 4: the composition's local readiness, shown next to its switch.
      composeReadiness: () => composeRef.jobs?.readiness(),
      // A key or settings write expires the waiting video cards in its own transaction.
      changed: () => videoRef.jobs?.expireWaiting(),
      settings: settingsStore,
      transaction: (fn) => opts.db!.transaction(() => fn()),
      // One statement: the key and its check go together, or neither does.
      remove: (keys) =>
        void opts
          .db!.$client.prepare(`DELETE FROM settings WHERE key IN (${keys.map(() => "?").join(", ")})`)
          .run(...keys),
      keys: openRouterKeys,
      store: mediaSettings,
      ...mediaFetch,
    });
    const mediaBudget = new MediaBudget(opts.db!, () => mediaSettings.get(), usageService.timeZone, mediaNow);
    // The previous process's media reservations (#238 review r4–r5): only on the lock-holding server start
    // (`dataLock` — no other server uses this database), while the app is built, before any request: all `reserved`
    // rows are taken up in one transaction. If that fails the server still starts (chat wins over media
    // bookkeeping); new paid media calls are refused (`media_recovering`) while it is retried in the background.
    const mediaRecovery = new MediaRecovery({
      usage,
      log: app.log,
      ...(opts.dataLock ? { held: opts.dataLock.held } : {}),
      ...(opts.media?.recovery ?? {}),
    });
    if (opts.dataLock || opts.media?.recoverAtStart) mediaRecovery.runAtStart();
    app.addHook("preClose", async () => mediaRecovery.stop());
    // image_generate / speech_generate (#238 stage 2): offered while the kind is on (관리자 → 미디어 생성).
    // A photo turned upright before it is sent (#743): the same sandboxed ffmpeg, resolved per use.
    const upright =
      opts.media?.upright ??
      (config.env === "test" || config.fakeRuntime
        ? undefined
        : () => sandboxedUpright({ dataDir: config.dataDir, ffmpegPath: config.audioFfmpeg }));
    const mediaTools = new MediaGenerator({
      upright,
      video: () => videoRef.jobs,
      compose: () => composeRef.jobs,
      db: opts.db!,
      files: () => app.files,
      keys: openRouterKeys,
      settings: mediaSettings,
      budget: mediaBudget,
      usage,
      users,
      fetchImpl: mediaFetchImpl,
      secrets: config.skillSecrets,
      log: app.log,
      errors,
      keyGeneration: () => mediaAdmin.generation(),
      recovering: () => mediaRecovery.recovering(),
      ...(opts.media?.sleep ? { sleep: opts.media.sleep } : {}),
      // #248: resolved per call (ffmpeg may be installed or removed while the server runs).
      speechAudio:
        opts.media?.speechAudio ??
        (config.env === "test"
          ? () => undefined
          : config.fakeRuntime
            ? // The e2e server: a scripted ffmpeg (measure, join) beside its scripted OpenRouter (no program runs).
              () => fixtureSpeechAudio(config.dataDir)
            : () => sandboxedSpeechAudio({ dataDir: config.dataDir, ffmpegPath: config.audioFfmpeg })),
      ...(opts.media?.split ? { split: opts.media.split } : {}),
      now: mediaNow,
    });
    // 영상 생성 (#238 stage 3): confirmation cards, then — approved — jobs polled, downloaded, checked and stored by
    // the engine, which only the lock-holding server runs (like the media recovery: no other server uses this
    // database). Without the engine nothing is approved (`video_engine_unavailable`).
    const videoProbe =
      opts.media?.video?.probe ??
      (config.env === "test"
        ? () => undefined
        : config.fakeRuntime
          ? // The e2e server: a scripted probe beside its scripted OpenRouter (no program runs).
            () => fixtureVideoProbe(config.dataDir)
          : () => sandboxedVideoProbe({ dataDir: config.dataDir, ffmpegPath: config.audioFfmpeg }));
    const video = new VideoJobs({
      upright,
      db: opts.db!,
      files: () => app.files,
      conversations: app.conversations!,
      keys: openRouterKeys,
      settings: mediaSettings,
      budget: mediaBudget,
      usage,
      users,
      notifications: () => app.notifications,
      recovering: () => mediaRecovery.recovering(),
      filesPending: (conversationId) => mediaTools.filesPending(conversationId),
      probe: videoProbe,
      dataDir: config.dataDir,
      fetchImpl: mediaFetchImpl,
      secrets: config.skillSecrets,
      log: app.log,
      now: mediaNow,
      // The e2e server's scripted jobs move on with every poll: a second apart, not thirty.
      limits: { ...(config.fakeRuntime ? { pollMs: 1000, tickMs: 500 } : {}), ...opts.media?.video?.limits },
    });
    videoRef.jobs = video;
    registerVideoRoutes(app, video, app.conversations!);
    if (opts.dataLock || opts.media?.video?.start) app.addHook("onReady", async () => video.start());
    app.addHook("preClose", async () => video.stop());
    // 멀티미디어 합성 (#238 stage 4): `compose_video`'s jobs — run one at a time by the engine, which only the
    // lock-holding server runs (a restart interrupts what another process left). Without the engine it is not offered.
    const composer =
      opts.media?.compose?.composer ??
      (config.env === "test"
        ? () => undefined
        : config.fakeRuntime
          ? // The e2e server: a scripted composer (no program runs; the known-good MP4 after a few steps).
            (() => {
              const c = fixtureComposer(config.dataDir);
              return () => c;
            })()
          : () => sandboxedComposer({ dataDir: config.dataDir, ffmpegPath: config.audioFfmpeg }));
    const compose = new ComposeJobs({
      db: opts.db!,
      files: () => app.files,
      conversations: app.conversations!,
      settings: mediaSettings,
      users,
      notifications: () => app.notifications,
      composer,
      filesPending: (conversationId) => mediaTools.filesPending(conversationId),
      dataDir: config.dataDir,
      secrets: config.skillSecrets,
      log: app.log,
      now: mediaNow,
      ...(opts.media?.compose?.limits ? { limits: opts.media.compose.limits } : {}),
    });
    composeRef.jobs = compose;
    composeRef.composer = composer;
    registerComposeRoutes(app, compose, app.conversations!);
    if (opts.dataLock || opts.media?.compose?.start) app.addHook("onReady", async () => compose.start());
    app.addHook("preClose", async () => compose.stop());
    // Late cost settlement (#238 review r2): generations still waiting for their cost are looked up again with a
    // backoff, also after a restart. Not in tests (they drive `runOnce`).
    const mediaSettler = new MediaSettler({
      usage,
      keys: openRouterKeys,
      fetchImpl: mediaFetchImpl,
      now: mediaNow,
      log: app.log,
    });
    if (config.env !== "test") app.addHook("onReady", async () => mediaSettler.start());
    app.addHook("preClose", async () => mediaSettler.stop());
    app.decorate("media", {
      keys: openRouterKeys,
      settings: mediaSettings,
      budget: mediaBudget,
      admin: mediaAdmin,
      tools: mediaTools,
      settler: mediaSettler,
      recovery: mediaRecovery,
      video,
      compose,
    });
    registerMediaRoutes(app, { users, media: mediaAdmin });
    // Web search and fetch (#50): results are stored as sources of the run's conversation.
    const sources = new SourceStore(opts.db!);
    // Artifacts (#27): made by the artifact tools, scoped to the run's conversation.
    const artifacts = new ArtifactStore(opts.db!);
    app.decorate("artifacts", artifacts);
    // Schedule proposals (#55): `schedule_create` stores them; the owner confirms the card (schedule routes).
    const scheduleProposals = new ScheduleProposalStore(opts.db!);
    app.decorate("scheduleProposals", scheduleProposals);
    // The sandboxed workers (#122): the extractor, the document worker and the export browser run as the dedicated
    // worker account (WORKER_RUN_USER, a different uid — a worker exploit then cannot read a runtime's start-up
    // environment) once that kind's self-check passed on this machine; until then, or without the account, each
    // keeps the same-uid sandbox and the admin status (`workers`) says it is not isolated by account. The checks run
    // in the background once the server is ready (after the worker-scratch sweep), one kind after another.
    const workerAccount = workerAccountFromConfig(config.workerRunUser);
    const workerGates = opts.workers?.gates ?? new WorkerGates(workerAccount);
    // The first time a kind runs in the same-uid sandbox (no account, or its check has not passed yet), say so in
    // the log — once per kind and process (review #130 round 1: not only after the checks finish).
    const fellBack = new Set<WorkerKind>();
    const sameUidUse = (kind: WorkerKind) => {
      if (fellBack.has(kind)) return;
      fellBack.add(kind);
      logEvent(app.log, "warn", "worker.same_uid", { workerKinds: kind });
    };
    // Documents (#49): made by `doc_create`, stored with the conversation's files (the store is decorated below).
    const docRunner =
      opts.docs?.runner ??
      (docRunnerKind(config) === "in-process"
        ? inProcessDocRunner()
        : accountOrSandboxDocRunner(
            () => workerGates.verified("docgen"),
            sandboxedDocRunner(),
            config.dataDir,
            () => sameUidUse("docgen"),
          ));
    // Every document worker run (doc_create, xlsx_fill and the reference export) takes one of the same slots.
    const docSlots = new DocSlots(docRunner);
    // xlsx_fill (#329) reads a workbook the run may read by the file tools' own rule (made below).
    const fileScope: { tools?: FileTools } = {};
    const docs = new DocGenService({
      db: opts.db!,
      files: () => app.files,
      runner: docRunner,
      slots: docSlots,
      fileFor: (scope, fileId) => fileScope.tools?.fileFor(scope, fileId),
    });
    // Uploads (#22): `files/<user>/<conversation>/<id>`, every change inside the file-write lock (#37).
    const fileStore = new FileStore(opts.db!, config.dataDir, app.fileWrites, app.conversations!, opts.files);
    app.decorate("files", fileStore);
    // Their text (#48): extracted in the background by the sandboxed worker, read by the file tools.
    let ocr: OcrCapability | undefined;
    const ocrNow = opts.extract?.ocr ?? (() => (ocr ??= ocrCapability(storagePaths(config.dataDir).ocrLang)));
    const fileExtracts = new FileExtracts(
      opts.db!,
      fileStore,
      opts.extract?.runner ??
        heldForE2e(
          // A test machine without `sandbox-exec` (the Linux CI's e2e), explicitly: the worker in this process.
          // Never in production — a real server always extracts in the sandbox.
          extractorKind(config) === "in-process"
            ? inProcessExtractor(ocrNow)
            : accountOrSandboxExtractor(
                () => workerGates.verified("extract"),
                sandboxedExtractor(ocrNow),
                config.dataDir,
                ocrNow,
                () => sameUidUse("extract"),
              ),
          config.fakeExtractHold,
          (fileId) => !!fileStore.get(fileId),
        ),
      { log: app.log, onReplaced: () => storedRescrub.cleanup(), ...opts.extract },
    );
    app.decorate("fileExtracts", fileExtracts);
    // Zips (#372): unpacked in the same-UID sandbox with the extractor's ZIP reader (the worker account's launcher
    // runs fixed kinds only), their entries stored all together and then read like uploads, in zip order.
    const zipIntake = new ZipIntake({
      dataDir: config.dataDir,
      store: fileStore,
      runner:
        opts.zips?.runner ??
        (extractorKind(config) === "in-process" ? inProcessUnzipper() : sandboxedUnzipper()),
      onStored: (row) => fileExtracts.enqueue(row.id),
      ...(opts.zips?.now ? { now: opts.zips.now } : {}),
      ...(opts.zips?.onFormatChecked ? { onFormatChecked: opts.zips.onFormatChecked } : {}),
    });
    // Big audio and video uploads (#376): sent in pieces, checked and stored as an upload is, then read like one.
    const bigUploads = new BigUploads({
      store: fileStore,
      dataDir: config.dataDir,
      log: app.log,
      onStored: (row) => fileExtracts.enqueue(row.id),
      ...opts.bigUploads,
    });
    app.decorate("bigUploads", bigUploads);
    app.conversations!.onDeleted((c) => bigUploads.dropConversation(c.id));
    app.addHook("onReady", async () => bigUploads.open());
    app.addHook("onClose", async () => bigUploads.close());
    // A file the agent made (#340) is read like an upload once it is stored — documents, python outputs, transcripts,
    // media: one callback for every maker (`FileStore.addGenerated`).
    fileStore.onGenerated((row) => fileExtracts.enqueue(row.id));
    // PDF pages of web_fetch (#234): the same extractor and sandbox, without OCR (a scan has no text to read).
    const noOcr = (): OcrCapability => ({ available: false, reason: "not used for web pages" });
    const webPdf = extractorPdfReader(
      opts.extract?.runner ??
        (extractorKind(config) === "in-process"
          ? inProcessExtractor(noOcr)
          : accountOrSandboxExtractor(
              () => workerGates.verified("extract"),
              sandboxedExtractor(noOcr),
              config.dataDir,
              noOcr,
              () => sameUidUse("extract"),
            )),
      storagePaths(config.dataDir).uploadsTmp,
    );
    app.addHook("onReady", async () => {
      const count = fileExtracts.resume();
      if (count) logEvent(app.log, "info", "file.extract_resumed", { count });
    });
    // preClose: a running extractor is stopped before the database goes (its file stays pending).
    app.addHook("preClose", async () => {
      fileExtracts.close();
      // Bounded: a runner that ignores the stop does not hold the shutdown (its result is not stored anyway).
      await Promise.race([fileExtracts.idle(), new Promise((r) => setTimeout(r, 5000).unref())]);
    });
    // python_run (#47): the sandboxed interpreter runs as a dedicated, unprivileged account (round 2). It is offered
    // only when PYTHON_RUN=1, the interpreter and packages are present, the account is configured, AND the startup
    // self-check proves (on this machine) a different uid and that KERN_PROCARGS2 of a server-uid process is blocked.
    // The self-check starts in the background once the server is ready (#121 round 9: it may take up to the job
    // limit, longer than a startup hook may) and its result is memoised; until it passes, and if it fails or throws,
    // the tool is absent (needs_account, "checking: …" while it runs).
    const pythonAccount = accountFromConfig(config.pythonRunUser);
    const gate = opts.python?.gate ?? new AccountSelfCheckGate(pythonAccount);
    const pythonState = (): ScratchpadState =>
      scratchpadState(config.skillPython, config.dataDir, {
        pythonRun: config.pythonRun,
        ...(gate.verified ? { account: gate.verified } : {}),
        accountReason: gate.reason,
      });
    const scratchpad = new PythonScratchpad({
      db: opts.db!,
      dataDir: config.dataDir,
      files: () => app.files,
      runner: opts.python?.runner ?? sandboxedPythonRunner(),
      // Tests inject their own state; otherwise the gated state above (a test never reads SKILL_PYTHON/account).
      state: opts.python?.state ?? (config.env === "test" ? () => pythonState() : pythonState),
    });
    app.addHook("preClose", async () => scratchpad.close());
    // audio_transcribe (#173): offered once `pnpm audio:install` ran (packages + models), with ffmpeg and
    // SKILL_PYTHON; the OpenRouter fallback only when the admin switch is on and an OpenRouter key is there —
    // the admin's (관리자 → 미디어 생성, #238) first, else OPENROUTER_API_KEY — resolved per call.
    const audio = new AudioTranscriber({
      db: opts.db!,
      dataDir: config.dataDir,
      files: () => app.files,
      runner: opts.audio?.runner ?? sandboxedAudioRunner(),
      state:
        opts.audio?.state ??
        (config.env === "test"
          ? () => ({ state: "not_installed", reason: "tests" })
          : () => audioState(config.skillPython, config.dataDir, config.audioFfmpeg)),
      fallback: {
        switch: new AudioFallbackSwitch(settingsStore),
        resolve: opts.audio?.fallback
          ? () => opts.audio!.fallback
          : () => {
              const k = openRouterKeys.resolve();
              return k ? openRouterClient({ apiKey: k.key, ...mediaFetch }) : undefined;
            },
      },
    });
    app.addHook("preClose", async () => audio.close());
    // youtube_audio_fetch (#191): offered once `pnpm youtube:install` ran, with ffmpeg and SKILL_PYTHON. Its only
    // way out is this proxy (YouTube's hosts, HTTPS), started on first use.
    const youtubeEgress = new EgressService({ allow: YOUTUBE_EGRESS_HOSTS });
    const youtube = new YoutubeAudioFetcher({
      db: opts.db!,
      dataDir: config.dataDir,
      files: () => app.files,
      runner: opts.youtube?.runner ?? sandboxedYoutubeRunner(),
      state:
        opts.youtube?.state ??
        (config.env === "test"
          ? () => ({ state: "not_installed", reason: "tests" })
          : () => youtubeState(config.skillPython, config.dataDir, config.audioFfmpeg)),
      proxy: opts.youtube?.proxy ?? (() => youtubeEgress.endpoint()),
      secrets: config.skillSecrets,
    });
    app.addHook("preClose", async () => {
      youtube.close();
      await youtubeEgress.close();
    });
    // The one-time account self-check runs in the sweep hook below (#47 round 3: after the sweep, under the same
    // conditions as a real job — the sweep keeps the scratch root and its ACL).
    // Never awaited by a startup hook, never throws (the gate catches everything).
    const startSelfCheck = (): void => {
      const log = (ok: boolean) =>
        ok
          ? logEvent(app.log, "info", "python.self_check_ok")
          : // Fail closed: the tool stays off (needs_account). The self-check is authoritative — a passing advisory
            // `verify` (pnpm python:setup-check) does not turn it on.
            logEvent(app.log, "warn", "python.self_check_failed");
      if (opts.python?.selfCheck) {
        void gate.start(opts.python.selfCheck, log);
        return;
      }
      if (opts.python?.state || !config.pythonRun || !pythonAccount || config.env === "test") return;
      const env = pythonRuntimeEnv(config.skillPython, config.dataDir);
      if (!env.ok) {
        gate.skip(env.reason);
        return;
      }
      const account = pythonAccount;
      // The authoritative self-check: the procargs probe, then a real job through the normal path (#121 round 8).
      void gate.start(
        (signal) =>
          selfCheckAccount({
            signal,
            account,
            env: env.env,
            dataDir: config.dataDir,
            serverUid: process.getuid?.() ?? -1,
            onCleanupError: () => logEvent(app.log, "warn", "python.self_check_cleanup_failed"),
            ...(opts.python?.probe ? { probe: opts.python.probe } : {}),
          }),
        log,
      );
    };
    // Shutdown stops a running check (its probe/job are aborted — the runner reaps the launcher job — and no new
    // step starts) and waits, bounded, for its cleanup: production exits right after close (#121 round 10).
    app.addHook("preClose", async () => gate.stop(10_000));
    // The workers' checks (#122): the renderer is made further down (`ownRenderer`); the checks start once ready.
    let ownRenderer: Renderer | undefined;
    const startWorkerChecks = (): void => {
      const log = (kind: WorkerKind, ok: boolean, step: string) =>
        ok
          ? logEvent(app.log, "info", "worker.self_check_ok", { workerKind: kind })
          : logEvent(app.log, "warn", "worker.self_check_failed", { workerKind: kind, workerStep: step });
      const sameUid = () => {
        const kinds = workerGates
          .status()
          .filter((w) => w.isolation === "same_uid")
          .map((w) => w.kind);
        // Loud on purpose: these workers are then isolated by the sandbox only, not by account (docs/ops.md §41).
        if (kinds.length) logEvent(app.log, "warn", "worker.same_uid", { workerKinds: kinds.join(",") });
      };
      if (opts.workers?.selfCheck) {
        void workerGates.start(opts.workers.selfCheck, log).then(sameUid);
        return;
      }
      if (config.env === "test") return;
      // At check start every kind is still on the same-uid sandbox: say so now (and again for those left after).
      sameUid();
      if (!workerAccount) return;
      if (extractorKind(config) === "in-process")
        workerGates.skip("extract", "in-process extraction (tests only)");
      if (docRunnerKind(config) === "in-process")
        workerGates.skip("docgen", "in-process documents (tests only)");
      if (opts.extract?.runner) workerGates.skip("extract", "a custom extractor");
      if (opts.docs?.runner) workerGates.skip("docgen", "a custom document runner");
      const account = workerAccount;
      const renderer = ownRenderer;
      // This checkout's fingerprints, hashed once (node and the browser are large; asynchronously, off the loop).
      let current: Promise<WorkerFingerprints> | undefined;
      const currentFor = async (kind: WorkerKind) =>
        kindFingerprint(
          await (current ??= computeFingerprints(defaultFingerprintSources(config.exportBrowser))),
          kind,
        );
      const installedFor = (kind: WorkerKind) => {
        const f = installedFingerprints();
        return f ? kindFingerprint(f, kind) : undefined;
      };
      void workerGates
        .start(async (kind, signal) => {
          if (kind === "render" && !renderer)
            return { ok: false, step: "run", reason: "no renderer of this server's own" };
          return selfCheckWorker({
            kind,
            account,
            dataDir: config.dataDir,
            serverUid: process.getuid?.() ?? -1,
            signal,
            bundle: { current: () => currentFor(kind), installed: () => installedFor(kind) },
            job:
              kind === "extract"
                ? extractJobCheck(config.dataDir, ocrNow)
                : kind === "docgen"
                  ? docJobCheck(config.dataDir)
                  : renderJobCheck(renderer!),
          });
        }, log)
        .then(sameUid);
    };
    app.addHook("preClose", async () => workerGates.stop(10_000));
    // Citations (#25): `cite` checks against the stored page text; the run's note reads them back. `file_cite`
    // (#48) numbers file citations in the same sequence.
    const citations = new CitationStore(opts.db!);
    // 답변 안 출처 이미지 (#307): the web pictures' marks (figure, caption, source) beside their files.
    const webImageStore = new WebImageStore(opts.db!);
    // 내 지침 (#144): AGENT, SOUL, USER, MEMORY — read for every new session, edited from the settings screens; the
    // conversation tool's bundles (#145) change USER and MEMORY through the same store.
    const memory = new MemoryDocs(
      opts.db!,
      opts.runs?.instructions ? { templates: opts.runs.instructions } : {},
    );
    const memoryProposals = new MemoryProposals(opts.db!, memory.store);
    const fileTools = new FileTools(fileStore, fileExtracts, app.conversations!);
    fileScope.tools = fileTools;
    const mcp = new McpService(mcpTokens, users, {
      log: app.log,
      files: { tools: fileTools, citations },
      web: {
        sources,
        citations,
        providers: config.webSearchProviders,
        pdf: webPdf,
        // The FakeRuntime mode (e2e, local tries) answers the citation fixture pages and searches in-process; any other
        // page or search fails there, before any network (#315) — no installed search skill is asked either.
        ...(config.fakeRuntime ? { worker: fixtureWebWorker(), providers: ["duckduckgo"] } : {}),
        // 답변 안 출처 이미지 (#307): the decoder is ffmpeg beside AUDIO_FFMPEG, sandboxed (resolved again now and
        // then: ffmpeg may be installed or removed while the server runs). Tests: none unless given; the e2e server: a
        // scripted one (no program runs).
        images: {
          db: opts.db!,
          files: () => app.files,
          decoder:
            opts.webImageDecoder ??
            (config.env === "test"
              ? () => undefined
              : config.fakeRuntime
                ? // Only the fixture's registered synthetic pictures (fake-citations `fixtureImages`).
                  () => fixtureImageDecoder(fixtureImages().values())
                : () => sandboxedImageDecoder({ dataDir: config.dataDir, ffmpegPath: config.audioFfmpeg })),
          ...(opts.webImagesNow ? { now: opts.webImagesNow } : {}),
        },
        ...opts.web,
      },
      artifacts,
      scheduleProposals,
      memory: memoryProposals,
      docs,
      // Off unless PYTHON_RUN=1 (or a test's own runner): see config.ts and docs/ops.md §35.3.
      ...(config.pythonRun || opts.python?.runner ? { scratchpad } : {}),
      audio,
      youtube,
      media: mediaTools,
      // Finance tools (#30): the OpenDART key and the SEC contact come from `.env` (SKILL_SECRET_NAMES).
      finance: {
        secrets: config.skillSecrets,
        // The FakeRuntime mode (e2e, local tries): synthetic histories in-process, never the network (#31).
        ...(config.fakeRuntime ? { worker: fixtureFinanceWorker() } : {}),
      },
      // The server skill allow-list (#35) and the failed-skill list (FR-10.4).
      switches: new SkillSwitches(settingsStore),
      ...(errors ? { errors } : {}),
      // 회의록 모드 (#273 stage ③): `meeting_transcript`, from the meeting service made further down.
      meetings: () => app.meetings,
      ...mcpOptionsFromConfig(config),
      ...opts.mcp,
    });
    const connections = new ConnectionService(
      connectionStore,
      users,
      new ConnectionTester(runtimes, mcp, mcpTokens, { usage, log: app.log, ...opts.connectionTest }),
      runtimes,
      app.log,
    );
    app.decorate("connections", connections);
    // Defaults and the per-conversation settings (#35, #19): one service for the settings screen, new
    // conversations (FR-12.6 fallback) and the chip — all through the run check itself.
    const defaults = new DefaultsService(connections.access, runtimes);
    const startSettings = (userId: string) => {
      const u = users.byId(userId);
      return u ? defaults.start(u) : null;
    };
    // Deleting a conversation (#54) — set right below; one-off sessions (summaries) and a session that finished
    // opening after its conversation went are handed to it by the run manager once closed.
    const later: { purge?: ConversationPurge } = {};
    const runManager = new RunManager(opts.db!, app.conversations!, runtimes, events, {
      memory,
      // A session still opening while the 내 지침 deletion linkage ran is caught when its row is saved (#144).
      sessionSaved: (row) => {
        if (later.purge) claimIfStale(opts.db!, later.purge, row);
      },
      forgetSession: (ref) => later.purge?.orphan(ref),
      startSettings,
      mcp,
      usage,
      mcpTokens,
      connections: {
        resolve: (input) => connections.access.resolve(input),
        runFailed: (run, code, info) => connections.runFailed(run, code, info),
        runSucceeded: (run) => connections.runSucceeded(run),
        limitedUntil: (id, model) => connections.access.connectionLimitedUntil(id, model),
      },
      log: app.log,
      ...(errors ? { errors } : {}),
      context: config.context,
      // Uploaded files of the conversation for a fresh session's context (#45): the run manager keeps those of the
      // history's messages (an upload not sent yet, or sent with a message an edit cut, is not) — the same files the
      // file tools serve that run (#53).
      // A place search's list (#362): recorded by the MCP service, put into the answer by the run manager.
      placeLists: mcp.placeLists,
      // Files the run made (#49): a download chip under the reply.
      // A web picture (#307) carries its figure (its `web_images` row): placed in the answer by its marker.
      generatedFiles: (conversationId, messageId) => {
        const made = app.files?.generatedOf(conversationId, messageId) ?? [];
        const figures = webImageStore.ofFiles(made.map((f) => f.id));
        return made.map((f) => {
          const w = figures.get(f.id);
          return { id: f.id, name: f.name, ...(w ? { figure: figureOf(w) } : {}) };
        });
      },
      // Never a web picture's copy (#307): no text source, so not in a fresh session's "uploaded files" either — the
      // same rule as the file tools (`FileTools`).
      contextFiles: (conversationId) =>
        (app.files?.list(conversationId) ?? [])
          .filter((f) => !app.files!.isWebImage(f.id))
          .map((f) => ({
            id: f.id,
            name: f.name,
            kind: f.kind,
            messageId: f.messageId,
          })),
      // The conversation's sources for the cited-source references (#53): only ids `cite` knows, with whether their
      // text is stored.
      contextSources: (conversationId, ids) => sources.citable(conversationId, ids),
      // A follow-up writing an earlier answer's file citation number again (#186): checked against the file now.
      fileRecheck: (scope, input) => fileTools.recheck(scope, input),
      // 회의록 모드 (#273 stage ③): a meeting turn's note, built right before the turn goes (the service comes later).
      meetingNote: (r) => app.meetings?.turnNote(r),
      ...opts.runs,
    });
    // 회의록 모드 (#273): the meeting worker has a slot of its own (one step at a time on the server), apart from
    // audio_transcribe's. It runs only where the data lock is held (a restart stops what another process left).
    // The FAKE_RUNTIME (e2e) server: a scripted runner and short pieces — never ffmpeg or a model.
    const meetingPieceSeconds = config.fakeRuntime && config.env !== "test" ? 4 : undefined;
    // #286: the resident provisional worker — never in tests unless given (no process, no model).
    const liveWorker =
      opts.meetings?.liveWorker ??
      (config.env === "test" ? undefined : config.fakeRuntime ? fixtureLiveWorker() : sandboxedLiveWorker());
    // #291: a folder of compiled shaders for each of the meetings' speaker steps — no one else's; never in tests
    // (unless asked for) or with scripted models.
    const steps = opts.meetings?.process;
    const shaders =
      config.fakeRuntime || (config.env === "test" && !steps)
        ? undefined
        : new Shaders({
            dataDir: config.dataDir,
            cacheDir: steps?.cacheDir,
            log: app.log,
            fill: async (env, dir, signal) => {
              const workdir = makeAudioWorkdir(config.dataDir);
              try {
                return await fillShaders(env, workdir, dir, signal, steps?.run);
              } finally {
                removeTree(workdir);
              }
            },
          });
    const meetings = new MeetingService({
      db: opts.db!,
      dataDir: config.dataDir,
      conversations: app.conversations!,
      runner:
        opts.meetings?.runner ??
        (config.fakeRuntime && config.env !== "test"
          ? fixtureMeetingRunner(meetingPieceSeconds!, { hold: config.fakeMeetingHold })
          : sandboxedAudioRunner({ run: steps?.run, shaders })),
      state:
        opts.meetings?.state ??
        (config.env === "test"
          ? () => ({ state: "not_installed", reason: "tests" })
          : config.fakeRuntime
            ? fixtureAudioState
            : () => audioState(config.skillPython, config.dataDir, config.audioFfmpeg)),
      switch: new MeetingSwitch(settingsStore),
      ...(liveWorker ? { liveWorker } : {}),
      // Stored words masked in place: the WAL checkpoint of the rescrub's clean-up contract.
      cleanup: () => storedRescrub.cleanup(),
      allowed: (userId) => mcp.allows(userId, AUDIO_SKILL),
      active: (userId) => users.byId(userId)?.active === true,
      // Stage ④: the minutes are a standard run; its end is notified (bound late).
      runs: runManager,
      // 실시간 번역 (#287): Haiku 5.5 on the meeting's own Claude connection — its own one-off sessions and usage.
      translation: {
        registry: runtimes,
        resolve: (input) => connections.access.resolve(input),
        // RF1: the settings a meeting's conversation runs with when translation is turned on (or a meeting about to be
        // made with the chip's choice): its own, else the user's start settings — the Claude connection they select is
        // the one translation is pinned to.
        settings: (q) => {
          if (q.settings) return q.settings;
          const c = q.conversationId ? app.conversations!.get(q.conversationId) : undefined;
          return (c ? settingsOf(c) : null) ?? startSettings(q.userId)?.settings ?? null;
        },
        // RF2: the pinned connection's credential (the `credentialBaseVersion` rule), its auth type (the limit's rule),
        // and whether it is gone (disconnected or without a credential — translation halted for good).
        credential: (id) => {
          const c = connectionStore.get(id);
          return c
            ? {
                authType: c.authType,
                version: c.credentialVersion,
                baseVersion: c.credentialBaseVersion,
                gone: c.disconnectedAt !== null || c.secret === null,
              }
            : undefined;
        },
        // RA7: Haiku's usage limit on the connection; one the runtime answers recorded with its computed scope and end.
        limitedUntil: (id, model) => connections.access.connectionLimitedUntil(id, model),
        recordLimit: (id, scope, until, at) => connectionStore.recordLimit(id, scope, until, at),
        usage,
        forgetSession: (ref) => later.purge?.orphan(ref),
        ...(opts.meetings?.translation ? { limits: opts.meetings.translation } : {}),
      },
      notifications: () => app.notifications,
      log: app.log,
      ...(opts.meetings?.now ? { now: opts.meetings.now } : {}),
      ...(opts.meetings?.freeBytes ? { freeBytes: opts.meetings.freeBytes } : {}),
      ...(opts.meetings?.speech ? { speech: opts.meetings.speech } : {}),
      ...(opts.meetings?.unsaid ? { unsaid: opts.meetings.unsaid } : {}),
      limits: {
        // The e2e run's 4-second pieces leave a provisional line about 0.4 s of each piece (a 2-second tail, not within
        // 1.5 s of the next piece): a tick of 2 s may never fall in it, whatever the run — 200 ms always does (#286).
        ...(meetingPieceSeconds
          ? { pieceSeconds: meetingPieceSeconds, idleMs: 30_000, liveTickMs: 200 }
          : {}),
        ...opts.meetings?.limits,
      },
    });
    app.decorate("meetings", meetings);
    // Speech into the composer (#477): the same local programs, a slot of its own, no way to the outside fallback.
    const scriptedAudio = config.fakeRuntime && config.env !== "test";
    const dictation = new Dictation({
      dataDir: config.dataDir,
      runner: scriptedAudio ? fixtureMeetingRunner(4) : sandboxedAudioRunner(),
      state:
        config.env === "test"
          ? () => ({ state: "not_installed", reason: "tests" })
          : scriptedAudio
            ? fixtureAudioState
            : () => audioState(config.skillPython, config.dataDir, config.audioFfmpeg),
      allowed: (userId) => mcp.allows(userId, AUDIO_SKILL),
      log: app.log,
      ...opts.dictation,
    });
    app.addHook("preClose", async () => dictation.close());
    if (opts.dataLock || opts.meetings?.start) {
      // First what an earlier server left: a step of the meetings may take a folder at once.
      app.addHook("onReady", async () => shaders?.sweep());
      app.addHook("onReady", async () => meetings.start());
    }
    app.addHook("preClose", async () => meetings.close());
    // After the meetings: their steps are told to stop, and the folders go with them.
    app.addHook("preClose", async () => shaders?.close());
    // Left-overs of the last run (cut-off uploads, files whose row never came) — only on the data folder's own
    // database: an app on another database (tests on the default folder) must not judge this folder's files.
    // Its deletion jobs neither: another database's may name sessions this folder still uses (#470). So with a database
    // in memory (tests) a deleted conversation's runtime records stay; the real server always opens the folder's file.
    const which = databaseOf(opts.db!, config.dataDir);
    const deletion = new ConversationPurge(opts.db!, app.conversations!, {
      dataDir: config.dataDir,
      foreign: which !== "own",
      runtimes,
      runs: runManager,
      // The conversation's uploads (inside the file-write lock) and a meeting's own folder (#273).
      removeFiles: async (userId, conversationId) =>
        (await app.fileWrites.write(() => fileStore.removeConversationFiles(userId, conversationId))) &&
        meetings.removeFolder(conversationId),
      cleanup: () => storedRescrub.cleanup(),
      evictFiles: (ids) => fileExtracts.evict(ids),
      log: app.log,
      ...(opts.dataLock ? { startMs: JOBS_START_MS } : {}),
      ...opts.purge,
    });
    later.purge = deletion;
    app.decorate("purge", deletion);
    // Deleting a conversation or cutting messages from a history takes the 내 지침 items citing them with it, from every
    // version, and forgets the sessions that were started with those versions (#144, docs/memory-spec.md §10).
    // 기억 정리 (#146): its store first — the deletion linkage drops queue entries of messages that leave the history.
    const dreamingStore = new DreamingStore(opts.db!, settingsStore, opts.dreaming?.now ?? Date.now);
    linkMemoryDeletion({
      db: opts.db!,
      conversations: app.conversations!,
      store: memory.store,
      purge: deletion,
      proposals: memoryProposals,
      dreaming: dreamingStore,
      log: app.log,
    });
    app.decorate("memory", memory);
    app.decorate("memoryProposals", memoryProposals);
    // Sessions left valid although a version they started with lost items (#144 review 2): claimed before serving.
    {
      const count = reclaimStaleSessions(opts.db!, deletion);
      if (count) logEvent(app.log, "info", "memory.sessions_reclaimed", { count });
    }
    registerMemoryRoutes(app, memory, users!);
    registerMemoryProposalRoutes(app, memoryProposals);
    // Sessions of conversations deleted before a crash (or waiting for a retry) are forgotten once serving.
    app.addHook("onReady", async () => deletion.resume());
    app.addHook("onClose", async () => deletion.close());
    // Runs left running by a previous process cannot be continued: mark them failed before serving.
    runManager.recover();
    const purge = setInterval(() => runManager.purgeEvents(), 10 * 60_000);
    purge.unref();
    app.addHook("onClose", async () => clearInterval(purge));
    // preClose: before Fastify waits for open connections, end the event streams that would otherwise hold it.
    app.addHook("preClose", async () => runManager.shutdown());
    app.addHook("onClose", async () => mcp.close());
    app.decorate("mcp", mcp);
    app.decorate("runs", runManager);
    // Session state no conversation owns (a crash between a runtime writing it and its row, #54): found now, before
    // anything can open a session, and forgotten by the jobs — only on this folder's own database, like the sweep.
    if (which === "own") {
      deletion.reconcile();
      // Sessions no question can resume any more (#470): a few at a time, so a backlog never holds up a chat.
      const retire = () => {
        try {
          const count = deletion.retire();
          if (count) logEvent(app.log, "info", "conversation.sessions_retired", { count });
        } catch (e) {
          // Tried again at the next tick; a fixed code only.
          logEvent(app.log, "warn", "conversation.forget_failed", { errorCode: classifyError(e).code });
        }
      };
      app.addHook("onReady", async () => retire());
      const retiring = setInterval(retire, 10 * 60_000);
      retiring.unref();
      app.addHook("onClose", async () => clearInterval(retiring));
    }
    if (which === "own")
      app.addHook("onReady", async () => {
        // Big uploads cut off by the last stop (#376 Q3 A): counted before the sweep below empties `uploads-tmp/`.
        const dropped = bigUploads.leftovers();
        if (dropped) logEvent(app.log, "info", "file.upload_dropped", { count: dropped });
        const count = await app.fileWrites.write(() => fileStore.sweep());
        if (count) logEvent(app.log, "info", "file.swept", { count });
        // python_run job folders of the last process (#47): nothing runs yet, so all are left-overs. Keep the
        // scratch root (ACL) and clean children; then the account self-check, under the same conditions as a job.
        if (!scratchpad.sweep(pythonAccount)) logEvent(app.log, "warn", "python.sweep_failed");
        if (!audio.sweep()) logEvent(app.log, "warn", "audio.sweep_failed");
        if (!youtube.sweep()) logEvent(app.log, "warn", "youtube.sweep_failed");
        if (!sweepSpeechScratch(config.dataDir)) logEvent(app.log, "warn", "media.sweep_failed");
        if (!sweepWebImageScratch(config.dataDir)) logEvent(app.log, "warn", "media.sweep_failed");
        if (!zipIntake.sweep()) logEvent(app.log, "warn", "media.sweep_failed");
        // The picture decoder's check (#307) only after its scratch folder was swept (never inside a sweep).
        void mcp.webImages?.warm();
        startSelfCheck();
        // Worker job folders of the last process (#122), then the worker account's checks.
        if (!sweepWorkerScratch(config.dataDir, workerAccount))
          logEvent(app.log, "warn", "worker.sweep_failed");
        startWorkerChecks();
      });
    else {
      if (which === "other")
        app.addHook("onReady", async () => logEvent(app.log, "warn", "file.sweep_skipped"));
      // No sweep here: the self-check (tests that inject one) still starts in the background once ready.
      app.addHook("onReady", async () => {
        startSelfCheck();
        startWorkerChecks();
        // No sweep here (not this folder's own database): the picture decoder's check starts once ready (#307).
        void mcp.webImages?.warm();
      });
    }
    // Family sharing (#29): the one projection every shared read goes through (shares/projection.ts). Before the
    // routes whose resource checks ask it who a resource is shared with.
    const sharing = new SharePolicy(
      opts.db!,
      new ShareStore(opts.db!),
      users,
      app.conversations!,
      artifacts,
      fileStore,
      sources,
    );
    app.decorate("sharing", sharing);
    // An owner deactivated (or otherwise changed): their shares reach no one now — open shared streams re-check.
    events.on("user-access-changed", (e) => {
      for (const s of sharing.store.activeOwnedBy(e.userId))
        events.emit("resource-access-changed", { kind: "share", id: s.id, scope: s.conversationId });
    });
    // A deleted conversation takes its shares with it (foreign key): its open shared streams close now.
    app.conversations!.onDeleted((c) =>
      events.emit("resource-access-changed", { kind: "conversation", id: c.id, scope: c.id }),
    );
    registerConversationRoutes(app, app.conversations!, runManager, { defaults, users }, fileStore);
    registerMeetingRoutes(app, meetings, {
      defaults,
      users,
      ...(opts.sse?.heartbeatMs ? { heartbeatMs: opts.sse.heartbeatMs } : {}),
      ...(opts.meetings?.recheckMs ? { recheckMs: opts.meetings.recheckMs } : {}),
    });
    registerFileRoutes(app, app.conversations!, fileStore, fileExtracts, zipIntake, bigUploads);
    // Cancel records of uploads that never came expire after 6 hours (review #102 7차): at start and every 10 min.
    app.addHook("onReady", async () => void fileStore.expireCancels());
    const expireCancels = setInterval(() => fileStore.expireCancels(), 10 * 60_000);
    expireCancels.unref();
    app.addHook("onClose", async () => clearInterval(expireCancels));
    registerRunRoutes(app, runManager, app.conversations!, opts.sse ?? {});
    registerErrorRoutes(app, errors!);
    registerSkillRoutes(app, mcp);
    registerAudioRoutes(app, audio, users);
    registerDictationRoutes(app, dictation, users);
    // Codex ChatGPT device-code logins (#18): the pinned app-server, sandboxed, behind its own egress proxy.
    // Tests script it (opts.subscription.device) and never start a real process; neither does the development
    // FakeRuntime mode (no real Codex there to use the login with).
    const device =
      opts.subscription?.device ??
      (config.env === "test" || config.fakeRuntime
        ? undefined
        : new CodexDeviceLogin({ egress: egressFor(CODEX_LOGIN_EGRESS_HOSTS) }));
    // A server that died during a login left its folder (maybe with the tokens file) and maybe its process: both
    // go before anything else runs (#18 review).
    cleanupLeftoverLogins(config.dataDir, {
      ...(opts.subscription?.identify ? { identify: opts.subscription.identify } : {}),
      report: (outcome) =>
        logEvent(
          app.log,
          outcome === "leftover_process_kept" ? "warn" : "info",
          "connection.login_leftover",
          {
            loginCode: outcome,
          },
        ),
    });
    const logins = new SubscriptionLoginService(connectionStore, users, device, config.dataDir, {
      replaced: (id) => connections.replaced(id),
      log: app.log,
      ...(opts.subscription?.maxActiveLogins ? { maxActive: opts.subscription.maxActiveLogins } : {}),
    });
    app.addHook("onClose", async () => logins.close());
    registerConnectionRoutes(app, connections, users, runtimes, logins, { discussion: config.discussion });
    // Admin screen (#35): accounts, defaults, skills, runtimes and system status.
    registerAccountSettings(app, users, {
      defaults,
      mcp,
    });
    registerAdminSystemRoutes(
      app,
      { registry: runtimes, connections: connectionStore, errors: errors! },
      {
        version: VERSION,
        startedAt,
        dataDir: config.dataDir,
        databaseFile: opts.db!.$client.memory ? null : opts.db!.$client.name,
        tunnelMetrics: config.tunnelMetrics,
        workers: () => workerGates.status(),
        ...opts.system,
      },
    );
    // Backups (#37): a file database and a backup folder (config.ts keeps it outside DATA_DIR and the repository).
    const backups =
      config.backupDir && !opts.db!.$client.memory
        ? new BackupService(
            {
              sqlite: opts.db!.$client,
              dataDir: config.dataDir,
              backupDir: config.backupDir,
              masterKey,
              lock: app.fileWrites,
              log: app.log,
              // Every failure, and an empty backup folder, reach the admins (#34 inbox and push).
              notifyAdmins: (message) => {
                for (const admin of connectionStore.admins())
                  notifications.publish(admin, { kind: "system_warning", message, url: "/admin?tab=backup" });
              },
            },
            opts.backup,
          )
        : undefined;
    app.decorate("backups", backups);
    registerBackupRoutes(app, backups, config.dataDir);
    if (backups && (config.env !== "test" || opts.backup?.schedule))
      app.addHook("onReady", async () => backups.start());
    // Before the database closes (index.ts closes it in onClose): a backup in progress finishes first.
    if (backups) app.addHook("preClose", async () => backups.stop());
    // Schedules (#33): persistent occurrences and runs; the engine runs only where the data folder is ours. The
    // handler (#56) runs each one as a turn of the schedule's result conversation (FAKE_RUNTIME=1: on the FakeRuntime).
    const scheduleStore = new ScheduleStore(opts.db!);
    const scheduleNow = opts.schedules?.now ?? opts.schedules?.engine?.now ?? Date.now;
    const scheduleHandler =
      opts.schedules?.handler ??
      new RuntimeScheduleHandler({
        store: scheduleStore,
        conversations: app.conversations!,
        files: fileStore,
        runs: runManager,
        notifications: () => app.notifications,
        sharedResult: (r) => notifyResultSubscribers(sharing, app.notifications, r),
        now: scheduleNow,
        log: app.log,
        ...opts.schedules?.runtime,
      });
    const dataLock = opts.dataLock;
    const owned = dataLock ? { owned: () => dataLock.held() } : {};
    const scheduleEngine = new ScheduleEngine(scheduleStore, scheduleHandler, {
      log: app.log,
      ...owned,
      ...(opts.schedules?.now ? { now: opts.schedules.now } : {}),
      ...opts.schedules?.engine,
    });
    // FR-11.8: a schedule whose connection is gone is said before its next run (an hour ahead, once per occurrence).
    const scheduleWarnings = new ScheduleWarnings({
      store: scheduleStore,
      usable: (row) => scheduleUsable(row, { registry: runtimes, access: connections.access }),
      notifications: () => app.notifications,
      now: scheduleNow,
      log: app.log,
      ...owned,
    });
    app.decorate("schedules", { store: scheduleStore, engine: scheduleEngine, warnings: scheduleWarnings });
    registerScheduleRoutes(app, {
      store: scheduleStore,
      proposals: scheduleProposals,
      engine: scheduleEngine,
      defaults,
      users,
      mcp,
      now: scheduleNow,
    });
    if (opts.schedules?.start || (config.env !== "test" && dataLock))
      app.addHook("onReady", async () => {
        scheduleEngine.start();
        scheduleWarnings.start();
      });
    // Before the database closes: runs in progress are aborted and waited for (the rest recover at the next start).
    app.addHook("preClose", async () => {
      scheduleWarnings.stop();
      await scheduleEngine.stop();
    });
    // 기억 정리 (#146, #188, FR-16.5·16.6): each user's chosen shared API key connection, once a day, without tools.
    const dreamingNow = opts.dreaming?.now ?? Date.now;
    const dreamingRunner = new DreamingRunner({
      db: opts.db!,
      store: dreamingStore,
      memory: memory.store,
      proposals: memoryProposals,
      registry: runtimes,
      connections: connectionStore,
      users: users!,
      usage,
      forgetSession: (ref) => deletion.orphan(ref),
      notify: (userId, kind, count, runId) => {
        const n = app.notifications;
        if (!n?.wants(userId, kind)) return;
        n.publish(userId, { kind, count }, { dedupeKey: `dreaming:${runId}:${kind}` });
      },
      now: dreamingNow,
      log: app.log,
      ...(opts.dreaming?.timeoutMs ? { timeoutMs: opts.dreaming.timeoutMs } : {}),
    });
    const dreamingEngine = new DreamingEngine({
      db: opts.db!,
      store: dreamingStore,
      runner: dreamingRunner,
      busy: (userId) =>
        !!opts
          .db!.$client.prepare(
            "select 1 from runs where user_id = ? and status in ('queued', 'running') limit 1",
          )
          .get(userId),
      // The user's own round failed at its last attempt (#188): told themself, unless turned off (설정 → 알림).
      failed: (userId, date, code) => {
        const n = app.notifications;
        if (!n?.wants(userId, "memory_failed")) return;
        n.publish(userId, { kind: "memory_failed", code }, { dedupeKey: `memory_failed:${date}:${userId}` });
      },
      // The server's setup is broken (an allowed shared connection gone): the admins, once a day.
      alert: (date, count) => {
        for (const admin of connectionStore.admins())
          app.notifications?.publish(
            admin,
            { kind: "dreaming_failed", users: count },
            { dedupeKey: `dreaming_failed:${date}:${admin}` },
          );
        logEvent(app.log, "warn", "dreaming.alert_sent", { count });
      },
      now: dreamingNow,
      log: app.log,
      ...owned,
      ...(opts.dreaming?.maxSleepMs ? { maxSleepMs: opts.dreaming.maxSleepMs } : {}),
    });
    app.decorate("dreaming", { store: dreamingStore, engine: dreamingEngine, runner: dreamingRunner });
    registerDreamingRoutes(app, {
      store: dreamingStore,
      engine: dreamingEngine,
      runner: dreamingRunner,
      proposals: memoryProposals,
      users: users!,
      registry: runtimes,
      connections: connectionStore,
      manualRuns: config.fakeRuntime,
      now: dreamingNow,
    });
    if (opts.dreaming?.start || (config.env !== "test" && dataLock))
      app.addHook("onReady", async () => dreamingEngine.start());
    app.addHook("preClose", async () => dreamingEngine.stop());
    // 깊이 조사 (#211): jobs on the server, independent of the page — resumed from their checkpoint at start-up.
    const research = new ResearchEngine({
      db: opts.db!,
      store: new ResearchStore(opts.db!, opts.research?.clock?.now.bind(opts.research.clock)),
      conversations: app.conversations!,
      registry: runtimes,
      access: { resolve: (input) => connections.access.resolve(input) },
      users,
      mcp,
      mcpTokens,
      citations,
      sources,
      artifacts,
      files: fileStore,
      fileTools,
      memory,
      activeRun: (conversationId) => !!runManager.active(conversationId),
      stopNext: (conversationId) => runManager.stopNext(conversationId),
      notifications: () => app.notifications,
      usage,
      forgetSession: (ref) => deletion.orphan(ref),
      discussion: config.discussion,
      log: app.log,
      ...opts.research,
    });
    app.decorate("research", research);
    registerResearchRoutes(app, research, app.conversations!, {
      ...(opts.research?.heartbeatMs ? { heartbeatMs: opts.research.heartbeatMs } : {}),
      ...(opts.research?.clock ? { now: () => opts.research!.clock!.now() } : {}),
    });
    app.addHook("onReady", async () => void research.recover());
    app.addHook("preClose", async () => research.shutdown());
    registerSourceRoutes(app, app.conversations!, sources);
    // Reference export (#26): the history's cited sources as APA / MLA / school entries; `.docx` by the #49 worker.
    registerReferenceRoutes(app, { db: opts.db!, conversations: app.conversations!, slots: docSlots });
    // PNG/PDF export (#51): one fresh sandboxed browser per render, behind its own CDN-only egress proxy.
    let renderer = opts.renderer;
    if (!renderer) {
      const own = new Renderer({
        browser: config.env === "test" ? undefined : findBrowser(config.exportBrowser),
        // The diagrams of a markdown PDF (#183): drawn with the bundle of the app's own build.
        diagrams: diagramBundle(opts.webDist ?? DEFAULT_WEB_DIST),
        // Through the worker account once its render check passed (#122).
        account: {
          verified: () => workerGates.verified("render"),
          dataDir: config.dataDir,
          onFallback: () => sameUidUse("render"),
        },
      });
      ownRenderer = own;
      app.addHook("onClose", async () => own.close());
      // A render whose processes could not be confirmed gone (#215): its folder and lock stay; say how many.
      onRenderReapIncomplete((count) =>
        logEvent(app.log, "warn", "artifact.render_reap_incomplete", { count }),
      );
      // Render folders left by a server or test run that died (#170): only ours, only provably ownerless — now and
      // again later (a folder too young now is judged once it is old enough).
      if (config.env !== "test") {
        const stopSweeps = startRenderSweeps(undefined, undefined, {
          // Folders without a lock file are never removed automatically (docs/ops.md §18.4): say how many there are.
          onResult: (r) => {
            if (r.lockless) logEvent(app.log, "warn", "artifact.render_dirs_kept", { count: r.lockless });
          },
        });
        app.addHook("onClose", async () => stopSweeps());
      }
      renderer = own;
    }
    // A moving picture's MP4 (#758): only where the browser and the composer (#238 stage 4) both work.
    const canRender = () => (ownRenderer ? ownRenderer.available : true);
    const videos = new MotionVideos({
      dataDir: config.dataDir,
      renderer,
      composer: () =>
        canRender() && composeRef.jobs?.readiness().ready === true ? composeRef.composer?.() : undefined,
      onLeft: () => logEvent(app.log, "warn", "media.sweep_failed"),
      limits: opts.motionLimits ?? {},
    });
    app.addHook("onReady", async () => videos.sweep());
    app.addHook("preClose", () => videos.close());
    registerArtifactRoutes(
      app,
      app.conversations!,
      artifacts,
      (url) => appPage(url),
      renderer,
      (userId) => mcp.offersSpeech(userId),
      videos,
    );
    // Public artifact links (#204): `/artifact/<token>` outside Access and the app login (PUBLIC_LINKS_ENABLED).
    const publicLinks = new PublicLinkStore(opts.db!, opts.publicLinks?.now);
    app.decorate("publicLinks", publicLinks);
    registerPublicLinkRoutes(app, {
      config,
      store: publicLinks,
      artifacts,
      renderer,
      videos,
      ...opts.publicLinks,
    });
    registerShareRoutes(app, sharing, users, {
      ...(opts.sse ?? {}),
      // "이어서 대화하기" (#52): the projection copied into the forker's own conversation, on their own defaults.
      fork: new ForkService({
        db: opts.db!,
        lock: app.fileWrites,
        conversations: app.conversations!,
        files: fileStore,
        artifacts,
        sources,
        extract: (id) => fileExtracts.enqueue(id),
      }),
      start: (userId) => startSettings(userId),
    });

    const vapid = loadOrCreateVapidKeys(settingsStore);
    const notifications = new NotificationService(
      opts.db!,
      masterKey,
      users,
      app.resources,
      vapid,
      `https://${config.publicHost}`,
      app.log,
      opts.notifications,
    );
    app.decorate("notifications", notifications);
    registerNotificationRoutes(app, notifications);
    app.decorate("usage", usageService);
    registerUsageRoutes(app, usageService, usage.prices);
    connections.attach({
      runs: runManager,
      notify: (userId, input) => void notifications.publish(userId, input),
    });
    // `.env` credentials from before #17, imported once and tested so they keep working (docs/ops.md §11).
    // A value that cannot be imported is logged and shown to the admin; the server still starts (fix, restart).
    connections.importFailures = importEnvConnections(
      config,
      connectionStore,
      users,
      settingsStore,
      app.log,
    ).failed;
    // Every start: imported connections still waiting for their first test are tested (also after a crash).
    const pending = pendingImportTests(connectionStore, settingsStore);
    if (pending.length)
      app.addHook("onReady", async () => {
        const tester = connectionStore.admins()[0];
        if (!tester) return; // no admin yet: tested on a later start, or by the admin in the app
        void (async () => {
          for (const c of pending) await connections.test(c, c.ownerId ?? tester).catch(() => undefined);
        })();
      });
    // Pushes held for quiet hours (or cut off by the last shutdown) are sent once their time has come.
    app.addHook("onReady", async () => notifications.start());
    app.addHook("onClose", async () => notifications.stop());
  } else {
    app.decorate("accessSync", undefined);
    app.decorate("notifications", undefined);
    app.decorate("connections", undefined);
    app.decorate("dreaming", undefined);
    app.decorate("research", undefined);
    app.decorate("meetings", undefined);
    app.decorate("artifacts", undefined);
    app.decorate("publicLinks", undefined);
    app.decorate("usageStore", undefined);
    app.decorate("usage", undefined);
    app.decorate("media", undefined);
    app.decorate("backups", undefined);
    app.decorate("storedRescrub", undefined);
    app.decorate("files", undefined);
    app.decorate("bigUploads", undefined);
    app.decorate("schedules", undefined);
    app.decorate("scheduleProposals", undefined);
    app.decorate("fileExtracts", undefined);
    app.decorate("sharing", undefined);
    app.decorate("purge", undefined);
    app.decorate("memory", undefined);
    app.decorate("memoryProposals", undefined);
  }

  app.get(
    "/api/health",
    { config: { auth: "public", noResource: "service status" } },
    async (): Promise<HealthResponse> => ({
      status: "ok",
      service: "agent-lee",
      version: VERSION,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    }),
  );

  // The diagram frame (#182): its own sandboxing CSP, no data.
  registerMermaidFrame(app);
  // The map frame (#362): its own sandboxing CSP with Naver's map hosts only, no data — the client id from `.env`, or
  // the scripted stand-in in the e2e run and local tries.
  registerMapFrame(app, { clientId: config.mapsClientId, fake: config.fakeMapSdk });

  if (config.diagStream) registerDiag(app, opts.diag);

  // Unknown API routes are JSON 404s, never the SPA page.
  const apiNotFound = async (
    _req: unknown,
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  ) => reply.code(404).send({ error: "not_found" });
  const notFound = { auth: "public" as const, noResource: "catch-all 404 for unknown API paths" };
  app.all("/api", { config: notFound }, apiNotFound);
  app.all("/api/*", { config: notFound }, apiNotFound);

  if (opts.vite) {
    const { default: middie } = await import("@fastify/middie");
    const { createServer } = await import("vite");
    await app.register(middie);
    const vite = await createServer({
      root: WEB_ROOT,
      // A WebSocket upgrade on the app port would bypass every Fastify hook (trust boundary, gate, session), so
      // HMR never shares the app server: it gets its own loopback-only port, which the tunnel does not reach,
      // and is switched off entirely while the code gate is on.
      // Host is already checked by the trust boundary; let Vite serve the public host too.
      server: config.tempGateCode
        ? { middlewareMode: true, hmr: false, ws: false, allowedHosts: [config.publicHost] }
        : {
            middlewareMode: true,
            hmr: { host: "127.0.0.1", port: opts.hmrPort ?? 24678 },
            allowedHosts: [config.publicHost],
          },
      appType: "spa",
    });
    // API routes must reach Fastify; Vite's SPA fallback would otherwise answer /api/* with index.html.
    // Vite ends responses itself (onSend never runs), so set the base headers before handing over.
    // App pages answered by Fastify routes (`/a/...`, #27) get Vite's index.html from there.
    const indexFile = path.join(WEB_ROOT, "index.html");
    appPage = (url) => vite.transformIndexHtml(url, fs.readFileSync(indexFile, "utf8"));
    app.use((req, res, next) => {
      if (
        isApiPath(req.url) ||
        isGatePath(req.url) ||
        isArtifactPath(req.url) ||
        isPublicLinkPath(req.url) ||
        routerPath(req.url) === MERMAID_FRAME_PATH ||
        routerPath(req.url) === MAP_FRAME_PATH ||
        routerPath(req.url) === FAKE_MAP_SDK_PATH
      )
        return next();
      for (const [k, v] of Object.entries(BASE_HEADERS)) res.setHeader(k, v);
      return vite.middlewares(req, res, next);
    });
    app.addHook("onClose", async () => vite.close());
  } else {
    const webDist = opts.webDist ?? DEFAULT_WEB_DIST;
    if (fs.existsSync(path.join(webDist, "index.html"))) {
      const indexHtml = fs.readFileSync(path.join(webDist, "index.html"));
      appBuild = buildIdFromHtml(indexHtml.toString("utf8"));
      appPage = async () => indexHtml;
      await app.register(fastifyStatic, { root: webDist, index: ["index.html"], wildcard: false });
      // SPA fallback: client-side routes (e.g. /c/123) get index.html.
      app.setNotFoundHandler((req, reply) => {
        if ((req.method !== "GET" && req.method !== "HEAD") || isApiPath(req.url))
          return reply.code(404).send({ error: "not_found" });
        return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").send(indexHtml);
      });
    } else {
      // The path is not logged (log policy): the default is apps/web/dist — run "pnpm build" first.
      logEvent(app.log, "warn", "web.build_missing");
    }
  }

  return app;
}
