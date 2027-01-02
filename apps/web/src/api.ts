import {
  type ApproveDiscussionRequest,
  DiscussionJob,
  parseResearchJob,
  type ResearchKind,
  type ResearchScope,
  AdminRuntimesResponse,
  BackupItem,
  BackupsResponse,
  AdminSkillsResponse,
  AudioAdmin,
  DefaultsResponse,
  RuntimeOption,
  RuntimePolicy,
  SystemStatus,
  UserSkillsResponse,
  type RuntimeDefaults,
  AdminUsageReport,
  MyUsage,
  PriceTable,
  PriceTableResponse,
  UsageSettings,
  type ModelPrice,
  ArtifactDetail,
  ArtifactVersionContent,
  DeckStylesResponse,
  DocumentRef,
  ArtifactListResponse,
  MyArtifactsResponse,
  FILE_NAME_HEADER,
  UPLOAD_ID_HEADER,
  PIECE_SHA_HEADER,
  BigPieceAck,
  BigUploadState,
  FileListResponse,
  FileTextResponse,
  FileViewResponse,
  type FileLocator,
  UploadedFile,
  AdminUser,
  AuthState,
  Connection,
  ConnectionTestResult,
  Conversation,
  type ChangeSettingsRequest,
  ChatSettings,
  ConsumeFallbackNoticeResponse,
  NextStepsResponse,
  CreateUserResponse,
  ACCOUNT_HEADER,
  CSRF_HEADER,
  Message,
  Notification,
  NotificationList,
  NotificationPrefs,
  PushCheckResponse,
  PushDeviceList,
  PushKey,
  ResetPasswordResponse,
  SubscriptionLogin,
  UnreadCount,
  Run,
  type RunChoice,
  Schedule,
  SchedulesResponse,
  ScheduleRunsResponse,
  RunScheduleNowResponse,
  SchedulePreviewResponse,
  ScheduleOptionsResponse,
  ScheduleProposal,
  ConfirmScheduleProposalResponse,
  type CreateScheduleRequest,
  type UpdateScheduleRequest,
  type SchedulePreviewRequest,
  StartRunResponse,
  Share,
  SharedByMeResponse,
  SharesResponse,
  SharedView,
  ForkResponse,
  IncomingSharesResponse,
  ShareTargetsResponse,
  type ShareAudience,
  type ShareMode,
  type ConnectionAuthType,
  type Role,
  type RuntimeId,
  REFERENCE_ERRORS,
  ReferencesResponse,
  type ReferenceFormat,
  type ReferenceStyle,
  AdminInstructionsResponse,
  DOC_ERRORS,
  DocVersionDetail,
  DocVersionsResponse,
  InstructionDoc,
  InstructionsResponse,
  MEMORY_PROPOSAL_ERRORS,
  DREAMING_ERRORS,
  DreamingAdmin,
  DreamingPreview,
  DreamingUserStatus,
  MyDreaming,
  type SaveDreamingConfigRequest,
  type SaveDreamingSettingsRequest,
  type SaveNotificationPrefsRequest,
  type SaveYouthDreamingRequest,
  MemoryPrefs,
  MemoryProposal,
  type MemoryApplyMode,
  ACCESS_ERRORS,
  AdminPublicLinksResponse,
  CreatePublicLinkResponse,
  PUBLIC_LINK_ERRORS,
  PublicLink,
  PublicLinkCheck,
  PublicLinkSettings,
  PublicLinksResponse,
  AccessOverview,
  AccessPreview,
  AccessRegistration,
  AccessSync,
  AdminEmailChange,
  AdminEmailConfirmState,
  type AccessPreviewChange,
  type AccessRegisterRequest,
  MEDIA_ERRORS,
  MediaAdmin,
  MediaCatalog,
  VIDEO_JOB_ERRORS,
  VideoJob,
  COMPOSE_JOB_ERRORS,
  ComposeJob,
  type MediaKind,
  type MediaSettings,
  CreateMeetingResponse,
  MEETING_ERRORS,
  MEETING_SESSION_HEADER,
  MEETING_LIVE_AT_HEADER,
  MEETING_LIVE_RESET_HEADER,
  MEETING_LIVE_SAMPLE_HEADER,
  MEETING_LIVE_SEQ_HEADER,
  LiveFrameResponse,
  FILE_LIMITS,
  MEETING_SHA_HEADER,
  DictationAccess,
  DictationResult,
  MeetingAdmin,
  MeetingsState,
  MeetingTranscript,
  MeetingView,
  type MeetingPlace,
  type MeetingSourceLang,
  type MeetingTargetLang,
  UploadPieceResponse,
  ZipSkipped,
  ZipUploadResponse,
  type ZipSkipReason,
} from "@agentlee/shared";
import { noteResponseBuild, type BuildVerdict } from "./build-version.js";
import { outerEra, outerExpired } from "./outer-login.js";

const enc = encodeURIComponent;

/** #308: the account a write is decided for (the server refuses it in another account's session). */
const accountHeader = (account: string | undefined): Record<string, string> =>
  account ? { [ACCOUNT_HEADER]: account } : {};

/**
 * The account whose screens this page shows (#510): every write asked here says so, and the server refuses it in another
 * account's session. Kept when those screens go, so a late write of theirs is still checked; the next account's
 * screens set their own. The sign-in's own requests never carry it.
 */
let pageAccount: string | undefined;
export const setPageAccount = (account: string) => {
  pageAccount = account;
};

/** A send's answer always has the user message it wrote (#308: the composer shows it from this answer). */
const SendResponse = StartRunResponse.extend({ message: Message });

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** The whole error answer (e.g. `proposal_changed` carries the card as it is now). */
    readonly body: unknown = undefined,
    /** A refusal said to be JSON whose body could not be read (cut off, broken, empty): `unknown`, its status only. */
    readonly unread: boolean = false,
  ) {
    super(code);
  }
}

/**
 * An answer that arrived but could not be read (#262): a success whose JSON is broken (`json`), or whose content is not
 * what this page expects (`schema`). `build` is that answer's own build verdict: a page older or newer than the server
 * (`mismatch`) cannot read it — the fix is a reload, not a retry.
 */
export class ResponseReadError extends Error {
  constructor(
    readonly kind: "json" | "schema",
    readonly build: BuildVerdict,
    options?: { cause?: unknown },
  ) {
    super(`response_${kind}`, options);
    this.name = "ResponseReadError";
  }
}

