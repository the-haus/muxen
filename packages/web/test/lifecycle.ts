// Lifecycle, concurrency and resource behaviour of the WebAssembly engine
// under Node: the worker pool, aborts at every stage, worker deaths,
// terminate()/configure(), the caller's own errors. Run once per build.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker as NodeWorker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import * as ff from "../dist/index.js";

const media = join(__dirname, "../../../fixtures/media");
const mp4 = new Uint8Array(readFileSync(join(media, "h264-aac.mp4")));
const dist = join(__dirname, "../dist/index.js");
const workerUrl = new URL("../dist/worker.js", import.meta.url);

async function settle(p: Promise<unknown>): Promise<{ ok: boolean; error?: any; value?: any }> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(`${what}: still pending after ${ms} ms`)), ms); })]).finally(() => clearTimeout(t));
}

/** Workers spawned through configure({ worker }), so a test can count and kill them. */
const live = new Set<NodeWorker>();
let spawned = 0;
function spawn(): Worker {
  const w = new NodeWorker(workerUrl);
  spawned++;
  live.add(w);
  w.on("exit", () => live.delete(w));
  return w as unknown as Worker;
}

/** A job that keeps a worker busy for a while. */
const slow = (signal?: AbortSignal) => ff.transcode(mp4, { video: { codec: "mjpeg" }, audio: false, format: "matroska", ...(signal ? { signal } : {}) });

/** Runs an ES module in a fresh Node process (from a file: workers inherit -e flags). */
function child(code: string, timeout = 60_000) {
  const file = join(mkdtempSync(join(tmpdir(), "ffb-")), "child.mjs");
  writeFileSync(file, `const FFB = ${JSON.stringify(dist)};\nconst MP4 = ${JSON.stringify(join(media, "h264-aac.mp4"))};\n${code}`);
  const r = spawnSync(process.execPath, ["--expose-gc", file], { timeout, encoding: "utf8" });
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, timedOut: r.error != null };
}

