// Common MCP server shared by both runtimes (PRD D7): the connection test (#43) and the allow-listed skills (#21),
// each user seeing only the skills they may use.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { CITATION_LIMITS } from "@agentlee/shared";

export const MCP_SERVER_NAME = "agentlee";
export const MCP_PATH = "/mcp";
/** Request bodies above this are refused before parsing (tool inputs are small; files go through uploads). */
export const MAX_BODY_BYTES = 1024 * 1024;
/**
 * A body above that is still read to its end, and dropped as it comes, up to this (#569): cut off half way, the client
 * sees a lost connection and never the answer that says why.
 */
const MAX_DROPPED_BYTES = 16 * MAX_BODY_BYTES;
/** Both runtimes give the model this answer's text as the call's error. Fixed: nothing of the call is in it. */
const TOO_LARGE_HINT =
  "Nothing was run or saved: the whole call was over 1 MB (about 340,000 Korean characters). Do not send it again as it is: make it smaller (fewer or shorter slides, blocks, rows or text; an artifact holds at most 512 KB, about 170,000 Korean characters), or tell the user it is too long for one call.";

/** Who a call is for — resolved from the run-scoped token on every request (isolation/tokens.ts, #42). */
export type ToolScope = {
  userId: string;
  conversationId: string;
  runId: string;
  /** The run's narrower skill scope (#56: a schedule's selection); absent = every skill the user may use. */
  skills?: readonly string[] | undefined;
};

/** An allow-listed skill as the MCP server sees it; how it runs (sandboxed process) is the host's business. */
export type SkillInfo = {
  name: string;
  description: string;
  /** Input shape (zod object shape) validated before the skill is started. */
  input: z.ZodRawShape;
};

/** `hint`: fixed words the host adds to a refusal (e.g. what to ask for instead) — never input or file content. */
export type SkillResult = { ok: true; output: unknown } | { ok: false; code: string; hint?: string };

/** A tool implemented by the host itself (web search and fetch, #50) — offered to every active user. */
export type ServerToolInfo = SkillInfo;

export type McpHost = {
  /** Token → scope, or undefined when unknown, expired or revoked. Called per HTTP request and again per tool result. */
  authenticate(token: string): ToolScope | undefined;
  /** Display name of an active user (undefined when gone). */
  userName(userId: string): string | undefined;
  now?: () => Date;
  timeZone?: string;
  /** Every skill this server offers (tool names for the runtimes' allow-lists and the log). */
  skills: readonly SkillInfo[];
  /**
   * The skills one user may use right now (FR-1.6). Only these are listed and callable on that user's requests;
   * `runSkill` checks again (a permission can change while a run is going). `tools`: the host tools the same list
   * registers (`toolsFor`, given by the list it builds) — a skill's description may follow them, so one list never
   * decides twice (#328: search-google's picture note goes with `web_image_attach`).
   */
  skillsFor(userId: string, scope?: ToolScope, tools?: readonly ServerToolInfo[]): readonly SkillInfo[];
  runSkill(name: string, input: Record<string, unknown>, scope: ToolScope): Promise<SkillResult>;
  /** Told about every answered tool call (the connection test #17 checks that our server really served them). */
  onToolCall?(tool: string, scope: ToolScope, ok: boolean): void;
  /**
   * Whether this run may call `tool` now (takes one call of a run's budget — #211's research steps). Absent: yes. Checked
   * by tools this package answers itself (`echo_time`); the host checks its own tools in `runTool` / `runSkill`.
   */
  mayCall?(tool: string, scope: ToolScope): boolean;
  /** The host's own tools (named as they are, no prefix), and how to run one. */
  tools?: readonly ServerToolInfo[];
  /**
   * The host's tools one user may use right now (finance tools follow the user's skill permissions, #30). Default:
   * all of `tools`. `runTool` checks again.
   */
  toolsFor?(userId: string, scope?: ToolScope): readonly ServerToolInfo[];
  runTool?(name: string, input: Record<string, unknown>, scope: ToolScope): Promise<SkillResult>;
  /**
   * What a call of a tool this request's list leaves out is told, when the host has words for it (#478: one switched
   * off since the run was given its list). The tool is never listed and nothing runs. Absent or undefined: not found.
   */
  unlisted?(name: string, scope: ToolScope): Extract<SkillResult, { ok: false }> | undefined;
  /**
   * #297: every result's value as it is sent — success, error, hint, `echo_time` — made safe as the JSON text it becomes
   * (the host's check of the final serialized string; an error's code is never masked); undefined: it cannot be sent
   * (the host's refusal goes instead, `blocked`).
   */
  finalize?(value: unknown, isError: boolean): unknown;
  /**
   * #297 (PR #346 r5): what goes in place of a result `finalize` refused, as an error — the host's one refusal (the fixed
   * `{ error: "secret_blocked" }`, or `{}` when that very text holds a known value: never masked again). Default `{}`.
   */
  blocked?(): unknown;
  /**
   * #297 (PR #346 r5): this endpoint's own fixed refusals of a request (not found, a wrong host, no token…) as they go —
   * never masked: the text, or "" when it holds a known value. Default: as it is.
   */
  fixedText?(text: string): string;
};

