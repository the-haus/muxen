// Lifecycle, concurrency and resource behaviour at the JS/native boundary:
// aborts at every stage, errors from the caller's own code, the event loop,
// worker_threads and process exit, HTTP servers that misbehave.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import api, { httpInput, type NativeInput } from "../src/index.js";

const media = join(__dirname, "../../../fixtures/media");
const mp4 = join(media, "h264-aac.mp4");
const mp4Bytes = new Uint8Array(readFileSync(mp4));
const dist = join(__dirname, "../dist/index.js");

async function settle(p: Promise<unknown>): Promise<{ ok: boolean; error?: any; value?: any }> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Runs an ES module in a fresh Node process; `FFB` is the package's entry. */
function child(code: string, timeout = 30_000) {
  const r = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `const FFB = ${JSON.stringify(dist)};\nconst MP4 = ${JSON.stringify(mp4)};\n${code}`], {
    timeout,
    encoding: "utf8",
  });
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, timedOut: r.error != null };
}

/** A stream that delivers its first bytes, then nothing, ever. */
function stalled(): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { c.enqueue(mp4Bytes.subarray(0, 64)); } });
}

describe("aborts", () => {
  it("before start: rejects at once and runs nothing", async () => {
    const ac = new AbortController();
    ac.abort();
    let reads = 0;
    const r = await settle(api.probe({ size: mp4Bytes.length, read: (o: number, l: number) => { reads++; return mp4Bytes.subarray(o, o + l); } }, { signal: ac.signal }));
    expect(r.error?.code).toBe("ABORTED");
    expect(reads).toBe(0);
  });

  it("during a pending stream read", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    const r = await settle(api.transcode(stalled(), { signal: ac.signal }));
    expect(r.error?.code).toBe("ABORTED");
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("during a reader's open (a stream that never delivers)", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    const r = await settle(api.frames(stalled(), { signal: ac.signal }).next());
    expect(r.error?.code).toBe("ABORTED");
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("close() during a reader's open stops it", async () => {
    const reader = api.frames(stalled());
    const first = settle(reader.next());
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    await reader.close();
    expect(Date.now() - t0).toBeLessThan(2000);
    const r = await first;
    expect(r.ok ? r.value.done : r.error.code).toBeTruthy();
  });

  it("during next, then iterating after close, and return() twice", async () => {
    const ac = new AbortController();
    const reader = api.frames(mp4, { signal: ac.signal, width: 64 });
    expect((await reader.next()).done).toBe(false);
    ac.abort();
    expect((await settle(reader.next())).error?.code).toBe("ABORTED");
    expect(await Promise.all([reader.return!(), reader.return!()])).toEqual([{ value: undefined, done: true }, { value: undefined, done: true }]);
    expect(await reader.next()).toEqual({ value: undefined, done: true });
  });

  it("concurrent next() calls come back in order", async () => {
    const reader = api.frames(mp4, { width: 64 });
    const all = await Promise.all(Array.from({ length: 8 }, () => reader.next()));
    const times = all.map((f) => (f.value as { time: number }).time);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(new Set(times).size).toBe(8);
    await reader.close();
  });

  it("during a slow sink write under backpressure", async () => {
    const ac = new AbortController();
    let writes = 0;
    const r = settle(api.transcode(mp4, {
      format: "matroska", video: { maxSize: 320 }, signal: ac.signal,
      output: { write: () => { writes++; return new Promise<void>(() => {}); } },
    }));
    while (writes === 0) await new Promise((x) => setTimeout(x, 10));
    ac.abort();
    const t0 = Date.now();
    expect((await r).error?.code).toBe("ABORTED");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(writes).toBe(1);
  });

  it("after completion is a no-op", async () => {
    const ac = new AbortController();
    const r = await api.probe(mp4, { signal: ac.signal });
    ac.abort();
    expect(r.duration).toBeGreaterThan(4);
  });
});

describe("errors from the caller's code", () => {
  async function* chunks(bad: unknown) {
    yield mp4Bytes.subarray(0, 4096);
    yield bad as Uint8Array;
    yield mp4Bytes.subarray(4096);
  }

  it("a stream that yields something other than bytes is rejected, not coerced", async () => {
    for (const bad of ["text", 5, { length: 3 }]) {
      const r = await settle(api.probe(chunks(bad)));
      expect(r.error?.code).toBe("INVALID_ARGUMENT");
    }
  });

  it("zero-length chunks are fine", async () => {
    async function* gen() {
      for (let i = 0; i < mp4Bytes.length; i += 65536) { yield new Uint8Array(0); yield mp4Bytes.subarray(i, i + 65536); }
    }
    expect((await api.probe(gen())).duration).toBeCloseTo(5, 0);
  });

  it("a stream that errors midway rejects with IO and the cause", async () => {
    const boom = new Error("source broke");
    async function* gen() { yield mp4Bytes.subarray(0, 1000); throw boom; }
    const r = await settle(api.probe(gen()));
    expect(r.error?.code).toBe("IO");
    expect(r.error.message).toContain("source broke");
    expect(r.error.cause).toBe(boom);
  });

  it("a random-access read that rejects rejects the job with IO", async () => {
    // Short reads: the second one fails.
    const r = await settle(api.thumbnail({ size: mp4Bytes.length, read: async (o: number) => { if (o > 0) throw new Error("disk gone"); return mp4Bytes.subarray(0, 4096); } }));
    expect(r.error?.code).toBe("IO");
    expect(r.error.message).toContain("disk gone");
  });

  it("a sink write that throws, or rejects, stops the job promptly with IO", async () => {
    for (const mode of ["throw", "reject"]) {
      let writes = 0;
      const boom = new Error("boom");
      const r = await settle(api.transcode(mp4, {
        format: "matroska", video: { maxSize: 320 },
        output: { write: mode === "throw" ? () => { if (++writes === 3) throw boom; } : async () => { if (++writes === 3) throw boom; } },
      }));
      expect(r.error?.code).toBe("IO");
      expect(r.error.cause).toBe(boom);
      expect(writes).toBe(3);
    }
  });

  it("a Node Writable that errors rejects with IO", async () => {
    let n = 0;
    const w = new Writable({ highWaterMark: 1, write(_c, _e, cb) { cb(++n === 3 ? new Error("disk full") : null); } });
    w.on("error", () => {});
    const r = await settle(api.transcode(mp4, { format: "matroska", video: { maxSize: 320 }, output: w }));
    expect(r.error?.code).toBe("IO");
    expect(r.error.message).toContain("disk full");
  });

  it("progress and log callbacks that throw don't break the job", async () => {
    let progress = 0, logs = 0;
    const r = await api.transcode(mp4, {
      video: { maxSize: 160 }, format: "mp4", logLevel: "verbose",
      onProgress: () => { progress++; throw new Error("p"); },
      onLog: () => { logs++; throw new Error("l"); },
    });
    expect(r.duration).toBeGreaterThan(4);
    expect(progress).toBeGreaterThan(0);
    expect(logs).toBeGreaterThan(0);
  });
});

describe("the process and the event loop", () => {
  it("stays alive while a reader iterates a path, and exits after", () => {
    const r = child(`const ff = await import(FFB); let n = 0; for await (const f of ff.frames(MP4, { width: 32 })) n++; console.log("frames", n);`);
    expect(r.stderr).not.toContain("unsettled top-level await");
    expect(r.stdout.trim()).toBe("frames 150");
    expect(r.status).toBe(0);
  });

  it("stays alive while a samples() reader iterates, and exits after", () => {
    const r = child(`const ff = await import(FFB); let n = 0; for await (const c of ff.samples(MP4)) n += c.samples; console.log("samples", n > 200000);`);
    expect(r.stderr).not.toContain("unsettled top-level await");
    expect(r.stdout.trim()).toBe("samples true");
    expect(r.status).toBe(0);
  });

  it("an abandoned reader on a JS source doesn't keep the process alive", () => {
    const r = child(`import { readFileSync } from "node:fs"; const ff = await import(FFB);
      const it = ff.frames(new Blob([readFileSync(MP4)]), { width: 32 }); await it.next(); console.log("one");`, 15_000);
    expect(r.timedOut).toBe(false);
    expect(r.stdout.trim()).toBe("one");
    expect(r.status).toBe(0);
  });

  // exit() destroys static objects while job threads may still use them: at
  // several points of a job (opening, choosing codecs, encoding).
  it("process.exit mid-job exits cleanly", () => {
    for (const ms of [5, 20, 60, 140, 260]) {
      const r = child(`import { readFileSync } from "node:fs"; const ff = await import(FFB);
        const blob = new Blob([readFileSync(MP4)]);
        for (let i = 0; i < 4; i++) ff.transcode(blob, { video: { codec: "libvpx", maxSize: 640 }, format: "webm", onProgress() {}, onLog() {}, logLevel: "info" }).catch(() => {});
        ff.transcode(MP4, { video: { codec: "h264", maxSize: 320 } }).catch(() => {});
        ff.frames(MP4, { width: 32 }).next().catch(() => {});
        setTimeout(() => process.exit(3), ${ms});`);
      expect([ms, r.signal, r.status]).toEqual([ms, null, 3]);
    }
  }, 60_000);

  it("a worker_thread terminated mid-job doesn't take the process down", () => {
    const r = child(`import { Worker } from "node:worker_threads";
      const code = \`
        const ff = await import(\${JSON.stringify(FFB)});
        const { readFileSync } = await import("node:fs");
        const { parentPort } = await import("node:worker_threads");
        const bytes = new Uint8Array(readFileSync(\${JSON.stringify(MP4)}));
        const blob = new Blob([bytes]);
        for (const src of [\${JSON.stringify(MP4)}, bytes, blob])
          ff.transcode(src, { video: { codec: "libvpx", maxSize: 640 }, format: "webm", onProgress() {}, onLog() {}, logLevel: "info" }).catch(() => {});
        ff.frames(blob, { width: 32 }).next();
        ff.frames(bytes, { width: 32 }).next();
        setTimeout(() => parentPort.postMessage("started"), 150);
      \`;
      for (let i = 0; i < 8; i++) {
        const w = new Worker(code, { eval: true, type: "module" });
        await new Promise((r) => w.once("message", r));
        await w.terminate();
      }
      console.log("survived");`, 60_000);
    expect(r.signal).toBe(null);
    expect(r.stdout.trim()).toBe("survived");
    expect(r.status).toBe(0);
  }, 90_000);
});

describe("concurrency and leaks", () => {
  it("150 concurrent jobs mixed with aborts all settle", async () => {
    const jobs: Promise<{ ok: boolean; error?: any }>[] = [];
    for (let i = 0; i < 150; i++) {
      const ac = new AbortController();
      const src = i % 3 === 0 ? mp4 : i % 3 === 1 ? mp4Bytes : new Blob([mp4Bytes]);
      const p = i % 2 ? api.thumbnail(src, { at: 1, width: 64, signal: ac.signal }) : api.probe(src, { signal: ac.signal });
      if (i % 4 === 0) setTimeout(() => ac.abort(), i % 7);
      jobs.push(settle(p));
    }
    const results = await Promise.all(jobs);
    for (const r of results) if (!r.ok) expect(r.error.code).toBe("ABORTED");
    expect(results.filter((r) => r.ok).length).toBeGreaterThan(100);
  }, 120_000);

  it("RSS stays flat over hundreds of sequential jobs", async () => {
    const run = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await api.thumbnail(mp4Bytes, { at: 1, width: 64 });
        const r = api.frames(new Blob([mp4Bytes]), { width: 32 });
        await r.next();
        await r.close();
      }
    };
    await run(50); // warm up the allocator
    globalThis.gc?.();
    const before = process.memoryUsage().rss;
    await run(300);
    globalThis.gc?.();
    const grown = (process.memoryUsage().rss - before) / 2 ** 20;
    console.log(`RSS over 300 jobs: ${grown.toFixed(1)} MiB`);
    expect(grown).toBeLessThan(64);
  }, 180_000);
});

