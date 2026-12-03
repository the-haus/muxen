#!/usr/bin/env python3
"""Sanitizer sweep: every CLI command over every fixture with many option sets.

  python3 core/test/sweep.py <path/to/ffb> [--jobs N] [--filter SUBSTR]

Build ffb with -fsanitize=address,undefined first. A run fails when it
crashes, times out (30 s), prints a sanitizer report, or ends with an
exception that is not an ffb::Error. Typed errors (INVALID_INPUT, LIMIT…) are
fine: hostile input is supposed to produce them.
"""
import concurrent.futures as cf
import json
import os
import subprocess
import sys
import tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
MEDIA = os.path.join(ROOT, "fixtures", "media")

FORMATS = ["mp4", "mov", "webm", "mkv", "mp3", "m4a", "ogg", "wav", "flac", "gif"]
PIXFMTS = ["rgba", "rgb24", "bgra", "yuv420p", "nv12", "gray", "yuv444p", "gray16le", "rgb48le", "yuva420p", "pal8", "monob"]

TRANSCODE_OPTS = [
    {},
    {"start": 0.5, "end": 1.5},
    {"start": 1000},
    {"start": 0.2, "duration": 0.7},
    {"video": {"width": 101, "height": 77, "fit": "fill"}},
    {"video": {"width": 33, "height": 17, "fit": "cover"}},
    {"video": {"maxSize": 63}, "audio": {"sampleRate": 11025, "channels": 1}},
    {"video": {"fps": 7, "width": 64}, "audio": {"channels": 6}},
    {"end": 0.3, "limits": {"maxOutputBytes": 2000}},
    {"limits": {"maxDuration": 0.5}},
    {"limits": {"maxPixels": 100}},
]
THUMB_OPTS = [
    {}, {"at": 0}, {"at": 1000}, {"at": "0:01.5"}, {"at": "250ms", "width": 1},
    {"width": 3, "height": 3, "fit": "cover"}, {"width": 31, "height": 9, "fit": "contain", "format": "png"},
    {"maxSize": 17, "format": "webp"}, {"representative": True, "exact": False}, {"autoRotate": False, "height": 7},
]
WAVE_OPTS = [{}, {"buckets": 1}, {"buckets": 100000}, {"start": 0.5, "end": 1}, {"start": 1000}, {"end": 0.001},
             {"channel": 1}, {"channel": 0, "buckets": 3}]
FRAME_OPTS = [{"pixelFormat": p, "end": 0.5} for p in PIXFMTS] + [
    {"width": 17, "height": 5, "fit": "cover", "end": 0.3}, {"maxSize": 9, "fps": 3}, {"start": 1000},
    {"start": 0.5, "duration": 0.2, "keyframesOnly": True}, {"fps": 0.5}, {"width": 1, "height": 1},
]
SAMPLE_OPTS = [{"format": "s16"}, {"format": "f32"}, {"format": "s16", "sampleRate": 8000, "channels": 1},
               {"format": "f32", "channels": 16, "chunkSize": 1}, {"start": 1000}, {"start": 0.5, "end": 0.6, "chunkSize": 4096},
               {"sampleRate": 192000, "chunkSize": 333}]


# Hostile option values: each must end in a typed error or a result.
HOSTILE = [{"at": "xms"}, {"at": "1e999ms"}, {"at": 1e300}, {"start": 1e300}, {"end": 1e15}, {"start": -5},
           {"width": "abc"}, {"width": 1e20}, {"width": -5, "height": 0}, {"width": 30000, "height": 30000},
           {"buckets": 1e20}, {"buckets": 0}, {"quality": 1e10}, {"fps": 1e9}, {"fps": 0}, {"fps": -1},
           {"sampleRate": 0}, {"sampleRate": 2e9}, {"channels": 0}, {"channels": 1e6}, {"chunkSize": 2e9},
           {"channel": 1e20}, {"stream": 1e20}, {"maxSize": -1}, {"pixelFormat": 5}, {"format": 7},
           {"video": {"width": 1e9}}, {"video": {"fps": 1e-9}}, {"video": {"keyframeInterval": 1e300}},
           {"video": {"maxBitrate": 9e18}}, {"audio": {"sampleRate": 0}}, {"audio": {"channels": 0}},
           {"limits": {"maxOutputBytes": -1}}, {"limits": {"maxPixels": 0}}, {"segments": [{"start": 1e300}]},
           {"metadata": {"title": "\udcff"}}, {"video": {"options": {"crf": "1e99"}}}]


