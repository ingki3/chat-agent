/**
 * Probes on a fixed grid (#376 C10(b)): `probe` every `everyMs` from the first, each one's delay measured from the time
 * it was due — so a stalled event loop (its timer firing late) counts as well as a slow answer. A time already past
 * when the probe before it was answered is skipped (one probe per slot, never a burst after a stall). `stop` still
 * runs the probe that was due before it (review 2: a stall right before the stop was dropped), then gives the slowest
 * delay and how many probes ran.
 */
export function probeEvery(everyMs: number, probe: () => Promise<void>) {
  let stopAt = Number.POSITIVE_INFINITY;
  let slowest = 0;
  let count = 0;
  const first = performance.now();
  const running = (async () => {
    for (let k = 0; ; k++) {
      const due = first + k * everyMs;
      if (due > stopAt) return;
      const wait = due - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      // A stop that came while it waited: the probe still runs if it was due before the stop.
      if (due > stopAt) return;
      await probe();
      slowest = Math.max(slowest, performance.now() - due);
      count++;
      k = Math.max(k, Math.floor((performance.now() - first) / everyMs));
    }
  })();
  return {
    stop: async () => {
      stopAt = performance.now();
      await running;
      return { slowest, count };
    },
  };
}
