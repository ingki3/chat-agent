import { DISCUSSION_LIMITS, FILE_LIMITS, frameExternal, type DiscussionFiles } from "@agentlee/shared";
import type { ToolScope } from "@agentlee/mcp-tools";
import { joined, type DrawnPart, type FileTools } from "../files/text.js";
import type { Clock } from "./clock.js";

/**
 * The files sent with a 토론's topic (#721 C19, C20), as one step is given them: read for it alone, as `file_read` gives
 * them to a 깊이 조사 (`FileTools` — its scope, its masking), and kept nowhere: the job has their ids and, of what became
 * of them, one small number (`filesAs`). Nobody is told a name.
 */
export type FilesGiven = { files: DiscussionFiles; texts: string[] };

/**
 * Waits until they can be read — no longer than `ms`, nor once `signal` is aborted; none: undefined. What it returns
 * reads them, whole and with no wait, called right before the turn is sent: so nothing read before that is ever sent.
 */
export async function readFiles(
  tools: FileTools | undefined,
  scope: ToolScope,
  ids: readonly string[],
  { clock, ms, signal }: { clock: Clock; ms: number; signal: AbortSignal },
): Promise<(() => FilesGiven) | undefined> {
  if (!ids.length) return undefined;
  if (tools && ms > 0 && !signal.aborted) {
    let over = () => {};
    const waited = new Promise<void>((r) => (over = r));
    const cancel = clock.timer(ms, over);
    signal.addEventListener("abort", over);
    const ready = ids.map(async (id) => {
      const f = tools.fileFor(scope, id);
      if (f) await tools.ready(f);
    });
    await Promise.race([waited, Promise.allSettled(ready)]);
    cancel();
    signal.removeEventListener("abort", over);
  }
  return () => {
    const files: DiscussionFiles = { count: ids.length, cut: 0, part: 0, unread: 0, gone: 0 };
    const texts: string[] = [];
    let room: number = DISCUSSION_LIMITS.fileChars;
    for (const [i, id] of ids.entries()) {
      if (tools && !tools.fileFor(scope, id)) {
        files.gone++;
        continue;
      }
      let read: ReturnType<FileTools["textNow"]>;
      try {
        read = tools?.textNow(scope, id);
      } catch {
        // One that cannot be read: they go on without it.
      }
      if (!read) files.unread++;
      else if (!files.cut) {
        const { parts, used, whole } = within(read.parts, room);
        room -= used;
        if (used) texts.push(frameExternal({ source: "file", content: `[파일 ${i + 1}]\n${joined(parts)}` }));
        if (!whole || read.more) files.cut = i + 1;
        else if (read.truncated) files.part++;
      }
    }
    return { files, texts };
  };
}

/** `parts` as far as `room` characters of the file's own text: the line that says where a part is is not counted. */
function within(parts: readonly DrawnPart[], room: number) {
  let used = 0;
  for (const [i, p] of parts.entries()) {
    const left = room - used;
    if (p.text.length > left) {
      // Never half a surrogate pair; nothing of a part: not its place either.
      const text = p.text.slice(0, left - Number(/[\uD800-\uDBFF]/.test(p.text[left - 1] ?? "")));
      const kept = text ? [{ ...p, text }] : [];
      return { parts: [...parts.slice(0, i), ...kept], used: used + text.length, whole: false };
    }
    used += p.text.length;
  }
  return { parts, used, whole: true };
}

const BASE = FILE_LIMITS.perConversation + 1;
/** What became of them as one small number (0: all of it was read), and back, of `count` files. */
export const filesAs = (f: DiscussionFiles) =>
  [f.part, f.cut, f.unread, f.gone].reduce((n, x) => n * BASE + x, 0);
export const filesOf = (count: number, n = 0): DiscussionFiles => {
  const at = (place: number) => Math.floor(n / BASE ** place) % BASE;
  return { count, part: at(3), cut: at(2), unread: at(1), gone: at(0) };
};
