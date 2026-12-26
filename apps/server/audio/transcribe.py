# The interpreter side of `audio_transcribe` (#173). Started by the server as
#   <standalone python>/bin/python3.12 -I -S -B transcribe.py
# inside the macOS sandbox (apps/server/src/audio/runner.ts): it may read the interpreter, this folder, the pinned
# packages and models (program folders) and its working folder, and write only its working folder; no network, no
# child processes, the GPU through Metal only. Its input is a 16 kHz mono PCM WAV that ffmpeg made in a sandbox of
# its own — this process never parses the uploaded container.
#
# stdin: one JSON object {packages, models: {stt, diarizer}, wav, language, diarize, threshold, minDuration,
# mergeGap, fileBytes, again?} — `language` null: Whisper detects it (회의록 모드's 자동 감지, #287). stdout: one JSON object (the
# report; `stt.language` — the language Whisper used, an additive field; `stt.again` — one list of segments for each
# `[start, end]` of `again`, #465, absent when that failed). File descriptors 1 and 2 point at /dev/null while the
# models run (libraries print progress and warnings), so nothing they write can mix with the report — or reach a
# log: the report carries exception type names only, never messages (they may quote the audio's words).
import json
import math
import os
import sys
import time


def set_limits(job):
    try:
        import resource

        size = int(job["fileBytes"])
        resource.setrlimit(resource.RLIMIT_FSIZE, (size, size))
    except Exception:
        pass  # the server's own limits (time, memory, folder size) still hold


def error_name(exc):
    name = type(exc).__name__
    return name if name.isidentifier() and len(name) <= 100 else "Error"


def diarize(job):
    from mlx_audio.vad import load

    model = load(job["models"]["diarizer"], strict=True)
    result = model.generate(
        job["wav"],
        threshold=float(job["threshold"]),
        min_duration=float(job["minDuration"]),
        merge_gap=float(job["mergeGap"]),
    )
    return [
        {"speaker": int(s.speaker), "start": float(s.start), "end": float(s.end)} for s in result.segments
    ]


def sure_enough(s):
    # Where Whisper itself would guess again (its own -1.0), or a score, time or text of another type (looked at before
    # anything is converted): not taken — and never in the report, which would then be no JSON.
    numbers = [s.get(k) for k in ("avg_logprob", "start", "end")]
    if not isinstance(s.get("text"), str) or not all(type(x) in (int, float) for x in numbers):
        return False
    return all(math.isfinite(x) for x in numbers) and numbers[0] >= -1.0


def transcribe(job):
    from mlx_audio.stt import load

    model = load(job["models"]["stt"])

    def generate(language, sure=lambda s: True, **more):
        out = model.generate(
            job["wav"],
            language=language,
            task="transcribe",
            verbose=None,
            # Long recordings: conditioning on the previous window is what makes Whisper loop on one sentence.
            condition_on_previous_text=False,
            **more,
        )
        segments = []
        for s in out.segments or []:
            text = str(s.get("text", "")).strip()
            if text and sure(s):
                segments.append({"start": float(s["start"]), "end": float(s["end"]), "text": text})
        return segments, language_of(out, language)

    segments, language = generate(job["language"])
    answer = {"segments": segments, "language": language}
    try:
        # #465: each part once more by itself, its times the WAV's. One call per part: given several clips, the pinned
        # package runs on from one's end and never skips to the next one's start. Whisper's first answer only
        # (temperature 0), and only one it is sure enough of (`sure_enough`).
        if job.get("again"):
            answer["again"] = [
                generate(language, sure_enough, clip_timestamps=list(part), temperature=0.0)[0]
                for part in job["again"]
            ]
    except (Exception, SystemExit):
        pass  # the whole WAV's words stand (an interrupt is not swallowed)
    return answer


def language_of(out, asked):
    # The language Whisper used: the one asked for, or the one it detected (a short code; nothing else is reported).
    lang = getattr(out, "language", None) or asked
    if isinstance(lang, str) and 0 < len(lang) <= 32:
        return lang
    return None


def main():
    job = json.loads(sys.stdin.read())
    report_fd = os.dup(1)
    devnull = os.open(os.devnull, os.O_WRONLY)
    os.dup2(devnull, 1)
    os.dup2(devnull, 2)
    sys.stdout = open(os.devnull, "w")
    sys.stderr = sys.stdout
    sys.path.insert(0, job["packages"])
    set_limits(job)
    report = {"stt": None, "diarization": None}
    t0 = time.monotonic()
    if job.get("diarize"):
        try:
            report["diarization"] = {"ok": True, "segments": diarize(job)}
        except BaseException as e:  # noqa: BLE001 — reported as a failed stage; the words may still come
            report["diarization"] = {"ok": False, "error": error_name(e)}
    t1 = time.monotonic()
    if job.get("stt", True):
        try:
            report["stt"] = {"ok": True, **transcribe(job)}
        except BaseException as e:  # noqa: BLE001 — the server decides on the fallback
            report["stt"] = {"ok": False, "error": error_name(e)}
    report["seconds"] = {"diarization": round(t1 - t0, 3), "stt": round(time.monotonic() - t1, 3)}
    data = json.dumps(report, ensure_ascii=False).encode("utf-8")
    view = memoryview(data)
    while view:
        n = os.write(report_fd, view)
        view = view[n:]
    os.close(report_fd)


main()