/** Whether an answer declares JSON: its media type (before any `;` parameter), case and spaces aside. */
export const isJsonResponse = (res: Response): boolean =>
  (res.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase() === "application/json";

/** One answer of `ask()`: its body and what it says about the server's build (#262). */
type Answer = { body: unknown; build: BuildVerdict };

/** `v[key]` of an object body; anything else does not fit. */
function field(v: unknown, key: string): unknown {
  if (typeof v !== "object" || v === null) throw new TypeError(`no ${key}`);
  return (v as Record<string, unknown>)[key];
}

/**
 * Reads an answer with `fn`. Whatever does not fit — a schema refusal, a missing property, a body that is not an
 * object (`null`, a number) — is a `schema` failure carrying that answer's build verdict.
 */
function readWith<T>(a: Answer, fn: (body: unknown) => T): T {
  try {
    return fn(a.body);
  } catch (e) {
    throw new ResponseReadError("schema", a.build, { cause: e });
  }
}

/** `schema` read on an answer — the whole body, or its `key` property. */
const read = <T>(schema: { parse: (v: unknown) => T }, a: Answer, key?: string): T =>
  readWith(a, (body) => schema.parse(key === undefined ? body : field(body, key)));

/** The `error` code of a refusal's body: a string in an object body, else none (the status code decides). */
const errorField = (body: unknown): string | undefined => {
  const e = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return typeof e === "string" && e ? e : undefined;
};

/** Called when a request finds the session gone (401) — the app re-checks login and shows the login screen. */
let onUnauthenticated: () => void = () => {};
/** #308: the account a refused write was made for (`account_mismatch`; none: any): its screens lock at once. */
let onAccountMismatch: (account: string | undefined) => void = () => {};
export const setAccountMismatchHandler = (fn: (account: string | undefined) => void) => {
  onAccountMismatch = fn;
};
export const setUnauthenticatedHandler = (fn: () => void) => {
  onUnauthenticated = fn;
};

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * The outer layers (Cloudflare Access, the temporary code page) answer with these when *their* login ran out.
 * The app cannot renew those itself: reload the page so they can — they bring the user back to this address. Not while
 * something typed would go with it (#499): the page says so instead (outer-login.ts). `since`: what the request was
 * asked in (`outerEra`).
 */
const OUTER_AUTH = new Set(["gate_required", "access_denied", "access_not_configured"]);
let reloading = false;
function reauthenticateOuter(since: number) {
  if (reloading || !outerExpired(since)) return;
  reloading = true;
  window.location.reload();
}

/**
 * A fetch that failed outright may be Cloudflare Access sending an expired session to its login page (a
 * cross-origin redirect a fetch cannot follow). Check without following redirects; reload only in that case.
 */
async function checkOuterRedirect(since: number, signal?: AbortSignal) {
  try {
    // The failed request's own signal (#273 review r4): a request given up on meanwhile (its page gone, a newer
    // connection) never reloads the page for its late look — only a request still wanted does.
    const r = await fetch("/api/health", {
      redirect: "manual",
      credentials: "same-origin",
      ...(signal ? { signal } : {}),
    });
    noteResponseBuild(r);
    if (signal?.aborted) return;
    if (r.type === "opaqueredirect" || r.status === 401) reauthenticateOuter(since);
  } catch {
    // really offline / server down: nothing to re-authenticate
  }
}

/**
 * An answer of the app's own (JSON) that says nobody, another email in front, or another account (#308) is signed in
 * now: the screens are covered until who it is has been read again — they stay after a failed read (#499), so the
 * answer alone does not take them away. One rule for every request that reads its answer's code.
 */
function sessionRefused(status: number, error: string | undefined, url: string, account?: string) {
  if (
    error !== "account_mismatch" &&
    ((status !== 401 && error !== "access_email_mismatch") || url.startsWith("/api/auth/"))
  )
    return;
  onAccountMismatch(error === "account_mismatch" ? account : undefined);
  onUnauthenticated();
}

async function ask(
  method: Method,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
  /** Refusals whose status alone gives their code (the caller knows its route has one reason for it). */
  byStatus?: Readonly<Record<number, string>>,
): Promise<Answer> {
  if (method !== "GET" && !url.startsWith("/api/auth/"))
    headers = { ...accountHeader(pageAccount), ...headers };
  const since = outerEra();
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        // Cloudflare Access answers an expired session with 401 (not a login-page redirect) for such requests.
        "X-Requested-With": "XMLHttpRequest",
        // Required on every state-changing call (CSRF, see apps/server/src/auth/plugin.ts).
        ...(method === "GET" ? {} : { [CSRF_HEADER]: "1" }),
        // Only with a body: Fastify refuses an empty body declared as JSON (a body-less DELETE answered 400).
        // A Blob (a file upload, #22) is sent as it is, as raw bytes.
        ...(body === undefined
          ? {}
          : { "Content-Type": body instanceof Blob ? "application/octet-stream" : "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: body instanceof Blob ? body : JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
  } catch (e) {
    // A request this app gave up on (its deadline) says nothing about the outer login.
    if (!signal?.aborted) void checkOuterRedirect(since, signal);
    throw e;
  }
  // Before anything else: every answer, a refusal too, says which build the server runs (#262).
  const build = noteResponseBuild(res);
  const isJson = isJsonResponse(res);
  // A refusal that is not JSON is not our server's: decided by its status code at once — never wait for its body (a
  // proxy's error page may never finish). A 401/403 page comes from Access in front of the server: reload so it can
  // renew its login.
  if (!res.ok && !isJson) {
    void res.body?.cancel().catch(() => {});
    if (res.status === 401 || res.status === 403) reauthenticateOuter(since);
    throw new ApiError(res.status, "unknown", {});
  }
  // Settled as the status comes: nothing that happens to its body — cut off, never ending, the request given up on
  // meanwhile — changes it (#376 integration review 2).
  const settled = byStatus?.[res.status];
  if (settled) {
    void res.body?.cancel().catch(() => {});
    throw new ApiError(res.status, settled, {});
  }
  let text = "";
  try {
    text = await res.text();
  } catch (e) {
    // A body cut off by our own deadline is that deadline (#178 round 3); a success cut off by the network stays a
    // network error. A refusal is read by its status code whatever happened to its body.
    if (signal?.aborted || res.ok) throw e;
  }
  // No body (204, an empty answer that does not claim to be JSON) reads as `{}`, as before. A body that is not JSON
  // where JSON was asked for — an HTML page of something in front of the server — broken JSON, or a success that
  // declares JSON and sends nothing cannot be read (never taken for "done").
  let json: unknown = {};
  let unreadable: unknown = null;
  if (text === "") {
    if (isJson && res.ok && res.status !== 204 && res.status !== 205)
      unreadable = new SyntaxError("empty JSON body");
  } else {
    if (!isJson) unreadable = new Error("not json");
    else
      try {
        json = JSON.parse(text);
      } catch (e) {
        unreadable = e;
      }
  }
  if (!res.ok) {
    const error = unreadable ? undefined : errorField(json);
    if (error && OUTER_AUTH.has(error)) reauthenticateOuter(since);
    else sessionRefused(res.status, error, url, headers[ACCOUNT_HEADER]);
    // Only JSON gets here (above): a body that never came whole is told apart from one that says nothing we know.
    throw new ApiError(
      res.status,
      error ?? "unknown",
      unreadable ? {} : json,
      text === "" || unreadable !== null,
    );
  }
  if (unreadable) throw new ResponseReadError("json", build, { cause: unreadable });
  return { body: json, build };
}

/**
 * #286 (PR #293 r1): one live frame (16 kHz mono s16, about a second) for the provisional lines — its piece, its first
 * sample's place in the piece and in the tab's sample stream. A request of its own, apart from `ask()`: an answer the
 * outer login or the session refused, or a network failure, is only this frame's error (`ApiError` with its status and
 * code) — never a reload, a login screen or an outer-login check, which would cost the recording page its piece in
 * progress. Every other caller keeps `ask()`'s behaviour.
 */
async function sendLiveFrame(
  id: string,
  frame: { seq: number; sample: number; at: number; pcm: Int16Array; reset?: boolean },
  session: string,
  signal?: AbortSignal,
): Promise<LiveFrameResponse> {
  const res = await fetch(`/api/meetings/${enc(id)}/live`, {
    method: "PUT",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "X-Requested-With": "XMLHttpRequest",
      [CSRF_HEADER]: "1",
      "Content-Type": "application/octet-stream",
      [MEETING_SESSION_HEADER]: session,
      [MEETING_LIVE_SEQ_HEADER]: String(frame.seq),
      [MEETING_LIVE_SAMPLE_HEADER]: String(frame.sample),
      [MEETING_LIVE_AT_HEADER]: String(frame.at),
      ...(frame.reset ? { [MEETING_LIVE_RESET_HEADER]: "1" } : {}),
    },
    body: new Blob([frame.pcm as Int16Array<ArrayBuffer>]),
    ...(signal ? { signal } : {}),
  });
  let json: unknown = undefined;
  if (isJsonResponse(res))
    try {
      json = await res.json();
    } catch {
      json = undefined;
    }
  else void res.body?.cancel().catch(() => {});
  if (!res.ok) throw new ApiError(res.status, errorField(json) ?? "unknown", json ?? {});
  const p = LiveFrameResponse.safeParse(json);
  if (!p.success) throw new ApiError(res.status, "unknown", {});
  return p.data;
}

/**
 * Speech into the composer (#477): a request of its own, apart from `ask()`, as a live frame's is — whatever refused it
 * (the outer login ran out, the network failed, another address it was sent on to: never followed, the sound goes
 * nowhere else) is only this request's error; no reload, no look at the outer login, so what is typed stays. The
 * account's own rules are `ask()`'s (`sessionRefused`): the screens lock until the sign-in is read again.
 */
async function askDictation<T>(
  schema: { parse: (v: unknown) => T },
  sent?: { sound: Blob; account: string | undefined; signal: AbortSignal },
): Promise<T> {
  const res = await fetch("/api/dictation", {
    credentials: "same-origin",
    redirect: "error",
    headers: {
      Accept: "application/json",
      "X-Requested-With": "XMLHttpRequest",
      ...(sent ? { [CSRF_HEADER]: "1", "Content-Type": "audio/webm", ...accountHeader(sent.account) } : {}),
    },
    ...(sent ? { method: "POST", body: sent.sound, signal: sent.signal } : {}),
  });
  if (!isJsonResponse(res)) {
    void res.body?.cancel().catch(() => {});
    throw new ApiError(res.status, "unknown", {});
  }
  const json: unknown = await res.json();
  if (res.ok) return schema.parse(json);
  const code = errorField(json) ?? "unknown";
  // (The outer login ran out: only an error here, as above.)
  if (!OUTER_AUTH.has(code)) sessionRefused(res.status, code, "/api/dictation", sent?.account);
  throw new ApiError(res.status, code, json);
}
export const dictationApi = {
  available: async () => (await askDictation(DictationAccess)).available,
  /** The recording's words; "" when nothing was said. */
  write: async (sound: Blob, account: string | undefined, signal: AbortSignal) =>
    (await askDictation(DictationResult, { sound, account, signal })).text,
};

/** A request whose answer is used as it is (or not at all): its body. */
const call = async (...args: Parameters<typeof ask>) => (await ask(...args)).body;

/** Cloudflare's own logout page for the Access application (served by Cloudflare in front of the app, #178). */
export const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";
let leavingAccess = false;
/**
 * Signing out on the public host (#178): the app session is already gone; Access must end too, or the next page
 * load would sign the user straight back in. From here on this page never starts an Access sign-in again.
 */
export function signOutOfAccess(): void {
  leavingAccess = true;
  window.location.assign(ACCESS_LOGOUT_PATH);
}
export const isLeavingAccess = () => leavingAccess;

let accessLoginInFlight: Promise<AuthState> | null = null;

/** How long a sign-in waits for the cross-tab lock, and for each of its requests, before giving up (#178 round 2). */
export const ACCESS_LOGIN_TIMEOUT_MS = 8_000;
const accessLoginTimeout = () => new ApiError(0, "access_login_timeout");

/** `run` with its own AbortController that fires after `ms`; an abort surfaces as `access_login_timeout`. */
async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await run(ctl.signal);
  } catch (e) {
    throw ctl.signal.aborted ? accessLoginTimeout() : e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tabs of this browser booting together (#178 round 1): one at a time across tabs (Web Locks), and each looks at
 * the login state first — a tab that waited finds the session the first one started (the cookie jar is shared)
 * and starts none of its own. Without Web Locks it still works, at worst with one spare session per extra tab.
 * Waiting for the lock is abortable (a tab stuck holding it never blocks the others for good), and every request
 * inside it has its own deadline — aborting the lock wait alone would not stop work already running under it, and
 * an aborted request is what lets the holder go and release the lock.
 */
async function acrossTabs<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return fn();
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), ACCESS_LOGIN_TIMEOUT_MS);
  let acquired = false;
  try {
    return await locks.request("agentlee-access-login", { signal: wait.signal }, () => {
      // Got the lock: from here the requests' own deadlines apply, not the wait's.
      acquired = true;
      clearTimeout(timer);
      return fn();
    });
  } catch (e) {
    if (!acquired && wait.signal.aborted) throw accessLoginTimeout();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const accessLoginOnce = () =>
  acrossTabs(async () => {
    const now = read(
      AuthState,
      await withDeadline(ACCESS_LOGIN_TIMEOUT_MS, (signal) =>
        ask("GET", "/api/auth/state", undefined, {}, signal),
      ),
    );
    if (now.user) return now;
    return read(
      AuthState,
      await withDeadline(ACCESS_LOGIN_TIMEOUT_MS, (signal) =>
        ask("POST", "/api/auth/access-login", {}, {}, signal),
      ),
    );
  });

export const auth = {
  state: async () => read(AuthState, await ask("GET", "/api/auth/state")),
  /**
   * Single sign-on through Cloudflare Access (#178): one call at a time in this page however many screens ask,
   * and one at a time across this browser's tabs.
   */
  accessLogin: (): Promise<AuthState> =>
    (accessLoginInFlight ??= accessLoginOnce().finally(() => {
      accessLoginInFlight = null;
    })),
  setup: async (name: string, password: string) =>
    read(AuthState, await ask("POST", "/api/auth/setup", { name, password })),
  login: async (email: string, password: string) =>
    read(AuthState, await ask("POST", "/api/auth/login", { email, password })),
  logout: async () => read(AuthState, await ask("POST", "/api/auth/logout", {})),
  changePassword: async (currentPassword: string, newPassword: string) =>
    read(AuthState, await ask("POST", "/api/auth/password", { currentPassword, newPassword })),
};

export const admin = {
  users: async () => read(AdminUser.array(), await ask("GET", "/api/admin/users"), "users"),
  create: async (name: string, email: string, role: Role, youth = false) =>
    read(CreateUserResponse, await ask("POST", "/api/admin/users", { name, email, role, youth })),
  deactivate: async (id: string) => call("POST", `/api/admin/users/${encodeURIComponent(id)}/deactivate`, {}),
  resetPassword: async (id: string) =>
    read(
      ResetPasswordResponse,
      await ask("POST", `/api/admin/users/${encodeURIComponent(id)}/reset-password`, {}),
    ),
  /** Name, email, role (#35). */
  update: async (id: string, patch: { name?: string; email?: string; role?: Role }) =>
    read(AdminUser, await ask("PATCH", `/api/admin/users/${enc(id)}`, patch), "user"),
  setYouth: async (id: string, youth: boolean) =>
    read(AdminUser, await ask("PUT", `/api/admin/users/${enc(id)}/youth`, { youth }), "user"),
  /** The admin's initial defaults for a user (FR-12.4); null = the service default. */
  setInitialDefaults: async (id: string, defaults: RuntimeDefaults | null) =>
    read(AdminUser, await ask("PUT", `/api/admin/users/${enc(id)}/defaults`, { defaults }), "user"),
  policies: async (id: string) =>
    read(RuntimePolicy.array(), await ask("GET", `/api/admin/users/${enc(id)}/runtime-policies`), "items"),
  setPolicies: async (id: string, items: RuntimePolicy[]) =>
    read(
      RuntimePolicy.array(),
      await ask("PUT", `/api/admin/users/${enc(id)}/runtime-policies`, { items }),
      "items",
    ),
  userSkills: async (id: string) =>
    read(UserSkillsResponse, await ask("GET", `/api/admin/users/${enc(id)}/skills`)),
  setUserSkill: async (id: string, name: string, enabled: boolean) =>
    read(
      UserSkillsResponse,
      await ask("PUT", `/api/admin/users/${enc(id)}/skills/${enc(name)}`, { enabled }),
    ),
  skills: async () => read(AdminSkillsResponse, await ask("GET", "/api/admin/skills")).skills,
  setServerSkill: async (name: string, enabled: boolean) =>
    read(AdminSkillsResponse, await ask("PUT", `/api/admin/skills/${enc(name)}`, { enabled })).skills,
  /** 회의록 모드 (#273): the server-wide switch (off by default). */
  meetings: async () => read(MeetingAdmin, await ask("GET", "/api/admin/meetings")),
  setMeetings: async (enabled: boolean) =>
    read(MeetingAdmin, await ask("PUT", "/api/admin/meetings", { enabled })),
  /** 음성 전사 (#173): the OpenRouter fallback switch. */
  audio: async () => read(AudioAdmin, await ask("GET", "/api/admin/audio")),
  setAudioFallback: async (fallback: boolean) =>
    read(AudioAdmin, await ask("PUT", "/api/admin/audio", { fallback })),
  /** 미디어 생성 (#238): the OpenRouter key, per-kind models and the cost limits. */
  media: async () => read(MediaAdmin, await ask("GET", "/api/admin/media")),
  setMediaKey: async (key: string, expectedGeneration: string) =>
    read(MediaAdmin, await ask("PUT", "/api/admin/media/key", { key, expectedGeneration })),
  deleteMediaKey: async (expectedGeneration: string) =>
    read(MediaAdmin, await ask("DELETE", "/api/admin/media/key", { expectedGeneration })),
  checkMediaKey: async (expectedGeneration: string) =>
    read(MediaAdmin, await ask("POST", "/api/admin/media/key/check", { expectedGeneration })),
  /** `generation`: the screen's key generation — the server refuses a read for another one (`media_key_changed`). */
  mediaCatalog: async (kind: MediaKind, fresh = false, generation?: string) => {
    const q = new URLSearchParams();
    if (fresh) q.set("fresh", "1");
    if (generation !== undefined) q.set("generation", generation);
    const qs = q.toString();
    return read(MediaCatalog, await ask("GET", `/api/admin/media/catalog/${enc(kind)}${qs ? `?${qs}` : ""}`));
  },
  saveMediaSettings: async (settings: MediaSettings, expectedRevision: string) =>
    read(MediaAdmin, await ask("PUT", "/api/admin/media/settings", { settings, expectedRevision })),
  runtimes: async () => read(AdminRuntimesResponse, await ask("GET", "/api/admin/runtimes")).items,
  system: async () => read(SystemStatus, await ask("GET", "/api/admin/system")),
  /** Backups (#37): list and "지금 백업". Restore is the CLI only. */
  backups: async () => read(BackupsResponse, await ask("GET", "/api/admin/backups")),
  backupNow: async () => read(BackupItem, await ask("POST", "/api/admin/backups", {}), "item"),
  /** Family shared connections (#17): API keys only. */
  sharedConnections: async () =>
    read(Connection.array(), await ask("GET", "/api/admin/connections"), "items"),
  addShared: async (body: { runtime: RuntimeId; secret: string; label?: string }) =>
    read(
      Connection,
      await ask("POST", "/api/admin/connections", { ...body, authType: "api_key" }),
      "connection",
    ),
  testShared: async (id: string) =>
    read(ConnectionTestResult, await ask("POST", `/api/admin/connections/${enc(id)}/test`, {}), "result"),
  removeShared: async (id: string) => call("DELETE", `/api/admin/connections/${enc(id)}`),
  /** A member's personal connections: list, register on their behalf (API keys), test as them, remove. */
  userConnections: async (id: string) =>
    read(Connection.array(), await ask("GET", `/api/admin/users/${enc(id)}/connections`), "items"),
  addUserConnection: async (id: string, body: { runtime: RuntimeId; secret: string }) =>
    read(
      Connection,
      await ask("POST", `/api/admin/users/${enc(id)}/connections`, { ...body, authType: "api_key" }),
      "connection",
    ),
  testUserConnection: async (id: string, connectionId: string) =>
    read(
      ConnectionTestResult,
      await ask("POST", `/api/admin/users/${enc(id)}/connections/${enc(connectionId)}/test`, {}),
      "result",
    ),
  removeUserConnection: async (id: string, connectionId: string) =>
    call("DELETE", `/api/admin/users/${enc(id)}/connections/${enc(connectionId)}`),
};

/** 관리자 → Access (#36, FR-15): registration, comparison/preview, apply, retry, manual mode, admin email change. */
export const access = {
  overview: async () => read(AccessOverview, await ask("GET", "/api/admin/access")),
  register: async (body: AccessRegisterRequest) =>
    read(AccessRegistration, await ask("PUT", "/api/admin/access/registration", body), "registration"),
  unregister: async () => read(AccessOverview, await ask("DELETE", "/api/admin/access/registration")),
  preview: async (change?: AccessPreviewChange) =>
    read(AccessPreview, await ask("POST", "/api/admin/access/preview", change ? { change } : {})),
  apply: async (p: { revision: string; final: string[] }) =>
    read(AccessSync, await ask("POST", "/api/admin/access/apply", p), "sync"),
  retry: async () => read(AccessSync, await ask("POST", "/api/admin/access/retry", {}), "sync"),
  manualDone: async (final: string[]) =>
    read(AccessSync, await ask("POST", "/api/admin/access/manual-done", { final }), "sync"),
  requestAdminEmail: async (email: string) =>
    read(AdminEmailChange, await ask("POST", "/api/admin/access/admin-email", { email }), "change"),
  cancelAdminEmail: async () =>
    read(AdminEmailChange, await ask("POST", "/api/admin/access/admin-email/cancel", {}), "change"),
  /** FR-15.7 step 3, from the admin's existing session through Access with the new email. */
  confirmState: async () => read(AdminEmailConfirmState, await ask("GET", "/api/access/admin-email/confirm")),
  confirm: async () => read(AuthState, await ask("POST", "/api/access/admin-email/confirm", {})),
};

/** 설정 → 기본 런타임·모델 (FR-12.1, #35): what the picker may show and the saved defaults. */
export const settings = {
  runtimes: async () => read(RuntimeOption.array(), await ask("GET", "/api/runtimes"), "items"),
  /** The chip (#19): only runtimes that can answer now (allowed, with a passed connection or none needed). */
  usableRuntimes: async () => read(RuntimeOption.array(), await ask("GET", "/api/runtimes/usable"), "items"),
  defaults: async () => read(DefaultsResponse, await ask("GET", "/api/settings/defaults")),
  /** The new-conversation chip (#19): what `change` makes of `base`, computed by the server (403 when refused). */
  preview: async (base: ChatSettings | null, change: ChangeSettingsRequest) =>
    read(ChatSettings, await ask("POST", "/api/settings/preview", { base, change })),
  setDefaults: async (defaults: RuntimeDefaults | null) =>
    read(DefaultsResponse, await ask("PUT", "/api/settings/defaults", { defaults })),
};

export const conversations = {
  /** One page of the list; pass the returned cursor for the next one. Says the page's account, as a write does. */
  list: async (q = "", cursor?: string, signal?: AbortSignal) => {
    const a = await ask(
      "GET",
      `/api/conversations?limit=50${q ? `&q=${enc(q)}` : ""}${cursor ? `&cursor=${enc(cursor)}` : ""}`,
      undefined,
      accountHeader(pageAccount),
      signal,
    );
    return readWith(a, (body) => ({
      items: Conversation.array().parse(field(body, "items")),
      nextCursor: field(body, "nextCursor") as string | null,
    }));
  },
  /** Says the page's account too. */
  get: async (id: string) =>
    read(
      Conversation,
      await ask("GET", `/api/conversations/${enc(id)}`, undefined, accountHeader(pageAccount)),
    ),
  /** Starts on the defaults (FR-12.6 fallback by the server); `settings` = a chip choice made before sending. */
  /** `account`: the account the page makes it for (#308) — another session's is refused, nothing made. */
  create: async (settings?: ChangeSettingsRequest, account?: string) =>
    read(
      Conversation,
      await ask("POST", "/api/conversations", settings ? { settings } : {}, accountHeader(account)),
    ),
  /** The chip (#19): from the next message on. */
  changeSettings: async (id: string, change: ChangeSettingsRequest, account?: string) =>
    read(
      Conversation,
      await ask("PUT", `/api/conversations/${enc(id)}/settings`, change, accountHeader(account)),
    ),
  /** Takes the fallback notice (#19): non-null only for the one caller that got it. */
  consumeFallbackNotice: async (id: string) =>
    read(
      ConsumeFallbackNoticeResponse,
      await ask("POST", `/api/conversations/${enc(id)}/fallback-notice/consume`, {}),
    ).notice,
  rename: async (id: string, title: string) =>
    read(Conversation, await ask("PATCH", `/api/conversations/${enc(id)}`, { title })),
  /** The schedule result conversation was opened (#56): its "새 결과" goes. */
  resultSeen: async (id: string, messageId?: string) =>
    read(
      Conversation,
      await ask("POST", `/api/conversations/${enc(id)}/result-seen`, messageId ? { messageId } : {}),
    ),
  pin: async (id: string, pinned: boolean) =>
    read(Conversation, await ask("PATCH", `/api/conversations/${enc(id)}`, { pinned })),
  /** 자료 조사 모드 (FR-5.5, #25): the next reply of this conversation gets the research instructions. */
  research: async (id: string, researchMode: boolean) =>
    read(Conversation, await ask("PATCH", `/api/conversations/${enc(id)}`, { researchMode })),
  remove: async (id: string) => call("DELETE", `/api/conversations/${enc(id)}`),
  /** A page of messages, oldest → newest; `before` asks for the page older than that seq. */
  messages: async (id: string, before?: number, signal?: AbortSignal) => {
    const a = await ask(
      "GET",
      `/api/conversations/${enc(id)}/messages?limit=100${before ? `&before=${before}` : ""}`,
      undefined,
      {},
      signal,
    );
    return readWith(a, (body) => ({
      items: Message.array().parse(field(body, "items")),
      nextBefore: field(body, "nextBefore") as number | null,
    }));
  },
  /**
   * `choice`: runtime / model / connection for this reply (#17, #19); none = the defaults. `fileIds`: uploaded,
   * unsent files of this conversation that go with the message (#22).
   */
  send: async (
    id: string,
    text: string,
    choice: RunChoice = {},
    fileIds: string[] = [],
    key = newKey(),
    account?: string,
  ) =>
    read(
      SendResponse,
      await ask(
        "POST",
        `/api/conversations/${enc(id)}/messages`,
        { ...choice, text, ...(fileIds.length ? { fileIds } : {}) },
        // #308: the composer's send brings its own key (the same one on "다시 보내기"), and the account it is for.
        { "Idempotency-Key": key, ...accountHeader(account) },
      ),
    ),
  /**
   * "수정 후 다시 보내기": replaces a user message (and everything after it) and starts a new reply. `lastSeq`: the last
   * message shown here (#606).
   */
  edit: async (id: string, messageId: string, text: string, lastSeq: number) =>
    read(
      StartRunResponse,
      await ask(
        "POST",
        `/api/conversations/${enc(id)}/messages/${enc(messageId)}/edit`,
        { text, lastSeq },
        { "Idempotency-Key": newKey() },
      ),
    ),
  /** "다시 생성": replaces an assistant reply with a new one. */
  regenerate: async (id: string, messageId: string, choice: RunChoice = {}) =>
    read(
      StartRunResponse,
      await ask("POST", `/api/conversations/${enc(id)}/messages/${enc(messageId)}/regenerate`, choice, {
        "Idempotency-Key": newKey(),
      }),
    ),
  /** 이어서 할 일 (#668): what to do after this answer, written now — or none. */
  nextSteps: async (id: string, messageId: string, signal: AbortSignal) =>
    read(
      NextStepsResponse,
      await ask("POST", `/api/conversations/${enc(id)}/messages/${enc(messageId)}/next`, {}, {}, signal),
    ).items,
  /** One of them was sent: counted, nothing more. */
  nextUsed: async (id: string, messageId: string) =>
    call("POST", `/api/conversations/${enc(id)}/messages/${enc(messageId)}/next`, { used: true }),
  activeRun: async (id: string, signal?: AbortSignal) => {
    const a = await ask("GET", `/api/conversations/${enc(id)}/active-run`, undefined, {}, signal);
    // `{ run: null }`: nothing running. Any other body is read inside, so a misfit keeps this answer's verdict.
    return readWith(a, (body) => {
      const run = field(body, "run");
      return run === null ? null : Run.parse(run);
    });
  },
};

/** Every notification query lives under this key (badge and list), so one invalidation refreshes both. */
export const NOTIFICATIONS_KEY = ["notifications"] as const;

/** Inbox (🔔) and notification settings (#34). */
export const notifications = {
  list: async () => read(NotificationList, await ask("GET", "/api/notifications?limit=100")),
  unread: async () => read(UnreadCount, await ask("GET", "/api/notifications/unread")).unread,
  read: async (id: string) => read(Notification, await ask("POST", `/api/notifications/${enc(id)}/read`, {})),
  readAll: async () => read(UnreadCount, await ask("POST", "/api/notifications/read-all", {})).unread,
  test: async () => call("POST", "/api/notifications/test", {}),
  prefs: async () => read(NotificationPrefs, await ask("GET", "/api/notifications/prefs")),
  /** Only the changed fields (the server merges them; quiet hours as a pair). */
  setPrefs: async (p: SaveNotificationPrefsRequest) =>
    read(NotificationPrefs, await ask("PUT", "/api/notifications/prefs", p)),
};

/** Web push devices (#34). */
export const push = {
  key: async () => read(PushKey, await ask("GET", "/api/push/key")).publicKey,
  /** The account's devices and this session's tag. */
  devices: async () => read(PushDeviceList, await ask("GET", "/api/push/devices")),
  /**
   * Registers this browser for the session tagged `sessionTag` (409 `session_changed` if the browser is now
   * signed in to another one); `replaces` = this session's older device, swapped in one server transaction.
   */
  register: async (sub: PushSubscriptionJSON, label: string, sessionTag: string, replaces?: string) =>
    read(
      PushDeviceList,
      await ask("POST", "/api/push/devices", {
        ...sub,
        label,
        sessionTag,
        ...(replaces ? { replaces } : {}),
      }),
    ),
  /** Removes every device of this login session ("끄기" on this device). */
  removeCurrent: async () => read(PushDeviceList, await ask("DELETE", "/api/push/devices/current")),
  remove: async (id: string) => read(PushDeviceList, await ask("DELETE", `/api/push/devices/${enc(id)}`)),
  /** Is this endpoint hash the one registered by my session? (compared on the server) */
  check: async (endpointHash: string) =>
    read(PushCheckResponse, await ask("POST", "/api/push/devices/check", { endpointHash })).match,
};

/** 설정 → 내 런타임 연결 (#17). Credentials go up once and never come back — the list shows a hint only. */
export const connections = {
  list: async () => read(Connection.array(), await ask("GET", "/api/connections"), "items"),
  create: async (body: {
    runtime: RuntimeId;
    authType: ConnectionAuthType;
    secret: string;
    label?: string;
  }) => read(Connection, await ask("POST", "/api/connections", body), "connection"),
  test: async (id: string) =>
    read(ConnectionTestResult, await ask("POST", `/api/connections/${enc(id)}/test`, {}), "result"),
  remove: async (id: string) => call("DELETE", `/api/connections/${enc(id)}`),
  /** Codex ChatGPT device-code login (#18): start, poll, cancel. `connectionId` = log in again on it. */
  startLogin: async (body: { runtime: "codex"; connectionId?: string }) =>
    read(SubscriptionLogin, await ask("POST", "/api/connections/logins", body), "login"),
  /** One poll; `signal` ends a request that hangs. */
  login: async (id: string, signal?: AbortSignal) => {
    const a = await ask("GET", `/api/connections/logins/${enc(id)}`, undefined, {}, signal);
    return readWith(a, (body) => {
      const connection = field(body, "connection");
      return {
        login: SubscriptionLogin.parse(field(body, "login")),
        connection: connection ? Connection.parse(connection) : null,
      };
    });
  },
  cancelLogin: async (id: string) => call("DELETE", `/api/connections/logins/${enc(id)}`),
};

/** Usage (#32): my own this month (sidebar, settings) and the admin's report, price table and threshold. */
export const USAGE_KEY = ["usage"] as const;
export const usage = {
  mine: async () => read(MyUsage, await ask("GET", "/api/usage/me")),
  report: async () => read(AdminUsageReport, await ask("GET", "/api/admin/usage")),
  prices: async () => read(PriceTableResponse, await ask("GET", "/api/admin/usage/prices")),
  savePrices: async (prices: ModelPrice[]) =>
    read(PriceTable, await ask("PUT", "/api/admin/usage/prices", { prices })),
  saveSettings: async (s: UsageSettings) =>
    read(UsageSettings, await ask("PUT", "/api/admin/usage/settings", s)),
};

/** What the card of a 깊이 조사 and of a 토론 (#665) do alike, each job read as its own kind. */
export type JobApi<J> = ReturnType<typeof jobApi<J>>;
const jobApi = <J>(as: { parse: (raw: unknown) => J }) => ({
  get: async (id: string, signal?: AbortSignal) =>
    read(as, await ask("GET", `/api/research/${enc(id)}`, undefined, {}, signal)),
  clarify: async (id: string, answer: string) =>
    read(as, await ask("POST", `/api/research/${enc(id)}/clarify`, { answer })),
  cancel: async (id: string) => read(as, await ask("POST", `/api/research/${enc(id)}/cancel`, {})),
  stop: async (id: string) => read(as, await ask("POST", `/api/research/${enc(id)}/stop`, {})),
});

const starting = (kind?: ResearchKind) => async (conversationId: string, text: string, fileIds: string[]) =>
  (await call("POST", `/api/conversations/${enc(conversationId)}/research`, {
    text,
    ...(kind ? { kind } : {}),
    ...(fileIds.length ? { fileIds } : {}),
  })) as { job: unknown; message: unknown; assistant: unknown };

/** 깊이 조사 (#211): start from a conversation, then the card's actions. */
export const research = {
  ...jobApi({ parse: parseResearchJob }),
  start: starting(),
  eventsUrl: (id: string) => `/api/research/${enc(id)}/events`,
  approve: async (id: string, subQuestions?: { question: string; scope: ResearchScope }[]) =>
    read(
      { parse: parseResearchJob },
      await ask("POST", `/api/research/${enc(id)}/approve`, subQuestions ? { subQuestions } : {}),
    ),
};

/** 토론 (#665): its card's actions; `edits`: the kind and the people as the card was left. */
export const discussion = {
  ...jobApi(DiscussionJob),
  start: starting("discussion"),
  approve: async (id: string, edits: ApproveDiscussionRequest = {}) =>
    read(DiscussionJob, await ask("POST", `/api/research/${enc(id)}/approve`, edits)),
};

/** 영상 생성 (#238 stage 3): the confirmation card of a `video_generate` call, and its job. */
export const videoJobs = {
  get: async (id: string) => read(VideoJob, await ask("GET", `/api/video-jobs/${enc(id)}`)),
  eventsUrl: (id: string) => `/api/video-jobs/${enc(id)}/events`,
  /** Names what the card showed: its version and, when it starts from one, its picture. */
  approve: async (id: string, j: Pick<VideoJob, "version" | "firstFrameFileId">) =>
    read(
      VideoJob,
      await ask("POST", `/api/video-jobs/${enc(id)}/approve`, {
        version: j.version,
        ...(j.firstFrameFileId ? { firstFrameFileId: j.firstFrameFileId } : {}),
      }),
    ),
  setLength: async (id: string, version: number, durationSec: number) =>
    read(VideoJob, await ask("POST", `/api/video-jobs/${enc(id)}/length`, { version, durationSec })),
  dismiss: async (id: string, version: number) =>
    read(VideoJob, await ask("POST", `/api/video-jobs/${enc(id)}/dismiss`, { version })),
};

/** 멀티미디어 합성 (#238 stage 4): the job of a `compose_video` call, and its subtitle track. */
export const composeJobs = {
  get: async (id: string) => read(ComposeJob, await ask("GET", `/api/compose-jobs/${enc(id)}`)),
  eventsUrl: (id: string) => `/api/compose-jobs/${enc(id)}/events`,
  subtitlesUrl: (id: string) => `/api/compose-jobs/${enc(id)}/subtitles.vtt`,
};

export const runs = {
  get: async (id: string) => read(Run, await ask("GET", `/api/runs/${enc(id)}`)),
  interrupt: async (id: string) => read(Run, await ask("POST", `/api/runs/${enc(id)}/interrupt`, {})),
};

/** One key per user action, so a retried request (double tap, flaky network) never starts a second reply. */
export function newKey(): string {
  return `k-${crypto.randomUUID()}`;
}

/**
 * The conversation file limit (#340, FR-4.6), said the same way in all three places — the composer's check before an
 * upload, the server's refusal (`too_many_files`) and the 📎 button: files the agent made take places too, and what to
 * do when they are all taken.
 */
export const TOO_MANY_FILES_TEXT = `한 대화의 파일은 ${FILE_LIMITS.perConversation}개까지예요(에이전트가 만든 파일 포함). 다 차면 새 대화에서 이어서 해 주세요.`;

/**
 * The formats a file may be (#361 C14, FR-4.2), said the same way in both places — the composer's check before an
 * upload and the server's refusal (`file_type_unsupported`). Representative names: 한글 = HWP·HWPX, 텍스트 = TXT·MD,
 * 영상 = MP4·MOV (`FILE_KINDS`; a test keeps every kind named), and zip — unpacked into those (#372 C12).
 */
export const UNSUPPORTED_TYPE_TEXT =
  "지원하지 않는 형식이에요. PDF·한글·Word·Excel·CSV·PowerPoint·텍스트·PNG·JPG·WebP·음성(M4A·AAC·MP3·WAV)·영상(MP4·MOV)·zip만 올릴 수 있어요.";

const MB = 1024 * 1024;
/**
 * The size limits by kind (#376 C2(d)): audio and video 500 MB, every other file 50 MB — said from the same constants
 * (`FILE_LIMITS`) on the 📎 button, before an upload and in the server's refusal (`file_too_large`).
 */
export const FILE_SIZE_LIMITS = `음성·영상 ${FILE_LIMITS.bigBytes / MB}MB, 그 밖 ${FILE_LIMITS.bytes / MB}MB`;
/** 토론 (#665) is turned off (`DISCUSSION_ENABLED`): beside its button, on a card that waits, and when refused. */
export const DISCUSSION_OFF_TEXT = "토론은 지금 새로 시작할 수 없어요. 저장된 토론은 그대로 읽을 수 있어요.";
export const FILE_TOO_LARGE_TEXT = `파일이 너무 커요. 음성·영상은 ${FILE_LIMITS.bigBytes / MB}MB, 그 밖의 파일은 ${FILE_LIMITS.bytes / MB}MB까지 올릴 수 있어요.`;
/** Before an upload (#376): over its kind's limit (`fileLimitOf`). */
export const overLimitText = (limit: number) => `${limit / MB}MB를 넘어서 올릴 수 없어요.`;
/** A big upload's chip (#376 Q5 A): its progress, waiting for the connection, waiting for its turn. */
export const BIG_PROGRESS_TEXT = (percent: number) => `나눠 보내는 중 ${percent}%`;
export const BIG_WAITING_TEXT = "연결을 기다리는 중이에요. 연결되면 이어서 보낼게요.";
export const BIG_QUEUED_TEXT = "차례를 기다리는 중";
/** What the server refuses a big upload's start, piece or finish for with these statuses — one reason each. */
const BIG_BY_STATUS: Readonly<Record<number, string>> = { 410: "upload_expired", 507: "upload_disk_full" };
/** A big upload that the server dropped for its time (#376 Q3 A — the same server, `boot` unchanged). */
export const BIG_EXPIRED_TEXT = "오래 멈춰서 올리지 못했어요. 처음부터 다시 올려 주세요.";
/** …and one a restart cut off (another `boot`). */
export const BIG_RESTARTED_TEXT = "서버가 다시 시작해서 올리기가 끊겼어요. 다시 올려 주세요.";

/** Why a zip's entry was left out (#372 C8), next to its name in the composer's notice. */
export const ZIP_SKIP_TEXT: Record<ZipSkipReason, string> = {
  unsupported: "지원하지 않는 형식",
  empty: "빈 파일",
  mismatch: "내용이 확장자와 다름",
  nested: "압축 안의 압축은 풀지 않아요",
  too_large: "50MB 넘음",
};

const MESSAGES: Record<string, string> = {
  invalid_share_target: "가족 계정에게만 공유할 수 있어요.",
  share_boundary_not_found: "고른 메시지를 이 대화에서 찾지 못했어요.",
  share_run_in_progress: "답을 쓰는 중이에요. 답이 끝난 뒤에 공유해 주세요.",
  share_revoked: "이미 꺼진 공유예요.",
  email_taken: "이미 등록된 이메일이에요.",
  cannot_change_self: "본인 계정에는 할 수 없어요.",
  last_admin: "관리자가 한 명도 남지 않게 할 수는 없어요. 다른 관리자를 먼저 지정하세요.",
  admin_email_change: "관리자 이메일은 Access 확인 절차(#36)로만 바꿔요.",
  subscription_self_only: "구독은 그 계정 주인이 직접 연결해야 해요.",
  forbidden: "권한이 없어요.",
  invalid_credentials: "이메일 또는 비밀번호가 맞지 않아요.",
  too_many_attempts: "시도가 너무 많아요. 15분 뒤에 다시 시도하세요.",
  access_email_mismatch: "Cloudflare로 로그인한 이메일과 같은 계정으로만 들어올 수 있어요.",
  access_no_account: "이 이메일로 쓸 수 있는 계정이 없어요. 관리자에게 문의하세요.",
  access_login_timeout: "로그인 응답이 늦어요. 잠시 뒤 다시 시도하세요.",
  already_set_up: "관리자 계정이 이미 있어요. 로그인하세요.",
  invalid_request: "입력값을 확인하세요.",
  csrf: "요청이 거부됐어요. 페이지를 새로 고친 뒤 다시 시도하세요.",
  run_in_progress: "아직 답하는 중이에요. 끝나거나 멈춘 뒤에 보내세요.",
  later_message: "이 답변 뒤에 새 메시지가 있어 다시 생성하지 않았어요. 화면을 새로 고치면 보여요.",
  unseen_message:
    "이 메시지 뒤에 새 메시지가 있어 고치지 않았어요. 화면을 새로 고치면 보여요. 고치던 글과 입력창의 글은 없어지니 먼저 복사해 두세요.",
  account_mismatch: "이 브라우저의 로그인 계정이 바뀌었어요. 보내지 않았어요 — 로그인을 다시 확인할게요.",
  not_found: "찾을 수 없어요.",
  password_change_required: "임시 비밀번호를 먼저 바꿔야 해요. 화면을 새로 고쳐 주세요.",
  idempotency_conflict: "다른 대화에서 이미 보낸 메시지로 확인돼 보내지 않았어요.",
  share_own_item: "내가 공유한 것에는 할 수 없어요.",
  share_not_schedule_result: "예약 결과를 공유받은 것에서만 켤 수 있어요.",
  fork_unavailable: "이 서버에서는 지금 복사할 수 없어요.",
  unknown_skill: "목록에 없는 스킬이 들어 있어요. 화면을 새로 고친 뒤 다시 저장해 주세요.",
  invalid_secret: "키 형식이 맞지 않아요. 복사한 값을 다시 확인하세요.",
  subscription_not_allowed: "이 계정에서는 이 구독을 연결할 수 없어요.",
  unsupported_auth: "아직 지원하지 않는 연결 방식이에요.",
  login_required: "ChatGPT 계정은 ‘ChatGPT로 로그인’으로 연결해요.",
  login_busy: "지금 진행 중인 로그인이 많아요. 잠시 뒤 다시 시도하세요.",
  login_unavailable: "로그인을 시작하지 못했어요. 잠시 뒤 다시 시도하세요.",
  shared_subscription: "공용 연결은 API 키로만 만들 수 있어요.",
  test_in_progress: "이미 테스트 중이에요.",
  connection_not_allowed: "이 연결은 쓸 수 없어요. 설정 → 내 런타임 연결을 확인하세요.",
  connection_limited: "이 런타임은 지금 사용 한도에 걸렸어요. 다른 런타임을 고르거나 잠시 뒤에 바꿔 주세요.",
  model_not_allowed: "허용되지 않은 모델이에요.",
  effort_not_allowed: "허용되지 않은 추론 강도예요.",
  runtime_not_allowed: "허용되지 않은 런타임이에요.",
  backup_running: "이미 백업 중이에요. 끝난 뒤 다시 눌러 주세요.",
  backup_unavailable: "이 서버에서는 백업을 만들지 않아요(BACKUP_DIR 확인).",
  backup_failed: "백업에 실패했어요. 디스크와 백업 폴더 권한을 확인하세요.",
  backup_disk_full: "디스크가 가득 차서 백업하지 못했어요.",
  shutting_down: "서버가 다시 시작하는 중이에요. 잠시 뒤에 다시 시도하세요.",
  file_too_large: FILE_TOO_LARGE_TEXT,
  // Big uploads (#376).
  upload_not_found: BIG_RESTARTED_TEXT,
  upload_expired: BIG_EXPIRED_TEXT,
  upload_incomplete: "파일을 다 보내지 못했어요. 다시 올려 주세요.",
  upload_piece_order: "파일을 보내다 오류가 났어요. 다시 올려 주세요.",
  upload_piece_conflict: "파일을 보내다 오류가 났어요. 다시 올려 주세요.",
  upload_piece_size: "파일을 보내다 오류가 났어요. 다시 올려 주세요.",
  upload_piece_hash: "파일을 보내다 오류가 났어요. 다시 올려 주세요.",
  too_many_uploads: "큰 파일은 한 번에 3개까지 올릴 수 있어요. 앞의 올리기가 끝난 뒤 다시 해 주세요.",
  too_many_recent_uploads:
    "큰 파일 올리기를 짧은 시간에 너무 많이 시작했어요. 몇 시간 뒤에 다시 올려 주세요.",
  upload_disk_full: "서버 저장 공간이 모자라 올리지 못했어요. 관리자에게 알려 주세요.",
  upload_failed: "올리지 못했어요. 다시 올려 주세요.",
  too_many_files: TOO_MANY_FILES_TEXT,
  file_type_unsupported: UNSUPPORTED_TYPE_TEXT,
  // Zips (#372 C9·C11): a zip refused whole.
  zip_path: "zip 안 파일 이름에 허용되지 않는 경로가 있어요",
  zip_encrypted: "암호가 걸린 zip은 받을 수 없어요",
  // Every other problem of its structure — damaged, split, ZIP64, a duplicate path, another method: one reason (v3, W7).
  zip_unreadable: "열 수 없는 zip이에요. 손상됐거나 지원하지 않는 형식이에요.",
  zip_too_large: "너무 크거나 복잡한 zip이에요",
  zip_empty: "zip에 받을 수 있는 파일이 없어요",
  zip_no_room: "자리가 모자라요. 새 대화에서 이어서 해 주세요.",
  zip_timeout: "시간이 너무 걸려 zip을 풀지 못했어요",
  zip_unavailable: "지금은 zip을 풀 수 없어요. 잠시 뒤에 다시 놓아 주세요.",
  file_type_mismatch: "파일 내용이 확장자와 달라요. 원래 형식 그대로 올려 주세요.",
  file_empty: "빈 파일이에요.",
  file_attached: "이미 보낸 파일은 지울 수 없어요.",
  invalid_attachment: "첨부 파일을 찾지 못했어요. 다시 올려 주세요.",
  // Schedules (#55)
  cron_invalid: "cron 식이 올바르지 않아요. 분 시 일 월 요일 다섯 칸을 숫자와 * , - / 로 적어 주세요.",
  schedule_in_past: "이미 지난 시각이에요. 앞으로의 날짜·시각을 고르세요.",
  schedule_never: "이 일정은 실행될 날이 없어요.",
  invalid_time_zone: "알 수 없는 시간대예요.",
  invalid_date: "없는 날짜예요.",
  skill_not_allowed: "쓸 수 없는 스킬이 들어 있어요.",
  no_usable_runtime: "쓸 수 있는 런타임이 없어요 — 관리자에게 문의하세요.",
  schedule_busy: "앞 실행이 아직 끝나지 않았어요. 끝난 뒤에 다시 눌러 주세요.",
  proposal_dismissed: "취소한 예약 제안이에요.",
  proposal_gone: "이 제안으로 만든 예약이 지워졌어요.",
  proposal_confirmed: "이미 만든 예약이에요.",
  proposal_changed:
    "그사이 기본 런타임·모델(또는 허용 범위)이 바뀌었어요. 바뀐 내용을 확인하고 다시 눌러 주세요.",
  // Reference export (#26)
  ...REFERENCE_ERRORS,
  // 내 지침 (#144)
  ...DOC_ERRORS,
  ...MEMORY_PROPOSAL_ERRORS,
  // 기억 정리 (#146)
  ...DREAMING_ERRORS,
  // Cloudflare Access 동기화 (#36)
  ...ACCESS_ERRORS,
  // 깊이 조사 (#211)
  research_claude_only: "깊이 조사는 Claude 대화에서만 쓸 수 있어요.",
  research_busy: "진행 중인 깊이 조사가 있어요. 끝나거나 멈춘 뒤에 시작하세요.",
  research_state: "이 깊이 조사는 지금 그렇게 할 수 없어요. 화면을 새로 고쳐 보세요.",
  discussion_off: DISCUSSION_OFF_TEXT,
  backend_unavailable: "이 조사 방식은 지금 쓸 수 없어요.",
  no_runtime: "쓸 수 있는 런타임이 없어요 — 관리자에게 문의하세요.",
  // 공개 링크 (#204)
  ...PUBLIC_LINK_ERRORS,
  // 미디어 생성 (#238)
  ...MEDIA_ERRORS,
  ...VIDEO_JOB_ERRORS,
  ...COMPOSE_JOB_ERRORS,
  // 회의록 모드 (#273)
  ...MEETING_ERRORS,
};
/** A failed answer of another build (#262): the banner above says the same — a reload fixes it. */
export const STALE_BUILD_TEXT = "화면이 최신이 아니에요. 새로고침해 주세요.";
/** The codes `errorCode` gives failures that are not the server's refusals (#262). */
const CLIENT_MESSAGES: Record<string, string> = {
  stale_build: STALE_BUILD_TEXT,
  response_json: "서버 응답을 읽지 못했어요.",
  response_schema: "서버 응답의 형식이 예상과 달라요.",
  connection_failed: "서버에 연결하지 못했어요.",
  // A new chat with nothing to start on by default and nothing picked (#480).
  runtime_not_chosen:
    "기본 런타임을 지금 쓸 수 없어요 — 입력창에서 런타임을 골라야 시작할 수 있어요. 고를 것이 없으면 관리자에게 문의하세요.",
  // …a send stopped for it, another picked since: the next one goes with that (#480).
  runtime_changed: "기다리는 동안 런타임이 바뀌어 보내지 않았어요. 다시 보내 주세요.",
  // The sign-in being read again (#301): the meeting was not started.
  account_unsure: "로그인을 다시 확인하고 있어요. 잠시 뒤 다시 시작해 주세요.",
};
/**
 * What went wrong, as a code, by the step that failed: the server's refusal (its code), an answer this page could
 * not read (another build: `stale_build`; the same one: `response_json` / `response_schema`), or no answer at all
 * (`connection_failed`). A screen that draws a failure later keeps its `errorText` too: a code alone has no status (#570).
 */
export function errorCode(e: unknown): string {
  if (e instanceof ApiError) return e.code;
  if (e instanceof ResponseReadError) return e.build === "mismatch" ? "stale_build" : `response_${e.kind}`;
  return "connection_failed";
}
/**
 * A failure with no words of its own, by its status (#570): an answer from in front of the server, or a fixed code of
 * its framework. "확인": what was asked may have been done — never "do it again".
 */
function statusText(status: number): string | undefined {
  if (status === 401) return "로그인을 다시 확인해야 해요.";
  if (status === 403) return "요청이 막혔어요. 로그인을 다시 확인해 주세요.";
  if (status === 413) return "보낸 내용이 너무 커요.";
  if (status === 429) return "요청이 너무 많아요. 잠시 뒤 다시 해 주세요.";
  if (status === 408 || status === 504 || status === 524) return LATE_TEXT;
  if (status === 500) return "서버에서 문제가 생겼어요. 잠시 뒤 다시 확인해 주세요.";
  if (status > 500) return "서버가 잠시 답하지 않아요. 잠시 뒤 다시 확인해 주세요.";
  return undefined;
}
const LATE_TEXT = "서버의 답이 늦어 결과를 확인하지 못했어요. 잠시 뒤 다시 확인해 주세요.";

/** A code's words in a table: only what is written there — a code may be named like what every object has. */
const wordsIn = (table: Record<string, string>, code: string) =>
  Object.hasOwn(table, code) ? table[code] : undefined;

export function errorText(e: unknown): string {
  const code = errorCode(e);
  const said =
    wordsIn(MESSAGES, code) ??
    wordsIn(CLIENT_MESSAGES, code) ??
    (e instanceof ApiError && statusText(e.status));
  if (said) return said;
  // A code with no words here (a gap in the table above): kept, to be found by it — only what looks like one of ours.
  const named = code !== "unknown" && code !== "internal_error" && /^[a-z0-9_]{1,40}$/.test(code);
  return `요청을 처리하지 못했어요. 잠시 뒤 다시 확인해 주세요.${named ? ` (${code})` : ""}`;
}

/**
 * No word of the server's on what was asked — it may have been done: no answer, an unreadable one, its own error. A card
 * says so only while what was pressed is as it was then (#725 K2).
 */
export const answerLost = (e: unknown): boolean =>
  !(e instanceof ApiError) || e.code === "unknown" || e.code === "internal_error";

/** A zip's refusal said with what its answer carries (#372 C11(a)): the places left and the files it holds. */
export function zipRefusalText(e: unknown): string {
  if (e instanceof ApiError && e.code === "zip_no_room") {
    const b = e.body as { remaining?: unknown; entries?: unknown } | undefined;
    if (Number.isInteger(b?.remaining) && Number.isInteger(b?.entries))
      return `자리가 모자라요 — 남은 자리 ${String(b!.remaining)}개, zip 안 파일 ${String(b!.entries)}개. 새 대화에서 이어서 해 주세요.`;
  }
  return errorText(e);
}

/** The entries a refused zip left out, with why (`zip_empty`'s answer, #372 C9); none for any other answer. */
export function zipSkippedOf(e: unknown): ZipSkipped[] {
  if (!(e instanceof ApiError) || e.code !== "zip_empty") return [];
  const parsed = ZipSkipped.array().safeParse((e.body as { skipped?: unknown } | undefined)?.skipped);
  return parsed.success ? parsed.data : [];
}

/** Uploads (#22): one file per request, the raw bytes as the body and the name in a header. */
export const files = {
  /** `uploadId`: the client's id for this upload (a fresh UUID), so it can be cancelled before it is known. */
  upload: async (conversationId: string, file: File, uploadId: string) =>
    read(
      UploadedFile,
      await ask("POST", `/api/conversations/${enc(conversationId)}/files`, file, {
        [FILE_NAME_HEADER]: encodeURIComponent(file.name),
        [UPLOAD_ID_HEADER]: uploadId,
      }),
    ),
  /**
   * A zip (#372): the server unpacks it and stores its entries as files of the conversation (all or none), in one
   * request; cancelled like an upload, by `uploadId`.
   */
  uploadZip: async (conversationId: string, file: File, uploadId: string) =>
    read(
      ZipUploadResponse,
      await ask("POST", `/api/conversations/${enc(conversationId)}/zips`, file, {
        [FILE_NAME_HEADER]: encodeURIComponent(file.name),
        [UPLOAD_ID_HEADER]: uploadId,
      }),
    ),
  /**
   * A big audio or video upload (#376): its start (the same start again: where it stands), each piece with its SHA-256,
   * its finish (asked again: the file stored). `account`: the signed-in account (#308 — another session's is refused).
   */
  startBig: async (
    conversationId: string,
    body: { uploadId: string; name: string; bytes: number },
    account: string | undefined,
    signal?: AbortSignal,
  ) =>
    read(
      BigUploadState,
      await ask(
        "POST",
        `/api/conversations/${enc(conversationId)}/uploads`,
        body,
        accountHeader(account),
        signal,
        BIG_BY_STATUS,
      ),
    ),
  putPiece: async (
    conversationId: string,
    uploadId: string,
    seq: number,
    piece: Blob,
    sha256: string,
    account: string | undefined,
    signal?: AbortSignal,
  ) =>
    read(
      BigPieceAck,
      await ask(
        "PUT",
        `/api/conversations/${enc(conversationId)}/uploads/${enc(uploadId)}/pieces/${seq}`,
        piece,
        { [PIECE_SHA_HEADER]: sha256, ...accountHeader(account) },
        signal,
        BIG_BY_STATUS,
      ),
    ),
  finishBig: async (
    conversationId: string,
    uploadId: string,
    account: string | undefined,
    signal?: AbortSignal,
  ) =>
    read(
      UploadedFile,
      await ask(
        "POST",
        `/api/conversations/${enc(conversationId)}/uploads/${enc(uploadId)}/finish`,
        undefined,
        accountHeader(account),
        signal,
        BIG_BY_STATUS,
      ),
    ),
  /**
   * Cancels an upload on the server by its upload id — under way, stored or not yet arrived (review #102 6차). A big
   * upload's says the account that started it (#376: another session's is refused, nothing cancelled for it).
   */
  cancelUpload: async (uploadId: string, account?: string) =>
    call("DELETE", `/api/uploads/${enc(uploadId)}`, undefined, accountHeader(account)),
  /** `signal`: cut by its caller (a big upload's read before its start — its deadline, offline, ✕: #376 review 4). */
  list: async (conversationId: string, signal?: AbortSignal) =>
    read(
      FileListResponse,
      await ask("GET", `/api/conversations/${enc(conversationId)}/files`, undefined, {}, signal),
    ).items,
  remove: async (id: string) => call("DELETE", `/api/files/${enc(id)}`),
  /** Its extraction's state (#48·#23): `pending`, `ok` or `failed` with a fixed code. */
  extract: async (id: string) =>
    read(FileTextResponse, await ask("GET", `/api/files/${enc(id)}/extract?limit=1`)).extract,
  /**
   * The viewer's window of its text (#24): around `loc` (and how it resolved) or from `from` — scrubbed text with
   * its finer places, never the original bytes.
   */
  view: async (
    id: string,
    opts: {
      loc?: FileLocator | undefined;
      cite?: string | undefined;
      from?: number | undefined;
      to?: number | undefined;
    } = {},
    signal?: AbortSignal,
  ) => {
    const q = new URLSearchParams();
    if (opts.loc) q.set("loc", JSON.stringify(opts.loc));
    if (opts.loc && opts.cite !== undefined) q.set("cite", opts.cite);
    if (opts.from !== undefined) q.set("from", String(opts.from));
    if (opts.to !== undefined) q.set("to", String(opts.to));
    const qs = q.toString();
    return read(
      FileViewResponse,
      await ask("GET", `/api/files/${enc(id)}/view${qs ? `?${qs}` : ""}`, undefined, {}, signal),
    );
  },
  /** The original: a download (`inline` shows a PNG/JPG in the page instead). */
  url: (id: string, inline = false) => `/api/files/${enc(id)}/content${inline ? "?inline=1" : ""}`,
};

/**
 * 회의록 모드 (#273): start a meeting, send its pieces (the recording tab's session only), 회의 종료, stop, and read
 * its state and transcript.
 */
export const meetingsApi = {
  state: async () => read(MeetingsState, await ask("GET", "/api/meetings")),
  /**
   * #287: the source language (fixed) and the translation target (off: null or left out); #465: the place. `account`:
   * the signed-in account it is started for (#301 — another session's is refused, nothing made).
   */
  create: async (
    settings?: ChangeSettingsRequest,
    langs: {
      sourceLang?: MeetingSourceLang;
      targetLang?: MeetingTargetLang | null;
      place?: MeetingPlace;
    } = {},
    account?: string,
  ) =>
    read(
      CreateMeetingResponse,
      await ask(
        "POST",
        "/api/meetings",
        {
          ...(settings ? { settings } : {}),
          ...(langs.sourceLang && langs.sourceLang !== "ko" ? { sourceLang: langs.sourceLang } : {}),
          ...(langs.targetLang ? { targetLang: langs.targetLang } : {}),
          ...(langs.place && langs.place !== "usual" ? { place: langs.place } : {}),
        },
        accountHeader(account),
      ),
    ),
  /** #724: the same in a conversation this account has, on that conversation's own settings. */
  startHere: async (id: string, langs: object, account?: string) =>
    read(
      CreateMeetingResponse,
      await ask("POST", `/api/conversations/${enc(id)}/meeting`, langs, accountHeader(account)),
    ),
  /** `signal`: the live panel's look after its stream failed gives up at its deadline or when the page goes. */
  view: async (id: string, signal?: AbortSignal) =>
    read(MeetingView, await ask("GET", `/api/meetings/${enc(id)}`, undefined, {}, signal)),
  transcript: async (id: string, since?: number) =>
    read(
      MeetingTranscript,
      await ask("GET", `/api/meetings/${enc(id)}/transcript${since === undefined ? "" : `?since=${since}`}`),
    ),
  upload: async (
    id: string,
    seq: number,
    piece: Blob,
    session: string,
    sha256: string,
    signal?: AbortSignal,
  ) =>
    read(
      UploadPieceResponse,
      await ask(
        "PUT",
        `/api/meetings/${enc(id)}/pieces/${seq}`,
        piece,
        { [MEETING_SESSION_HEADER]: session, [MEETING_SHA_HEADER]: sha256 },
        signal,
      ),
    ),
  finish: async (id: string, lastSeq: number, session: string) =>
    read(
      MeetingView,
      await ask(
        "POST",
        `/api/meetings/${enc(id)}/finish`,
        { lastSeq },
        { [MEETING_SESSION_HEADER]: session },
      ),
    ),
  stop: async (id: string, reason: "upload_failed" | "mic_lost" | "user") =>
    read(MeetingView, await ask("POST", `/api/meetings/${enc(id)}/stop`, { reason })),
  /** #286: one live frame of the recording tab (`sendLiveFrame`: never reloads the page or signs it out). */
  live: (
    id: string,
    frame: { seq: number; sample: number; at: number; pcm: Int16Array; reset?: boolean },
    session: string,
    signal?: AbortSignal,
  ) => sendLiveFrame(id, frame, session, signal),
  /** 회의록 다시 만들기 (#273 stage ④): the failed attempt this page saw. */
  retryMinutes: async (id: string, attempt: number) =>
    read(MeetingView, await ask("POST", `/api/meetings/${enc(id)}/minutes`, { attempt })),
  /** #660: one speaker's name ("": none) in the transcript shown (`version`). Given up on after 15 s: folding waits for it. */
  setName: async (id: string, input: { speaker: number; name: string; version: number }): Promise<void> => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15_000);
    try {
      await ask("PUT", `/api/meetings/${enc(id)}/names`, input, {}, ctl.signal);
    } finally {
      clearTimeout(timer);
    }
  },
  /** 실시간 번역 (#287, PR #289 r2): whether a meeting started with this choice of the chip could be translated. */
  translationAccess: async (s: ChatSettings | null | undefined) => {
    const q = new URLSearchParams();
    if (s) {
      q.set("runtime", s.runtime);
      if (s.model) q.set("model", s.model);
      if (s.effort) q.set("effort", s.effort);
      q.set("useShared", s.useShared ? "1" : "0");
    }
    const qs = q.toString();
    return read(MeetingsState, await ask("GET", `/api/meetings${qs ? `?${qs}` : ""}`)).translation ?? null;
  },
  /** 실시간 번역 (#287): the target from the next line on, or off (null). */
  setTranslation: async (id: string, targetLang: MeetingTargetLang | null) =>
    read(MeetingView, await ask("PUT", `/api/meetings/${enc(id)}/translation`, { targetLang })),
};