/** Tool names this server offers (adapters list them as allowed; runtimes see `mcp__agentlee__<name>`). */
export const skillToolName = (skill: string) => `skill_${skill}`;

/** Characters a `cite` / `file_cite` snippet may have — UTF-16 units, as the server stores and compares it. */
export const CITE_SNIPPET_MAX = CITATION_LIMITS.snippet;

/**
 * A cited passage (#186 review 2차): at most `CITE_SNIPPET_MAX` UTF-16 units (zod's `max` counts code points — an
 * emoji is two units). Longer input is refused, never cut before it is compared.
 */
export const citeSnippet = (describe: string) =>
  z
    .string()
    .min(1)
    .max(CITE_SNIPPET_MAX)
    .refine((s) => s.length <= CITE_SNIPPET_MAX, { message: `at most ${CITE_SNIPPET_MAX} UTF-16 units` })
    .describe(describe);
export function toolNames(host: Pick<McpHost, "skills" | "tools">): string[] {
  return [
    "echo_time",
    ...(host.tools ?? []).map((t) => t.name),
    ...host.skills.map((s) => skillToolName(s.name)),
  ];
}

const text = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
});

/**
 * A result as it is sent (#297): through the host's `finalize` first; one it refuses goes as the host's refusal
 * (`blocked`: the fixed error, or `{}` — PR #346 r5: a fixed body is never masked again), an error.
 */
function resultOf(host: McpHost) {
  return (value: unknown, isError = false) => {
    if (!host.finalize) return text(value, isError);
    const v = host.finalize(value, isError);
    return v === undefined ? text(host.blocked?.() ?? {}, true) : text(v, isError);
  };
}

/** The tool a request's body calls — a single `tools/call`, never a batch (which may also ask for the list). */
function calledTool(body: unknown): string | undefined {
  const b = body as { method?: unknown; params?: { name?: unknown } } | null;
  return b?.method === "tools/call" && typeof b.params?.name === "string" ? b.params.name : undefined;
}

const failure = (r: Extract<SkillResult, { ok: false }>) => ({
  error: r.code,
  ...(r.hint ? { hint: r.hint } : {}),
});

/**
 * A fresh MCP server bound to one authenticated request (stateless transport: one server per HTTP request).
 * `called`: the tool this request calls.
 */
