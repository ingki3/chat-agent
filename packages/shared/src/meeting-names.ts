/**
 * A speaker number's name (#660): written by the meeting's owner ("": none, the number stays) — or, with `foundMs`,
 * found in the conversation by the minutes run: when the line it is in was said. Shown with "(추정)".
 */
export type SetName = { speaker: number; name: string; foundMs?: number | undefined };

/** After a name found, not written (#660). */
export const MEETING_FOUND_MARK = "(추정)";
/** A name as the page and the minutes say it. */
export const meetingNameShown = (n: Omit<SetName, "speaker">): string =>
  n.name + (n.foundMs === undefined ? "" : MEETING_FOUND_MARK);

const MEETING_NAME_MAX = 30;
/** A name as it is written down (one form, any run of spaces one space, ’ as '; "" for none) — null: not one that can be. */
export function meetingNameOf(raw: string): string | null {
  const name = raw.normalize("NFC").replace(/\s+/g, " ").replace(/’/g, "'").trim();
  return [...name].length <= MEETING_NAME_MAX && /^[\p{L}\p{M}\p{N} .'·-]*$/u.test(name) ? name : null;
}
