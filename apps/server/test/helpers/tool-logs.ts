import fs from "node:fs";
import path from "node:path";

/** The folders from a connection's user folder down to the Claude CLI's caches (macOS). */
export const CACHE_PARTS = ["home", "Library", "Caches", "claude-cli-nodejs"];

/** One line as the CLI writes it into its tool connection log (#470). */
export const logLine = (sessionId: string, text = "Calling MCP tool: echo_time") =>
  JSON.stringify({ debug: text, timestamp: "2026-12-27T00:00:00.000Z", sessionId, cwd: "/w" }) + "\n";

let started = 0;
/** A tool connection log in `dir` (`runtimes/<connection>/<user>`) as the CLI lays it out. Returns its path. */
export function plantLog(dir: string, text: string, folder = path.join("-w", "mcp-logs-agentlee")): string {
  const logs = path.join(dir, ...CACHE_PARTS, folder);
  fs.mkdirSync(logs, { recursive: true });
  const file = path.join(logs, `2026-12-27T00-00-00-${String(started++).padStart(3, "0")}Z.jsonl`);
  fs.writeFileSync(file, text);
  return file;
}