function serverFor(host: McpHost, token: string, scope: ToolScope, called?: string): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: "0.1.0" });
  const result = resultOf(host);
  // A run can end (and its token be revoked) while a tool is working: its result then goes nowhere.
  const stillValid = () => {
    const s = host.authenticate(token);
    return !!s && s.runId === scope.runId;
  };

  server.registerTool(
    "echo_time",
    {
      description:
        "Connection test: returns the Agent Lee server's current time and the name of the family member you are talking to.",
      inputSchema: {},
    },
    async () => {
      const name = host.userName(scope.userId);
      if (!name || !stillValid()) return result({ error: "unauthorized" }, true);
      if (host.mayCall && !host.mayCall("echo_time", scope)) return result({ error: "not_allowed" }, true);
      const now = (host.now ?? (() => new Date()))();
      const timeZone = host.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      host.onToolCall?.("echo_time", scope, true);
      return result({
        now: now.toISOString(),
        local: now.toLocaleString("ko-KR", { timeZone }),
        timeZone,
        userName: name,
      });
    },
  );

  // The host's tools of this list, decided once: the skills below are described by the same list (#328 review r2).
  const tools = host.toolsFor?.(scope.userId, scope) ?? host.tools ?? [];
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: z.strictObject(tool.input) },
      async (input: Record<string, unknown>) => {
        if (!stillValid() || !host.runTool) return result({ error: "unauthorized" }, true);
        const r = await host.runTool(tool.name, input, scope);
        if (!stillValid()) return result({ error: "unauthorized" }, true);
        host.onToolCall?.(tool.name, scope, r.ok);
        return r.ok ? result(r.output) : result(failure(r), true);
      },
    );
  }
  // Left out of the list, yet called: the host's words, if it has any (this request is that call — it lists nothing).
  const left =
    called !== undefined && !tools.some((t) => t.name === called)
      ? host.unlisted?.(called, scope)
      : undefined;
  if (called !== undefined && left)
    server.registerTool(called, {}, () =>
      stillValid() ? result(failure(left), true) : result({ error: "unauthorized" }, true),
    );

  for (const skill of host.skillsFor(scope.userId, scope, tools)) {
    server.registerTool(
      skillToolName(skill.name),
      // Strict: an argument the skill does not define is refused, not silently dropped.
      { description: skill.description, inputSchema: z.strictObject(skill.input) },
      async (input: Record<string, unknown>) => {
        if (!stillValid()) return result({ error: "unauthorized" }, true);
        const r = await host.runSkill(skill.name, input, scope);
        if (!stillValid()) return result({ error: "unauthorized" }, true);
        host.onToolCall?.(skillToolName(skill.name), scope, r.ok);
        return r.ok ? result(r.output) : result({ error: r.code }, true);
      },
    );
  }
  return server;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function deny(
  host: McpHost,
  res: http.ServerResponse,
  status: number,
  error: string,
  extra: Record<string, string> = {},
  hint?: string,
) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra });
  const body = JSON.stringify({ error, hint }); // no hint: no such field
  res.end(host.fixedText ? host.fixedText(body) : body);
}

/** The body; undefined when it is over `MAX_BODY_BYTES` (above `MAX_DROPPED_BYTES` the connection is cut too). */
function readBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_DROPPED_BYTES) {
        resolve(undefined);
        req.destroy();
        return;
      }
      if (size > MAX_BODY_BYTES) chunks.length = 0;
      else chunks.push(c);
    });
    req.on("end", () => resolve(size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * The HTTP handler. Checks, in order: path, loopback Host (DNS rebinding), no browser Origin, POST, bearer token.
 * The token itself is never logged or echoed.
 */
export function createMcpHandler(host: McpHost, port: () => number) {
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== MCP_PATH) return deny(host, res, 404, "not_found");
      // Only a client on this machine that addressed us directly (not a web page via a rebinding hostname).
      const hostHeader = req.headers.host ?? "";
      const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hostHeader);
      if (!m || !LOOPBACK_HOSTS.has(m[1]!.toLowerCase()) || Number(m[2]) !== port())
        return deny(host, res, 403, "forbidden_host");
      if (req.headers.origin !== undefined) return deny(host, res, 403, "forbidden_origin");
      if (req.method !== "POST") return deny(host, res, 405, "method_not_allowed", { allow: "POST" });

      const auth = req.headers.authorization;
      const token =
        typeof auth === "string" && /^Bearer [A-Za-z0-9_-]+$/.test(auth) ? auth.slice(7) : undefined;
      const scope = token ? host.authenticate(token) : undefined;
      if (!token || !scope) return deny(host, res, 401, "unauthorized", { "www-authenticate": "Bearer" });

      const raw = await readBody(req);
      if (!raw) return deny(host, res, 413, "too_large", {}, TOO_LARGE_HINT);
      let body: unknown;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        return deny(host, res, 400, "invalid_json");
      }

      const server = serverFor(host, token, scope, calledTool(body));
      // Stateless (no session id option): every request is authenticated on its own, nothing is kept between them.
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) deny(host, res, 500, "internal");
      else res.destroy();
    }
  };
}

export type RunningMcpServer = {
  /** Base URL clients connect to, e.g. http://127.0.0.1:53211/mcp */
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
};

/** Starts the MCP server on a loopback port (0 = any free port). Never reachable from outside this machine. */
export async function startMcpServer(host: McpHost, port = 0): Promise<RunningMcpServer> {
  let bound = 0;
  const server = http.createServer(createMcpHandler(host, () => bound));
  server.requestTimeout = 5 * 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  bound = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${bound}${MCP_PATH}`,
    port: bound,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
