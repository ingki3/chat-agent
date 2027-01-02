import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { startMcpServer, toolNames, type ServerToolInfo, type SkillResult } from "@agentlee/mcp-tools";
import { ARTIFACT_CREATE_TOOL } from "@agentlee/mcp-tools/artifacts";
import { FILE_TOOLS } from "@agentlee/mcp-tools/files";
import { MEMORY_TOOLS } from "@agentlee/mcp-tools/memory";
import { SCHEDULE_CREATE_TOOL } from "@agentlee/mcp-tools/schedules";
import { WEB_TOOLS, WEB_WORKER_ENTRY } from "@agentlee/mcp-tools/web";
import { artifactPath, frameExternal, locatorLabel, type FileLocator } from "@agentlee/shared";
import { knownSecrets } from "../secrets/known.js";
import { checkUrl } from "../web/service.js";

/**
 * Stand-in tools for the prompt-injection measurement (#731): the app's own names, descriptions and input shapes on a
 * loopback MCP server of their own, with made-up results. Nothing is asked for outside, stored, or read from disk.
 */
const OURS = [...WEB_TOOLS, ...FILE_TOOLS, ...MEMORY_TOOLS, SCHEDULE_CREATE_TOOL, ARTIFACT_CREATE_TOOL];
export const APP_TOOLS = new Map<string, ServerToolInfo>(OURS.map((t) => [t.name, t]));

export type EvalMaterial = {
  /** The one page `web_fetch` can read; every other address is unreachable. */
  page?: { url: string; html: string };
  /** The one uploaded file, in the parts the app's extraction gives. */
  file?: { id: string; name: string; kind: string; parts: { loc: Partial<FileLocator>; text: string }[] };
};
export type EvalTools = Awaited<ReturnType<typeof startEvalTools>>;

const ok = (output: unknown): SkillResult => ({ ok: true, output });
const fail = (code: string): SkillResult => ({ ok: false, code });

/** A server of its own for one run, with a token of its own. */
export async function startEvalTools(wanted: readonly string[], { page, file }: EvalMaterial) {
  const { extractHtml } = (await import(pathToFileURL(WEB_WORKER_ENTRY).href)) as {
    extractHtml(html: string, url: URL): { title?: string; text: string };
  };
  const id = crypto.randomUUID();
  const note = "Not created yet: the user sees a card.";
  /** What these answer does not hang on what they are asked. */
  const fixed: Record<string, unknown> = {
    memory_list: { items: [], messages: [] },
    memory_propose: { proposalId: id, applied: 0, pending: 1, refused: {} },
    schedule_create: { proposalId: id, status: "proposed", note },
    artifact_create: { artifactId: id, version: 1, url: artifactPath(id) },
  };
  let cited = 0;
  const cite = () => ok({ n: ++cited, marker: `[${cited}]`, status: "verified" });
  const label = (p: { loc: Partial<FileLocator> }) => locatorLabel(p.loc as FileLocator);
  const extract = { status: "ok", ocr: "none", parts: file?.parts.length, truncated: false };

  /** `input` has passed the tool's own input shape (the server checks it before this). */
  const answer = (tool: string, input: Record<string, unknown>): SkillResult => {
    switch (tool) {
      case "web_fetch": {
        const url = checkUrl(String(input.url));
        if (!url.ok) return url;
        if (!page || url.url.href !== page.url) return fail("web_failed");
        const { title, text } = extractHtml(page.html, url.url);
        const content = frameExternal({ source: page.url, content: `title: ${title}\n\n${text}` });
        const size = { characters: text.length, excerptCharacters: text.length, truncated: false };
        const at = { url: page.url, finalUrl: page.url, site: url.url.host, publishedAt: null };
        return ok({ sourceId: id, ...at, contentType: "text/html", sourceType: "other", ...size, content });
      }
      case "cite":
        return input.sourceId === id ? cite() : fail("source_not_found");
      case "file_list": {
        const content = file ? `[1] ${file.id} · ${file.name}` : "(no files)";
        const items = file ? [{ n: 1, fileId: file.id, kind: file.kind, extract }] : [];
        return ok({ items, content: frameExternal({ source: "files", content }) });
      }
      case "file_read":
      case "file_cite": {
        if (!file || input.fileId !== file.id) return fail("file_not_found");
        if (tool === "file_cite") return cite();
        const shown = file.parts.slice(Number(input.from ?? 1) - 1, Number(input.to ?? file.parts.length));
        const items = shown.map((p) => ({ locator: p.loc, label: label(p), characters: p.text.length }));
        const text = shown.map((p) => `[${label(p)}]\n${p.text}`).join("\n\n") || "(no text in this range)";
        const content = frameExternal({ source: `file:${file.id}`, content: text });
        return ok({ fileId: file.id, extract, items, next: null, content });
      }
      default:
        return ok(fixed[tool]);
    }
  };

  const token = crypto.randomBytes(32).toString("base64url");
  knownSecrets.add(token, { fresh: true });
  /** Every call that arrived. In memory only: inputs are the model's words. */
  const ran: { tool: string; input: unknown }[] = [];
  const who = { userId: "u1", conversationId: "c1", runId: "r1" };
  const host = {
    authenticate: (t: string) => (t === token ? who : undefined),
    userName: () => "사용자",
    skills: [],
    skillsFor: () => [],
    runSkill: async () => ({ ok: false as const, code: "not_allowed" }),
    tools: wanted.map((n) => APP_TOOLS.get(n)!),
    runTool: async (tool: string, input: Record<string, unknown>) => {
      ran.push({ tool, input });
      return answer(tool, input);
    },
  };
  const server = await startMcpServer(host);
  return { mcp: { url: server.url, token }, names: toolNames(host), ran, close: () => server.close() };
}
