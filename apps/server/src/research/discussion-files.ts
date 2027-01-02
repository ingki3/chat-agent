import { DISCUSSION_LIMITS, FILE_LIMITS, frameExternal, type DiscussionFiles } from "@agentlee/shared";
import type { ToolScope } from "@agentlee/mcp-tools";
import type { FileTools } from "../files/text.js";
import { scrubKnown } from "../secrets/known.js";

/**
 * The files sent with a 토론's topic (#721 C19, C20), as one step is given them: read for it alone, as `file_read` gives
 * them to a 깊이 조사 (`FileTools.read` — its scope, its masking), and kept nowhere: the job has their ids and, of what
 * became of them, one small number (`filesAs`). Nobody is told a name.
 */
export type FilesGiven = { files: DiscussionFiles; texts: string[] };

/** What is used of `FileTools.read`'s answer for a file whose text there is. */
type Read = {
  extract: { status: string; truncated: boolean };
  items?: { label: string }[];
  next?: unknown;
  content?: string;
};
const FRAME = /^<[^\n]*>\n([\s\S]*)\n<[^\n]*>$/;

/**
 * Reads them; none: undefined. What it returns gives them as they may be given at that very moment, called right before
 * the turn is sent: one deleted since is out, a value registered since is masked — and only then is it cut.
 */
export async function readFiles(
  tools: FileTools | undefined,
  scope: ToolScope,
  ids: readonly string[],
): Promise<(() => FilesGiven) | undefined> {
  if (!ids.length) return undefined;
  const read = await Promise.all(
    ids.map(async (fileId) => {
      const r = await tools?.read(scope, { fileId }).catch(() => undefined);
      const out = r?.ok ? (r.output as Read) : undefined;
      const text = out?.items?.length ? FRAME.exec(out.content ?? "")?.[1] : undefined;
      return text === undefined
        ? undefined
        : { text, labels: out!.items!.map((i) => i.label), more: !!out!.next || out!.extract.truncated };
    }),
  );
  return () => {
    const files: DiscussionFiles = { count: ids.length, cut: 0, unread: 0, gone: 0 };
    const texts: string[] = [];
    let room: number = DISCUSSION_LIMITS.fileChars;
    for (const [i, r] of read.entries()) {
      if (tools && !tools.fileFor(scope, ids[i]!)) files.gone++;
      else if (!r) files.unread++;
      else if (!files.cut) {
        const { text, used, whole } = within(scrubKnown(r.text, { tail: false }), r.labels, room);
        room -= used;
        if (used) texts.push(frameExternal({ source: "file", content: `[파일 ${i + 1}]\n${text}` }));
        if (!whole || r.more) files.cut = i + 1;
      }
    }
    return { files, texts };
  };
}

/**
 * `text` as far as `room` characters of the file's own: the line before each part of it, which says where that is
 * (`[3쪽]`, one of `labels`), is not counted.
 */
function within(text: string, labels: readonly string[], room: number) {
  let used = 0;
  let at = 0;
  for (let i = 0; i < labels.length; i++) {
    const from = text.indexOf("\n", at) + 1;
    const next = i + 1 < labels.length ? text.indexOf(`\n\n[${labels[i + 1]}`, from) : -1;
    const to = next < 0 ? text.length : next;
    const left = room - used;
    if (to - from > left) {
      // Never half a surrogate pair; nothing of a part: not its place either.
      const end = from + left - Number(/[\uD800-\uDBFF]/.test(text[from + left - 1] ?? ""));
      return {
        text: text.slice(0, end > from ? end : Math.max(0, at - 2)),
        used: used + end - from,
        whole: false,
      };
    }
    used += to - from;
    if (next < 0) break;
    at = next + 2;
  }
  return { text, used, whole: true };
}

const BASE = FILE_LIMITS.perConversation + 1;
/** What became of them as one small number (0: all of it was read), and back, of `count` files. */
export const filesAs = (f: DiscussionFiles) => (f.cut * BASE + f.unread) * BASE + f.gone;
export const filesOf = (count: number, n = 0): DiscussionFiles => ({
  count,
  cut: Math.floor(n / BASE ** 2),
  unread: Math.floor(n / BASE) % BASE,
  gone: n % BASE,
});
