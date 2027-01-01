/** A name the meeting's owner wrote for a speaker number (#660) — "": none, the number stays. */
export type SetName = { speaker: number; name: string };

const MEETING_NAME_MAX = 30;
/** A name as it is written down (one form, any run of spaces one space, ’ as '; "" for none) — null: not one that can be. */
export function meetingNameOf(raw: string): string | null {
  const name = raw.normalize("NFC").replace(/\s+/g, " ").replace(/’/g, "'").trim();
  return [...name].length <= MEETING_NAME_MAX && /^[\p{L}\p{M}\p{N} .'·-]*$/u.test(name) ? name : null;
}