/** Artifacts (#27): one with its versions, a conversation's list, and revert (a copy as the newest version). */
export const artifacts = {
  /** Says the page's account, as a write does (#591 ②): only an answer confirmed for it is used. */
  get: async (id: string) =>
    read(
      ArtifactDetail,
      await ask("GET", `/api/artifacts/${enc(id)}`, undefined, accountHeader(pageAccount)),
    ),
  list: async (conversationId: string) =>
    read(ArtifactListResponse, await ask("GET", `/api/conversations/${enc(conversationId)}/artifacts`)).items,
  /** A deck's styles to pick from (#591 ②). */
  deckStyles: async (signal: AbortSignal) =>
    read(DeckStylesResponse, await ask("GET", "/api/deck-styles", undefined, {}, signal)),
  revert: async (id: string, version: number) =>
    read(ArtifactDetail, await ask("POST", `/api/artifacts/${enc(id)}/revert`, { version })),
  /** One version's stored content (a `document` artifact: the generated file it names, #49). */
  version: async (id: string, version: number) =>
    read(ArtifactVersionContent, await ask("GET", `/api/artifacts/${enc(id)}/versions/${version}`)),
  /**
   * A `document` artifact's version (#49): the generated file it names. Its stored content (JSON) is read as part of
   * the answer, so a misfit there keeps the answer's build verdict too (#262).
   */
  document: async (id: string, version: number) =>
    readWith(await ask("GET", `/api/artifacts/${enc(id)}/versions/${version}`), (body) =>
      DocumentRef.parse(JSON.parse(ArtifactVersionContent.parse(body).content)),
    ),
  /** "내가 만든 것" (#28): the caller's own artifacts across conversations, one page. Says the page's account too. */
  mine: async (cursor?: string) =>
    read(
      MyArtifactsResponse,
      await ask(
        "GET",
        `/api/artifacts${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
        undefined,
        accountHeader(pageAccount),
      ),
    ),
};

export const SCHEDULES_KEY = ["schedules"] as const;
/** 예약 (#55, PRD FR-8): the caller's own schedules (owner only — the admin is refused like anyone else). */
export const schedules = {
  list: async () => read(SchedulesResponse, await ask("GET", "/api/schedules")).schedules,
  get: async (id: string) => read(Schedule, await ask("GET", `/api/schedules/${enc(id)}`)),
  /** `account`: the account it is decided for (another one's session is refused, nothing made — as a conversation's). */
  create: async (body: CreateScheduleRequest, account?: string) =>
    read(Schedule, await ask("POST", "/api/schedules", body, accountHeader(account))),
  update: async (id: string, body: UpdateScheduleRequest) =>
    read(Schedule, await ask("PATCH", `/api/schedules/${enc(id)}`, body)),
  remove: async (id: string) => call("DELETE", `/api/schedules/${enc(id)}`),
  runs: async (id: string) =>
    read(ScheduleRunsResponse, await ask("GET", `/api/schedules/${enc(id)}/runs`)).runs,
  runNow: async (id: string) =>
    read(RunScheduleNowResponse, await ask("POST", `/api/schedules/${enc(id)}/run`, {})).run,
  /** The next occurrences, computed by the server (the form never computes cron itself). */
  preview: async (body: SchedulePreviewRequest, signal?: AbortSignal) =>
    read(SchedulePreviewResponse, await ask("POST", "/api/schedules/preview", body, {}, signal)).next,
  options: async () => read(ScheduleOptionsResponse, await ask("GET", "/api/schedules/options")),
  /** The confirmation card of `schedule_create` (FR-8.1). */
  proposal: async (id: string) =>
    read(ScheduleProposal, await ask("GET", `/api/schedule-proposals/${enc(id)}`)),
  /** `version`: the card the user pressed; 409 `proposal_changed` (+ the card as it is now) when it is not current. */
  confirm: async (id: string, version: string) =>
    read(
      ConfirmScheduleProposalResponse,
      await ask("POST", `/api/schedule-proposals/${enc(id)}/confirm`, { version }),
    ),
  dismiss: async (id: string) =>
    read(ScheduleProposal, await ask("POST", `/api/schedule-proposals/${enc(id)}/dismiss`, {})),
};

/** The name the server gave a download (`filename*` of `Content-Disposition`); undefined when there is none to read. */
export function servedName(res: Response): string | undefined {
  const star = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get("content-disposition") ?? "")?.[1];
  try {
    return star && decodeURIComponent(star);
  } catch {
    return undefined;
  }
}

/** 참고문헌 내보내기 (#26): the list in one style, and a download (`.txt` / `.docx`) as a file the page saves. */
export const references = {
  url: (id: string, style: ReferenceStyle, includeUnverified: boolean, format?: ReferenceFormat) =>
    `/api/conversations/${enc(id)}/references${format ? "/download" : ""}?style=${style}` +
    `${includeUnverified ? "&includeUnverified=1" : ""}${format ? `&format=${format}` : ""}`,
  list: async (id: string, style: ReferenceStyle, includeUnverified: boolean) =>
    read(ReferencesResponse, await ask("GET", references.url(id, style, includeUnverified))),
  /** The file and its name (from `Content-Disposition`); an error answer is thrown as `ApiError`. */
  download: async (
    id: string,
    style: ReferenceStyle,
    includeUnverified: boolean,
    format: ReferenceFormat,
  ) => {
    const url = references.url(id, style, includeUnverified, format);
    const since = outerEra();
    let res: Response;
    try {
      res = await fetch(url, {
        credentials: "same-origin",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
    } catch (e) {
      void checkOuterRedirect(since);
      throw e;
    }
    noteResponseBuild(res);
    if (!res.ok) {
      // Only a JSON refusal's body is read (its code); any other is decided by its status at once.
      let json: unknown = {};
      if (isJsonResponse(res)) {
        json = await res.json().catch(() => ({}));
        sessionRefused(res.status, errorField(json), url);
      } else {
        void res.body?.cancel().catch(() => {});
        if (res.status === 401) onUnauthenticated();
      }
      throw new ApiError(res.status, errorField(json) ?? "unknown", json);
    }
    const name = servedName(res) ?? `참고문헌.${format}`;
    return { blob: await res.blob(), name };
  },
};

export const PUBLIC_LINKS_KEY = ["public-links"] as const;
/**
 * Public artifact links (#204): the owner's pre-publish check, a new link (its token is in this one answer only), my
 * links, turning one off; the admin's counts and switch-off (no title, no content).
 */
export const publicLinks = {
  settings: async () => read(PublicLinkSettings, await ask("GET", "/api/public-links/settings")),
  /** Every open link, and a page of the expired / turned-off ones (`cursor`: the previous page's `nextCursor`). */
  mine: async (o: { artifactId?: string; cursor?: string } = {}) => {
    const q = new URLSearchParams();
    if (o.artifactId) q.set("artifactId", o.artifactId);
    if (o.cursor) q.set("cursor", o.cursor);
    const qs = q.toString();
    return read(PublicLinksResponse, await ask("GET", `/api/public-links${qs ? `?${qs}` : ""}`));
  },
  check: async (artifactId: string, version: number) =>
    read(
      PublicLinkCheck,
      await ask("GET", `/api/artifacts/${enc(artifactId)}/public-links/check?version=${version}`),
    ),
  create: async (artifactId: string, version: number, expiresInDays: number) =>
    read(
      CreatePublicLinkResponse,
      await ask("POST", `/api/artifacts/${enc(artifactId)}/public-links`, { version, expiresInDays }),
    ),
  disable: async (id: string) => read(PublicLink, await ask("DELETE", `/api/public-links/${enc(id)}`)),
  adminList: async (cursor?: string) =>
    read(
      AdminPublicLinksResponse,
      await ask("GET", `/api/admin/public-links${cursor ? `?cursor=${enc(cursor)}` : ""}`),
    ),
  adminDisable: async (id: string) => call("POST", `/api/admin/public-links/${enc(id)}/disable`, {}),
};

export const SHARES_KEY = ["shares"] as const;
/** `shares.mine`, its pages. */
export const MY_SHARES_KEY = [...SHARES_KEY, "mine"] as const;
/**
 * Family sharing (#29): share, change who it is for, revoke, and read what is shared with me — always through the
 * server's projection. Targets are account ids from `targets()`, never an email (FR-14.7).
 */
export const shares = {
  targets: async () => read(ShareTargetsResponse, await ask("GET", "/api/share-targets")).items,
  ofConversation: async (id: string) =>
    read(SharesResponse, await ask("GET", `/api/conversations/${enc(id)}/shares`)).items,
  shareConversation: async (
    id: string,
    body: { target: ShareAudience; mode: ShareMode; boundaryMessageId?: string },
  ) => read(Share, await ask("POST", `/api/conversations/${enc(id)}/shares`, body)),
  ofArtifact: async (id: string) =>
    read(SharesResponse, await ask("GET", `/api/artifacts/${enc(id)}/shares`)).items,
  shareArtifact: async (id: string, body: { target: ShareAudience; mode: ShareMode }) =>
    read(Share, await ask("POST", `/api/artifacts/${enc(id)}/shares`, body)),
  /** "이어서 대화하기" (#52): the share copied into a new conversation of mine. */
  fork: async (id: string) =>
    read(ForkResponse, await ask("POST", `/api/shares/${enc(id)}/fork`)).conversation,
  /** A viewer's "새 결과 알림 받기" for a shared schedule-result conversation (#52, FR-8.8). */
  setNotifyResults: async (id: string, notifyResults: boolean) =>
    (await call("PUT", `/api/shares/${enc(id)}/subscription`, { notifyResults })) as {
      notifyResults: boolean;
    },
  setTarget: async (id: string, target: ShareAudience) =>
    read(Share, await ask("PATCH", `/api/shares/${enc(id)}`, { target })),
  revoke: async (id: string) => read(Share, await ask("DELETE", `/api/shares/${enc(id)}`)),
  incoming: async (q = "") =>
    read(
      IncomingSharesResponse,
      await ask(
        "GET",
        `/api/shared-with-me${q ? `?q=${enc(q)}` : ""}`,
        undefined,
        accountHeader(pageAccount),
      ),
    ).items,
  /** A page of the shares I made, newest first (#738). Says the page's account too. */
  mine: async (cursor?: string, signal?: AbortSignal) =>
    read(
      SharedByMeResponse,
      await ask(
        "GET",
        `/api/shared-by-me${cursor ? `?cursor=${enc(cursor)}` : ""}`,
        undefined,
        accountHeader(pageAccount),
        signal,
      ),
    ),
  view: async (id: string) => read(SharedView, await ask("GET", `/api/shares/${enc(id)}/view`)),
  /** SSE that stays open while the share reaches me; a `revoked` event (or a refused reconnect) means it is gone. */
  eventsUrl: (id: string) => `/api/shares/${enc(id)}/events`,
};

/**
 * 내 지침 (#144, FR-16.1·16.3): one document's API, the user's own (`/api/instructions/:kind`) or the admin's
 * (`/api/admin/instructions/:ref` — `common-agent`, `default-soul`, `account-agent:<user id>`).
 */
export type DocApi = {
  save: (content: string, baseVersion: number) => Promise<InstructionDoc>;
  versions: () => Promise<DocVersionsResponse["versions"]>;
  version: (v: number) => Promise<DocVersionDetail>;
  restore: (v: number, baseVersion: number) => Promise<InstructionDoc>;
};
const docApi = (base: string): DocApi => ({
  save: async (content, baseVersion) =>
    read(InstructionDoc, await ask("PUT", base, { content, baseVersion })),
  versions: async () => read(DocVersionsResponse, await ask("GET", `${base}/versions`)).versions,
  version: async (v) => read(DocVersionDetail, await ask("GET", `${base}/versions/${v}`)),
  restore: async (v, baseVersion) =>
    read(InstructionDoc, await ask("POST", `${base}/versions/${v}/restore`, { baseVersion })),
});
export const INSTRUCTIONS_KEY = ["instructions"] as const;
export const instructions = {
  list: async () => read(InstructionsResponse, await ask("GET", "/api/instructions")).docs,
  doc: (kind: string) => docApi(`/api/instructions/${enc(kind)}`),
};
export const ADMIN_INSTRUCTIONS_KEY = ["admin", "instructions"] as const;
export const adminInstructions = {
  get: async () => read(AdminInstructionsResponse, await ask("GET", "/api/admin/instructions")),
  doc: (ref: string) => docApi(`/api/admin/instructions/${enc(ref)}`),
};

/**
 * 대화 중 기억해줘 (#145, FR-16.4·16.7): the card under a reply (owner only) and the setting "기억 반영 방식".
 * 409 `proposal_expired` / `proposal_closed` / `undo_unavailable` carry the card as it is now (`ApiError.body`).
 */
/** Every card's query (invalidated when a conversation or a message goes — a card may lose its source, §10.3). */
export const MEMORY_PROPOSALS_KEY = ["memory-proposal"] as const;
export const memoryProposalKey = (id: string) => [...MEMORY_PROPOSALS_KEY, id] as const;
export const MEMORY_PREFS_KEY = ["memory-prefs"] as const;
export const memoryProposals = {
  get: async (id: string) => read(MemoryProposal, await ask("GET", `/api/memory-proposals/${enc(id)}`)),
  accept: async (id: string, indexes: number[]) =>
    read(MemoryProposal, await ask("POST", `/api/memory-proposals/${enc(id)}/accept`, { indexes })),
  reject: async (id: string, indexes: number[]) =>
    read(MemoryProposal, await ask("POST", `/api/memory-proposals/${enc(id)}/reject`, { indexes })),
  undo: async (id: string) =>
    read(MemoryProposal, await ask("POST", `/api/memory-proposals/${enc(id)}/undo`, {})),
};
export const memoryPrefs = {
  get: async () => read(MemoryPrefs, await ask("GET", "/api/memory-prefs")),
  set: async (applyMode: MemoryApplyMode) =>
    read(MemoryPrefs, await ask("PUT", "/api/memory-prefs", { applyMode })),
};

/**
 * 기억 정리 (#146, #188, FR-16.5·16.6·16.8). The user's own: settings (switch, time, connection·model), the prompt
 * (기본값으로 되돌리기 = null), 미리 실행 on their own data, DREAMS.md and the bundles (decided with `memoryProposals`).
 * The admin's: the server-wide switch, the token cap, the allowed pairs, a youth account's settings, status counts.
 */
export const DREAMING_KEY = ["dreaming"] as const;
export const ADMIN_DREAMING_KEY = ["admin", "dreaming"] as const;
export const dreaming = {
  mine: async () => read(MyDreaming, await ask("GET", "/api/dreaming")),
  /** Only the changed fields (the server merges them). */
  save: async (s: SaveDreamingSettingsRequest) =>
    read(MyDreaming, await ask("PUT", "/api/dreaming/settings", s)),
  savePrompt: async (content: string | null) =>
    read(MyDreaming, await ask("PUT", "/api/dreaming/prompt", { content })),
  preview: async (content?: string) =>
    read(
      DreamingPreview,
      await ask("POST", "/api/dreaming/preview", content === undefined ? {} : { content }),
    ),
};
export const adminDreaming = {
  get: async () => read(DreamingAdmin, await ask("GET", "/api/admin/dreaming")),
  /** Only the changed fields (the server merges them). */
  save: async (c: SaveDreamingConfigRequest) =>
    read(DreamingAdmin, await ask("PUT", "/api/admin/dreaming", c)),
  /** A youth account's settings, 반영 방식 and (write-only) prompt — the admin's to set. */
  setUser: async (id: string, s: SaveYouthDreamingRequest) =>
    read(DreamingUserStatus, await ask("PUT", `/api/admin/dreaming/users/${enc(id)}`, s)),
  /** "지금 실행" — the FakeRuntime server only (development, e2e). */
  runNow: async (id: string) =>
    read(DreamingUserStatus, await ask("POST", `/api/admin/dreaming/users/${enc(id)}/run`, {})),
};