describe("HTTP input", () => {
  const big = new Uint8Array(3 << 20).map((_, i) => (i * 7) & 255);
  type Mode = "ok" | "range200" | "lie" | "no-head" | "hang-head" | "close-mid";
  let mode: Mode = "ok";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? "");
    const body = req.url === "/mp4" ? mp4Bytes : big;
    if (mode === "hang-head" && req.method === "HEAD") return;
    if (mode === "no-head" && req.method === "HEAD") return void res.writeHead(405).end();
    if (mode === "close-mid" && req.method !== "HEAD") { res.writeHead(200, { "Content-Length": body.length }); res.write(body.subarray(0, 1000)); setTimeout(() => res.destroy(), 20); return; }
    const size = mode === "lie" ? body.length + 100_000 : body.length;
    res.setHeader("Accept-Ranges", "bytes");
    if (req.method === "HEAD") return void res.writeHead(200, { "Content-Length": size }).end();
    if (m && mode !== "range200") {
      const s = Number(m[1]), e = Math.min(Number(m[2]), body.length - 1);
      if (s >= body.length) return void res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return void res.writeHead(206, { "Content-Range": `bytes ${s}-${e}/${size}` }).end(body.subarray(s, e + 1));
    }
    res.writeHead(200, { "Content-Length": body.length }).end(body);
  });
  const ready = new Promise<string>((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  afterAll(() => { server.closeAllConnections(); server.close(); });

  async function readAt(i: NativeInput, offset: number, length: number) {
    if (i.kind !== "random") throw new Error(`expected random access, got ${i.kind}`);
    return i.read(offset, length);
  }

  it("a server that answers a range request with 200 still gives the right bytes", async () => {
    mode = "range200";
    const i = await httpInput(`${await ready}/big`);
    expect(Array.from(await readAt(i, 2_000_000, 64))).toEqual(Array.from(big.subarray(2_000_000, 2_000_064)));
  });

  it("a size that is a lie ends the input instead of failing", async () => {
    mode = "lie";
    const i = await httpInput(`${await ready}/big`);
    expect((await readAt(i, big.length + 10, 100)).length).toBe(0);
    expect((await api.probe(`${await ready}/mp4`)).duration).toBeCloseTo(5, 0);
  });

  it("no HEAD support: falls back to a range probe", async () => {
    mode = "no-head";
    expect((await api.probe(`${await ready}/mp4`)).duration).toBeCloseTo(5, 0);
  });

  it("a HEAD that never answers can be aborted", async () => {
    mode = "hang-head";
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    const r = await settle(api.probe(`${await ready}/mp4`, { signal: ac.signal }));
    expect(r.error?.code).toBe("ABORTED");
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("a body cut off midway is an IO error", async () => {
    mode = "close-mid";
    const r = await settle(api.probe(`${await ready}/mp4`));
    expect(r.error?.code).toBe("IO");
  });
});