export function lifecycle(threads: boolean) {
  const st = !threads;
  const reset = (c: ff.WasmConfig = {}) => { ff.terminate(); ff.configure({ threads, maxWorkers: 2, worker: spawn, ...c }); };

  describe("aborts", () => {
    it("during a pending stream read (input normalisation)", async () => {
      reset();
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      const stalled = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(mp4.subarray(0, 64)); } });
      const r = await within(settle(ff.probe(stalled, { signal: ac.signal })), 3000, "probe");
      expect(r.error?.code).toBe("ABORTED");
    });

    it.runIf(st)("while queued for a worker: never runs", async () => {
      reset({ maxWorkers: 1 });
      const running = slow();
      const ac = new AbortController();
      let progressed = false;
      const queued = settle(ff.probe(mp4, { signal: ac.signal, onProgress: () => { progressed = true; } }));
      await new Promise((r) => setTimeout(r, 50));
      ac.abort();
      const r = await within(queued, 1000, "the aborted queued job");
      expect(r.error?.code).toBe("ABORTED");
      expect(progressed).toBe(false);
      await running;
    });

    it("an abort that kills a worker still lets the queue drain", async () => {
      reset({ maxWorkers: 1 });
      const ac = new AbortController();
      const a = settle(slow(ac.signal));
      const b = settle(ff.probe(mp4));
      const c = settle(ff.probe(mp4));
      await new Promise((r) => setTimeout(r, 100));
      ac.abort();
      expect((await a).error?.code).toBe("ABORTED");
      expect((await within(b, 20_000, "b")).ok).toBe(true);
      expect((await within(c, 20_000, "c")).ok).toBe(true);
      // ...and later jobs still find a worker (the slot was counted twice once).
      for (let i = 0; i < 3; i++) expect((await within(ff.probe(mp4), 20_000, `probe ${i}`)).duration).toBeCloseTo(5, 0);
    }, 60_000);

    it("120 concurrent jobs mixed with aborts all settle, within maxWorkers", async () => {
      reset({ maxWorkers: 3 });
      let most = 0;
      const watch = setInterval(() => { most = Math.max(most, live.size); }, 5);
      const jobs = Array.from({ length: 120 }, (_, i) => {
        const ac = new AbortController();
        if (i % 3 === 0) setTimeout(() => ac.abort(), i % 11);
        return settle(i % 2 ? ff.probe(mp4, { signal: ac.signal }) : ff.thumbnail(mp4, { at: 1, width: 32, signal: ac.signal }));
      });
      const results = await within(Promise.all(jobs), 120_000, "the 120 jobs");
      clearInterval(watch);
      for (const r of results) if (!r.ok) expect(`${r.error.code} ${r.error.message}`).toMatch(/^ABORTED/);
      expect(results.filter((r) => r.ok).length).toBeGreaterThan(60);
      if (st) expect(most).toBeLessThanOrEqual(3);
      expect((await ff.probe(mp4)).duration).toBeCloseTo(5, 0);
    }, 150_000);

    it("reader: abort during next, iterate after close, return() twice, concurrent next()", async () => {
      reset();
      const ac = new AbortController();
      const r = ff.frames(mp4, { width: 32, signal: ac.signal });
      const firsts = await Promise.all([r.next(), r.next(), r.next()]);
      const times = firsts.map((f) => (f.value as { time: number }).time);
      expect(times).toEqual([...times].sort((a, b) => a - b));
      ac.abort();
      expect((await settle(r.next())).error?.code).toBe("ABORTED");
      expect(await Promise.all([r.return!(), r.return!()])).toEqual([{ value: undefined, done: true }, { value: undefined, done: true }]);
      expect(await r.next()).toEqual({ value: undefined, done: true });
      expect((await within(ff.probe(mp4), 20_000, "probe after")).duration).toBeCloseTo(5, 0);
    });
    it("reader: an abort (a close) while the open is in flight settles the open", async () => {
      reset();
      for (const delay of [0, 1, 3]) {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), delay);
        const r = ff.frames(mp4, { width: 32, signal: ac.signal });
        const first = await within(settle(r.next()), 5000, `next with an abort after ${delay} ms`);
        if (!first.ok) expect(first.error.code).toBe("ABORTED");
        await within(r.close(), 5000, "close");
      }
    });
  });

  describe("errors from the caller's code", () => {
    it("a sink write that throws stops the job with IO and the cause", async () => {
      reset();
      let writes = 0;
      const boom = new Error("boom");
      const t0 = Date.now();
      const r = await settle(ff.transcode(mp4, { video: { codec: "mjpeg" }, audio: false, format: "matroska", output: { write: () => { if (++writes === 2) throw boom; } } }));
      expect(r.error?.code).toBe("IO");
      expect(r.error.cause).toBe(boom);
      expect(writes).toBe(2);
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect((await ff.probe(mp4)).duration).toBeCloseTo(5, 0);
    });

    it("progress and log callbacks that throw don't break the job", async () => {
      reset();
      let calls = 0;
      const r = await ff.thumbnail(mp4, { width: 32, logLevel: "debug", onProgress: () => { calls++; throw new Error("p"); }, onLog: () => { calls++; throw new Error("l"); } });
      expect(r.width).toBe(32);
      expect(calls).toBeGreaterThan(0);
    });

    it("a stream that yields something other than bytes is rejected", async () => {
      reset();
      async function* gen() { yield mp4.subarray(0, 100); yield "text" as unknown as Uint8Array; }
      expect((await settle(ff.probe(gen()))).error?.code).toBe("INVALID_ARGUMENT");
    });
  });

  describe("workers", () => {
    it("a worker that dies mid-job rejects the job; the next job gets a new one", async () => {
      reset();
      const p = settle(slow());
      await new Promise((r) => setTimeout(r, 300));
      for (const w of live) void w.terminate(); // as if it crashed (out of memory)
      const r = await within(p, 5000, "the job on the dead worker");
      expect(r.error?.code).toBe("INTERNAL");
      expect((await within(ff.probe(mp4), 20_000, "the next job")).duration).toBeCloseTo(5, 0);
    });

    it("terminate() mid-job: running and queued jobs reject; the next works", async () => {
      reset({ maxWorkers: 1 });
      let started!: () => void;
      const running = new Promise<void>((r) => { started = r; });
      const a = settle(ff.transcode(mp4, { video: { codec: "mjpeg" }, audio: false, format: "matroska", onProgress: () => started() }));
      await running;
      const b = settle(ff.probe(mp4));
      await new Promise((r) => setTimeout(r, 50));
      ff.terminate();
      expect((await within(a, 3000, "a")).error?.code).toBe("ABORTED");
      const rb = await within(b, 3000, "b");
      if (st) expect(rb.error?.code).toBe("ABORTED");
      expect((await within(ff.probe(mp4), 20_000, "after")).duration).toBeCloseTo(5, 0);
      await new Promise((r) => setTimeout(r, 200));
      expect(live.size).toBe(1);
    });

    it("configure() after first use retires the old workers", async () => {
      reset();
      await ff.probe(mp4);
      expect(live.size).toBe(1);
      ff.configure({ threads: !threads });
      await ff.probe(mp4);
      await new Promise((r) => setTimeout(r, 300));
      expect(live.size).toBe(1);
      ff.configure({ threads });
    });

    it("preload() called concurrently", async () => {
      reset();
      const before = spawned;
      await within(Promise.all([ff.preload(), ff.preload(), ff.preload()]), 20_000, "preload");
      expect(spawned - before).toBeLessThanOrEqual(st ? 2 : 1);
      expect((await ff.probe(mp4)).duration).toBeCloseTo(5, 0);
    });

    it("limits.maxOutputBytes stops a huge output early", async () => {
      reset();
      const t0 = Date.now();
      let bytes = 0;
      const r = await settle(ff.transcode(mp4, { video: { codec: "mjpeg" }, audio: false, format: "matroska", limits: { maxOutputBytes: 200_000 }, onProgress: (p) => { bytes = p.bytes; } }));
      expect(r.error?.code).toBe("LIMIT");
      expect(bytes).toBeLessThan(2_000_000);
      expect(Date.now() - t0).toBeLessThan(3000);
    });
  });

  describe("the process", () => {
    const cfg = `ff.configure({ threads: ${threads}, maxWorkers: 1 });`;

    it("exits after preload() alone", () => {
      const r = child(`const ff = await import(FFB); ${cfg} await Promise.all([ff.preload(), ff.preload()]); console.log("ready");`, 30_000);
      expect(r.timedOut).toBe(false);
      expect(r.stdout.trim()).toBe("ready");
      expect(r.status).toBe(0);
    });

    it("a dropped reader gives its worker back once collected", () => {
      const r = child(`import { readFileSync } from "node:fs"; const ff = await import(FFB); ${cfg}
        const bytes = new Uint8Array(readFileSync(MP4));
        for (let i = 0; i < 3; i++) {
          await (async () => { const it = ff.frames(bytes, { width: 32 }); await it.next(); })();
          for (let k = 0; k < 5; k++) { globalThis.gc(); await new Promise((r) => setTimeout(r, 20)); }
        }
        console.log("duration", (await ff.probe(bytes)).duration);`, 60_000);
      expect(r.stderr).not.toContain("unsettled top-level await");
      expect(r.stdout.trim()).toBe("duration 5");
      expect(r.status).toBe(0);
    });

    it("process.exit mid-job exits cleanly", () => {
      const r = child(`import { readFileSync } from "node:fs"; const ff = await import(FFB); ${cfg}
        ff.transcode(new Uint8Array(readFileSync(MP4)), { video: { codec: "mjpeg" }, format: "matroska" }).catch(() => {});
        setTimeout(() => process.exit(3), 300);`, 30_000);
      expect(r.signal).toBe(null);
      expect(r.status).toBe(3);
    });
  });
}