def runs(fixtures):
    out_dir = tempfile.mkdtemp(prefix="ffb-sweep-")
    for f in ("h264-aac.mp4", "stereo.wav", "still.png"):
        path = os.path.join(MEDIA, f)
        for o in HOSTILE:
            j = json.dumps(o)
            yield ["thumbnail", path, os.path.join(out_dir, "h"), "--opts", j]
            yield ["waveform", path, "--opts", j]
            yield ["frames", path, "--opts", j]
            yield ["samples", path, "--opts", j]
            yield ["transcode", path, "-o", "-", "--mem", "--opts", json.dumps(dict(o, end=o.get("end", 0.5)) if "end" not in o else o)]
    for f in fixtures:
        path = os.path.join(MEDIA, f)
        for mem in ([], ["--mem"]):
            yield ["probe", path] + mem
            for o in WAVE_OPTS:
                yield ["waveform", path, "--opts", json.dumps(o)] + mem
            for o in THUMB_OPTS:
                yield ["thumbnail", path, os.path.join(out_dir, "t"), "--opts", json.dumps(o)] + mem
            for o in FRAME_OPTS:
                yield ["frames", path, "--opts", json.dumps(o)] + mem
            for o in SAMPLE_OPTS:
                yield ["samples", path, "--opts", json.dumps(o)] + mem
        for fmt in FORMATS:
            for i, o in enumerate(TRANSCODE_OPTS):
                for mem in ([], ["--mem"]) if i in (0, 1, 8) else ([],):
                    o2 = dict(o, format=fmt)
                    yield ["transcode", path, "-o", os.path.join(out_dir, "o-%d.%s" % (os.getpid(), fmt)) if not mem else "-",
                           "--opts", json.dumps(o2)] + mem


BAD = ("ERROR: AddressSanitizer", "runtime error:", "libc++abi", "terminating", "SUMMARY: UndefinedBehavior",
       "Segmentation fault", "Abort trap")


def one(ffb, args):
    env = dict(os.environ, ASAN_OPTIONS="detect_leaks=0:abort_on_error=0:allocator_may_return_null=1",
               UBSAN_OPTIONS="print_stacktrace=1:halt_on_error=0")
    # Each transcode writes to its own file so parallel runs don't collide.
    args = [a.replace("o-%d." % os.getpid(), "o-%d-%d." % (os.getpid(), hash(tuple(args)) & 0xffffff)) for a in args]
    try:
        p = subprocess.run([ffb] + args, capture_output=True, timeout=30, env=env)
    except subprocess.TimeoutExpired:
        return args, "TIMEOUT"
    err = p.stderr.decode(errors="replace")
    if p.returncode < 0 or any(b in err for b in BAD):
        return args, "rc=%d\n%s" % (p.returncode, err[-6000:])
    if p.returncode not in (0, 1):
        return args, "rc=%d\n%s" % (p.returncode, err[-2000:])
    return args, None


def main():
    ffb = os.path.abspath(sys.argv[1])
    jobs = 6
    filt = None
    if "--jobs" in sys.argv:
        jobs = int(sys.argv[sys.argv.index("--jobs") + 1])
    if "--filter" in sys.argv:
        filt = sys.argv[sys.argv.index("--filter") + 1]
    fixtures = sorted(os.listdir(MEDIA))
    all_runs = [r for r in runs(fixtures) if not filt or filt in " ".join(r)]
    print("%d runs" % len(all_runs), flush=True)
    failures = 0
    with cf.ThreadPoolExecutor(jobs) as ex:
        for args, problem in ex.map(lambda a: one(ffb, a), all_runs):
            if problem:
                failures += 1
                print("=" * 70 + "\nFAIL: ffb " + " ".join("'%s'" % a for a in args) + "\n" + problem, flush=True)
    print("%d/%d runs failed" % (failures, len(all_runs)))
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
