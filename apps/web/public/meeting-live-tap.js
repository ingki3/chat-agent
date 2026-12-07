// 회의록 모드 실시간 잠정 문장 (#286): the AudioWorklet processor of the live tap. It only copies what it hears — the
// recorded signal, already mixed down to one channel by its node — into blocks of 4096 samples, each with the context
// frame of its first sample (`currentFrame`), and hands them to the page (apps/web/src/meeting/live.ts converts them to
// 16 kHz s16 and sends them). It has no output: nothing is ever played. Served as a plain file (the app's CSP allows no
// blob: script). A pause in its input (no channel) or a jump in frames ends the block early, so a block is always one
// contiguous run. `stop` from the page ends it.
class MeetingLiveTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 4096;
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.start = 0;
    this.next = -1;
    this.on = true;
    this.port.onmessage = (e) => {
      if (e.data === "stop") this.on = false;
    };
  }

  flush() {
    if (!this.n) return;
    const data = this.buf.slice(0, this.n);
    this.port.postMessage({ frame: this.start, data }, [data.buffer]);
    this.n = 0;
  }

  process(inputs) {
    if (!this.on) return false;
    const ch = inputs[0] && inputs[0][0];
    if (!ch) {
      this.flush();
      this.next = -1;
      return true;
    }
    const f0 = currentFrame;
    if (this.n && f0 !== this.next) this.flush();
    if (!this.n) this.start = f0;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.size) {
        this.flush();
        this.start = f0 + i + 1;
      }
    }
    this.next = f0 + ch.length;
    return true;
  }
}

registerProcessor("meeting-live-tap", MeetingLiveTap);
