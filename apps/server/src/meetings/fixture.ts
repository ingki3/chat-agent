import fs from "node:fs";
import path from "node:path";
import type { AudioEnv, AudioState } from "../audio/packages.js";
import { workFolders, type AudioRunner } from "../audio/runner.js";
import { waitGate } from "../runtime/fake.js";
import { RATE, readWavPcm, wavOf } from "./pcm.js";
import type { LiveWorker, LiveWorkerFactory } from "./live-worker.js";

/**
 * The FAKE_RUNTIME (development and e2e) server's meeting runner (#273): no program runs. "Decoding" a piece makes
 * `seconds` of a synthetic voice-like tone (bursts three times a second, so the confirmed path's speech check takes
 * every unit of it for speech — #282) with a quiet stretch shortly before its end (so the silence cut has something to
 * find); "Whisper" answers two numbered sentences per unit; "Nemotron" two speakers, one per half of the window.
 * Never ffmpeg, never a model, never the network.
 */
export const FIXTURE_AUDIO_ENV: AudioEnv = {
  runtime: { exe: "/nonexistent/python3.12", root: "/nonexistent" },
  packages: "/nonexistent/audio-packages",
  models: { stt: "/nonexistent/stt", diarizer: "/nonexistent/diarizer" },
  ffmpeg: { exe: "/nonexistent/ffmpeg", trusted: ["/nonexistent"] },
};
export const fixtureAudioState = (): AudioState => ({ state: "available", env: FIXTURE_AUDIO_ENV });

/** A 440 Hz burst of 200 ms every third of a second: its gaps (133 ms) are shorter than the cut's 200 ms window. */
const BURST_PERIOD = Math.round(RATE / 3);
const BURST_ON = Math.round(0.2 * RATE);

function tone(seconds: number): Buffer {
  const n = Math.round(seconds * RATE);
  const pcm = Buffer.alloc(n * 2);
  const quietFrom = Math.max(0, n - Math.round(1.2 * RATE));
  const quietTo = Math.max(0, n - Math.round(0.8 * RATE));
  for (let i = 0; i < n; i++) {
    const quiet = (i >= quietFrom && i < quietTo) || i % BURST_PERIOD >= BURST_ON;
    const v = quiet ? 0 : Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / RATE));
    pcm.writeInt16LE(v, i * 2);
  }
  return pcm;
}

/**
 * `hold` (FAKE_MEETING_HOLD=1, the e2e run — #273 stage ④): the final speaker pass (the whole meeting's `full.wav`)
 * waits at the `meeting-final` gate until a `/release meeting-final` message, or until its step is stopped.
 */
export function fixtureMeetingRunner(seconds: number, o: { hold?: boolean } = {}): AudioRunner {
  let units = 0;
  const lengthOf = (wav: string) => (readWavPcm(wav)?.length ?? 0) / (RATE * 2);
  return {
    async convert(job) {
      fs.mkdirSync(workFolders(job.workdir).out, { recursive: true, mode: 0o700 }); // as the real one does
      const out = path.join(workFolders(job.workdir).out, "audio.wav");
      fs.writeFileSync(out, wavOf(tone(seconds)), { mode: 0o600 });
      return { ok: true, wav: out, seconds };
    },
    async transcribe(job) {
      const len = lengthOf(job.wav);
      const n = ++units;
      return {
        ok: true,
        segments: [
          { start: 0, end: len / 2, text: `가짜 받아쓰기 ${n}의 첫 문장이에요.` },
          { start: len / 2, end: len, text: `가짜 받아쓰기 ${n}의 둘째 문장이에요.` },
        ],
      };
    },
    async diarize(job, signal) {
      if (o.hold && path.basename(job.wav) === "full.wav")
        await waitGate("meeting-final", signal ?? new AbortController().signal);
      const len = lengthOf(job.wav);
      return {
        ok: true,
        turns: [
          { speaker: 0, start: 0, end: len / 2 },
          { speaker: 1, start: len / 2, end: len },
        ],
      };
    },
    async chunks() {
      return { ok: false, code: "audio_failed" };
    },
  };
}

/**
 * #286: the FAKE_RUNTIME server's provisional worker — no process: "ready" at once, and every tail answered with one
 * numbered line over its first half (the hallucination guard and the timeline still run as they do with the real one).
 * #300: the line begins with the same complete sentence every time — two results in a row agree on it (the provisional
 * translation's input), the numbered rest never. It ends in a Korean word: no key the run registers begins with one
 * (a provisional text ending in a key's first character keeps every fast answer off the page — RP1, PR #302 r7).
 */
export const FIXTURE_LIVE_SENTENCE = "회의 안건을 정리해요.";
export function fixtureLiveWorker(): LiveWorkerFactory {
  let n = 0;
  return ({ gen }): LiveWorker => {
    let up = false;
    return {
      gen,
      async start() {
        up = true;
        return true;
      },
      async request(wav) {
        if (!up) return { ok: false, code: "exit" };
        const len = (readWavPcm(wav)?.length ?? 0) / (RATE * 2);
        return {
          ok: true,
          secs: 0,
          segments: [{ start: 0, end: len / 2, text: `${FIXTURE_LIVE_SENTENCE} 잠정 받아쓰기 ${++n}번` }],
        };
      },
      async stop() {
        up = false;
        return "exited" as const;
      },
      exited: async () => undefined,
      alive: () => up,
    };
  };
}
