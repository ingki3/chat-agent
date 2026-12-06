# The resident provisional worker of 회의록 모드 (#286). Started by the server as
#   <standalone python>/bin/python3.12 -I -S -B live.py
# inside the same macOS sandbox as transcribe.py (apps/server/src/meetings/live-worker.ts): it may read the
# interpreter, this folder, the pinned packages and the Whisper model (program folders) and its `in/` folder (the
# tails the server writes, owner-only), and write only its `py/` folder (HOME, TMPDIR); no network, no child
# processes, the GPU through Metal only. It loads Whisper once, warms it up once, then answers one request at a time
# for as long as the server keeps it.
#
# stdin, one JSON object per line:
#   first   {packages, models: {stt}, warm, language}   — `warm` is a short WAV decoded once before `ready`
#   then    {id, gen, wav, language}                     — one tail to transcribe (16 kHz mono s16 WAV)
#   or      {op: "quit"}                                  — leave (end of input does the same)
# fd 3, one JSON object per line (the only thing this process ever writes):
#   {ready: true, secs} | {ready: false, error}          — once, after the warm-up
#   {id, gen, segments: [{start, end, text}], secs}      — a request's answer
#   {id, gen, error}                                      — a request that failed (the worker goes on)
# File descriptors 1 and 2 point at /dev/null (libraries print progress and warnings): nothing they write can mix with
# the answers or reach a log. Errors carry exception type names only, never messages (they may quote the audio's
# words). Decoding: temperature 0 only (no fallback — measured to invent words on short tails), no conditioning on
# the previous window.
#
# The parent watch (PR #293 r3–r4): a thread of its own, apart from the model, checks every quarter second that its
# parent is still the server whose pid it was given (AGENTLEE_LIVE_PARENT — so a server gone even before the watch began
# is seen); once it is not, it leaves at once — in the middle of a decode that never returns too, when end of input would
# never be read. A decode holding Python's lock delays it: the server's next start reaps such a worker itself
# (owner.json in its generation folder, meetings/live-worker.ts). The last argument, `--agentlee-live=<token>`, is that
# reaping's proof of identity: this program never reads its arguments.
import json
import os
import sys
import threading
import time

ANSWER_FD = 3


def set_limits():
    try:
        import resource

        size = 64 * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_FSIZE, (size, size))
    except Exception:
        pass  # the server's own limits (memory, the folder) still hold


def error_name(exc):
    name = type(exc).__name__
    return name if name.isidentifier() and len(name) <= 100 else "Error"


def send(obj):
    data = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
    view = memoryview(data)
    while view:
        n = os.write(ANSWER_FD, view)
        view = view[n:]


def decode(model, wav, language):
    out = model.generate(
        wav,
        language=language,
        task="transcribe",
        verbose=None,
        temperature=(0.0,),
        condition_on_previous_text=False,
    )
    segments = []
    for s in out.segments or []:
        text = str(s.get("text", "")).strip()
        if text:
            segments.append({"start": float(s["start"]), "end": float(s["end"]), "text": text})
    return segments


def watch_parent(ppid, interval=0.25, leave=os._exit):
    while True:
        if os.getppid() != ppid:
            leave(0)
        time.sleep(interval)


def start_watch(interval=0.25, ppid=None):
    if ppid is None:
        try:
            ppid = int(os.environ.get("AGENTLEE_LIVE_PARENT", ""))
        except ValueError:
            ppid = os.getppid()
    t = threading.Thread(target=watch_parent, args=(ppid, interval), daemon=True)
    t.start()
    return t


def main():
    start_watch()
    devnull = os.open(os.devnull, os.O_WRONLY)
    os.dup2(devnull, 1)
    os.dup2(devnull, 2)
    sys.stdout = open(os.devnull, "w")
    sys.stderr = sys.stdout
    first = sys.stdin.readline()
    if not first:
        return
    t0 = time.monotonic()
    try:
        cfg = json.loads(first)
        sys.path.insert(0, cfg["packages"])
        set_limits()
        from mlx_audio.stt import load

        model = load(cfg["models"]["stt"])
        # The first decode pays the kernels' compilation: paid here, before `ready`, never by a request.
        decode(model, cfg["warm"], cfg.get("language"))
    except BaseException as e:  # noqa: BLE001 — reported as a failed start; the server stops this process
        send({"ready": False, "error": error_name(e)})
        return
    send({"ready": True, "secs": round(time.monotonic() - t0, 3)})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            send({"id": None, "gen": None, "error": "BadRequest"})
            continue
        if not isinstance(req, dict):
            send({"id": None, "gen": None, "error": "BadRequest"})
            continue
        if req.get("op") == "quit":
            break
        rid = req.get("id")
        gen = req.get("gen")
        t = time.monotonic()
        try:
            segments = decode(model, req["wav"], req.get("language"))
        except BaseException as e:  # noqa: BLE001 — that request failed; the worker goes on
            send({"id": rid, "gen": gen, "error": error_name(e)})
            continue
        send({"id": rid, "gen": gen, "segments": segments, "secs": round(time.monotonic() - t, 3)})


if __name__ == "__main__":
    main()
