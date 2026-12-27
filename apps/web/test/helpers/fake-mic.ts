import { vi } from "vitest";

/**
 * A microphone and a recorder driven by hand (#477): the permission is answered, the data and the end come, and the
 * device goes only when the test says so. Nothing real is opened.
 */
export class FakeRecorder extends EventTarget {
  static made: FakeRecorder[] = [];
  static isTypeSupported = () => true;
  state = "inactive";
  ondataavailable?: (e: { data: Blob }) => void;
  onstop?: () => void;
  onerror?: () => void;
  constructor(readonly stream: MediaStream) {
    super();
    FakeRecorder.made.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
  }
  /** What a stopped recorder does a moment later. */
  deliver(sound = "sound") {
    if (sound) this.ondataavailable?.({ data: new Blob([sound]) });
    this.onstop?.();
  }
}

type Track = EventTarget & { stop: () => void; stopped: boolean };

export function fakeMic() {
  FakeRecorder.made = [];
  const asked: { grant: () => Track; deny: () => void }[] = [];
  const tracks: Track[] = [];
  const getUserMedia = vi.fn(
    () =>
      new Promise<MediaStream>((resolve, reject) => {
        let given: Track | undefined;
        asked.push({
          // Answered once: again, the same track.
          grant: () => {
            if (given) return given;
            const track: Track = Object.assign(new EventTarget(), {
              stopped: false,
              stop: () => void (track.stopped = true),
            });
            given = track;
            tracks.push(track);
            resolve({ getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream);
            return track;
          },
          deny: () => {
            given = Object.assign(new EventTarget(), { stopped: true, stop: () => {} });
            reject(new DOMException("no", "NotAllowedError"));
          },
        });
      }),
  );
  if (typeof window === "undefined") vi.stubGlobal("window", {});
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  return {
    getUserMedia,
    tracks,
    asked,
    recorder: () => FakeRecorder.made.at(-1)!,
    /** Every track ever opened is closed. */
    closed: () => tracks.every((t) => t.stopped),
  };
}
