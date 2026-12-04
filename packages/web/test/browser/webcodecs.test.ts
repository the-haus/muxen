// H.264 through WebCodecs (video.hardware "prefer" / "require"): the frames
// come out of the WebAssembly graphs, the browser encodes them, the core
// muxes the packets. Where this browser has no H.264 VideoEncoder, the
// WebAssembly encoder must take over, and say so.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { editPlan } from "../../../../conformance/edit-plan.js";
import * as ffmpeg from "../../dist/index.js";
import { harness } from "./harness.js";

const { fixture } = harness;

/** Whether this browser's WebCodecs encodes H.264 of this size at all. */
async function encodes(width: number, height: number): Promise<boolean> {
  if (typeof VideoEncoder !== "function") return false;
  for (const codec of ["avc1.640028", "avc1.4d0028", "avc1.42e028"]) {
    try {
      const r = await VideoEncoder.isConfigSupported({ codec, width, height, bitrate: 4_000_000, framerate: 30, avc: { format: "avc" } });
      if (r.supported) return true;
    } catch {
      // unknown codec string
    }
  }
  return false;
}

/** Luma PSNR (dB) between two videos of the same size and frame count. */
async function psnr(a: Uint8Array, b: Uint8Array): Promise<{ db: number; frames: number }> {
  const fa: Uint8Array[] = [];
  for await (const f of ffmpeg.frames(a, { pixelFormat: "yuv420p" })) fa.push(f.data.slice(0, f.width * f.height));
  let i = 0, se = 0, n = 0;
  for await (const f of ffmpeg.frames(b, { pixelFormat: "yuv420p" })) {
    const x = fa[i++];
    if (!x) break;
    for (let k = 0; k < x.length; k++) { const d = x[k]! - f.data[k]!; se += d * d; }
    n += x.length;
  }
  expect(i).toBe(fa.length);
  const mse = se / n;
  return { db: mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse), frames: i };
}

/** MP4 top-level boxes, in order. */
function boxes(data: Uint8Array): string[] {
  const out: string[] = [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let at = 0; at + 8 <= data.length && out.length < 20;) {
    let size = view.getUint32(at);
    if (size === 1) size = Number(view.getBigUint64(at + 8));
    if (size < 8) break;
    out.push(String.fromCharCode(...data.subarray(at + 4, at + 8)));
    at += size;
  }
  return out;
}

const hd = await encodes(1280, 720);
const portrait = await encodes(1080, 1920);

// In the report: what this browser can do, so a pass says which path it tested.
it(`this browser's WebCodecs encodes H.264: 1280×720 ${hd ? "yes" : "no"}, 1080×1920 ${portrait ? "yes" : "no"}`, () => {});

for (const threads of [true, false]) {
  describe(`WebCodecs H.264, ${threads ? "threads" : "single thread"}`, () => {
    beforeAll(() => ffmpeg.configure({ threads, webCodecs: true }));
    afterAll(() => ffmpeg.configure({ webCodecs: true }));

    it("encodes with WebCodecs where the browser can, else with WebAssembly, and says which", async () => {
      const r = await ffmpeg.transcode(fixture("h264-aac.mp4"), { video: { codec: "h264", hardware: "prefer" }, audio: { codec: "aac" } });
      const base = await ffmpeg.transcode(fixture("h264-aac.mp4"), { video: { codec: "h264" }, audio: { codec: "aac" } });
      expect(base.video!.encoder).not.toBe("webcodecs");
      console.log(`[webcodecs] ${navigator.userAgent}: H.264 ${hd ? "yes" : "no"}, 1080×1920 ${portrait ? "yes" : "no"}; encoder ${r.video!.encoder}, hardware ${r.video!.hardware}`);
      if (hd) expect(r.video!.encoder).toBe("webcodecs");
      else expect(r.video!.encoder).toBe(base.video!.encoder);
      // The same stream either way: size, frames, timing, colour, faststart.
      expect(r.video!.codec).toBe("h264");
      expect([r.video!.width, r.video!.height]).toEqual([base.video!.width, base.video!.height]);
      expect(r.video!.frames).toBe(base.video!.frames);
      expect(r.duration).toBeCloseTo(base.duration, 2);
      const order = boxes(r.data!);
      expect(order.indexOf("moov")).toBeGreaterThan(-1);
      expect(order.indexOf("moov")).toBeLessThan(order.indexOf("mdat"));  // faststart
      const [p, q] = [await ffmpeg.probe(r.data!), await ffmpeg.probe(base.data!)];
      const [v, w] = [p.streams.find((s) => s.type === "video")!, q.streams.find((s) => s.type === "video")!];
      if (v.type !== "video" || w.type !== "video") throw new Error("no video");
      expect(v.codec).toBe("h264");
      expect(v.frames).toBe(w.frames);
      expect(v.frameRate).toBeCloseTo(w.frameRate!, 3);
      expect(v.duration!).toBeCloseTo(w.duration!, 2);
      expect(v.pixelFormat).toBe("yuv420p");
      expect(v.profile).toMatch(/High|Main|Baseline/);
      expect([v.colorSpace, v.colorPrimaries, v.colorTransfer, v.colorRange]).toEqual(["bt709", "bt709", "bt709", "tv"]);
      expect(p.streams.find((s) => s.type === "audio")?.codec).toBe("aac");
      // Every frame decodes, at the same times.
      const times: number[] = [];
      for await (const f of ffmpeg.frames(r.data!, { width: 32 })) times.push(f.time);
      const baseTimes: number[] = [];
      for await (const f of ffmpeg.frames(base.data!, { width: 32 })) baseTimes.push(f.time);
      expect(times).toEqual(baseTimes);
      // As good as the WebAssembly encoder's, from a source tagged BT.709 (the
      // untagged fixture is converted to BT.709 on the way to WebCodecs, so
      // its pixels differ from the WebAssembly encode's on purpose).
      if (hd) {
        const wc = await ffmpeg.transcode(r.data!, { video: { codec: "h264", hardware: "prefer" }, audio: false });
        const wasm = await ffmpeg.transcode(r.data!, { video: { codec: "h264" }, audio: false });
        expect(wc.video!.encoder).toBe("webcodecs");
        const { db, frames } = await psnr(wc.data!, wasm.data!);
        expect(frames).toBe(base.video!.frames);
        console.log(`[webcodecs] PSNR against the WebAssembly encode: ${db.toFixed(1)} dB`);
        expect(db).toBeGreaterThanOrEqual(38);
      }
    });

    it("keeps keyframes on the interval asked for", async () => {
      const r = await ffmpeg.transcode(fixture("h264-aac.mp4"), { video: { codec: "h264", hardware: "prefer", keyframeInterval: 1 }, audio: false });
      const keys: number[] = [];
      for await (const f of ffmpeg.frames(r.data!, { width: 16, keyframesOnly: true })) keys.push(f.time);
      // One a second (the fixture is 5 s long), at 0 s.
      expect(keys[0]).toBeCloseTo(0, 3);
      expect(keys.length).toBeGreaterThanOrEqual(Math.floor(r.duration));
      for (let i = 1; i < keys.length; i++) expect(keys[i]! - keys[i - 1]!).toBeLessThanOrEqual(1.0001);
    });

    it("renders the reference edit plan at 1080×1920", async () => {
      const cube = (rgb: string) => new TextEncoder().encode(`LUT_3D_SIZE 2\n${`${rgb}\n`.repeat(8)}`);
      const files: Record<string, Uint8Array> = {};
      for (const id of editPlan.luts) files[`looks/${id}.cube`] = cube("0.9 0.5 0.2");
      let last = 0;
      const r = await ffmpeg.transcode({
        inputs: editPlan.inputs.map((i) =>
          i.kind === "clip" ? { input: fixture("h264-aac.mp4"), start: i.startMs / 1000, end: i.endMs / 1000 }
          : i.kind === "photo" ? { input: fixture("still.jpg"), loop: true, fps: 30, duration: (i.endMs - i.startMs) / 1000 }
          : { input: fixture("still.png") }),
        files,
        graph: editPlan.graph,
        map: { video: "[vout]", audio: "[aout]" },
        duration: editPlan.durationMs / 1000,
        video: { codec: "h264", fps: 30, hardware: "prefer" },
        audio: { codec: "aac", sampleRate: 48000, channels: 2 },
        onProgress: (p) => { expect(p.time).toBeGreaterThanOrEqual(last - 1e-6); last = p.time; },
      });
      if (portrait) expect(r.video!.encoder).toBe("webcodecs");
      expect([r.video!.width, r.video!.height]).toEqual([1080, 1920]);
      expect(r.video!.frames).toBe(264);
      expect(r.duration).toBeGreaterThan(8.75);
      expect(r.duration).toBeLessThan(8.9);
      const back = await ffmpeg.probe(r.data!);
      expect(back.duration!).toBeCloseTo(8.8, 1);
      let n = 0;
      for await (const _ of ffmpeg.frames(r.data!, { width: 54 })) n++;
      expect(n).toBe(264);
    }, 300_000);

    it("falls back to the WebAssembly encoder when WebCodecs is off", async () => {
      ffmpeg.configure({ webCodecs: false });
      try {
        const r = await ffmpeg.transcode(fixture("h264-aac.mp4"), { video: { codec: "h264", hardware: "prefer", maxSize: 320 }, audio: false });
        expect(r.video!.encoder).not.toBe("webcodecs");
        expect(r.video!.hardware).toBe(false);
        expect(r.video!.frames).toBeGreaterThan(100);
      } finally {
        ffmpeg.configure({ webCodecs: true });
      }
    });

    it("leaves what isn't H.264 into MP4/MOV/Matroska to the WebAssembly encoders", async () => {
      const r = await ffmpeg.transcode(fixture("h264-aac.mp4"), { format: "webm", video: { codec: "vp9", hardware: "prefer", maxSize: 320, preset: "fastest" }, audio: { codec: "opus" } });
      expect(r.video!.codec).toBe("vp9");
      expect(r.video!.encoder).not.toBe("webcodecs");
      const ts = await ffmpeg.transcode(fixture("h264-aac.mp4"), { format: "mpegts", video: { codec: "h264", hardware: "prefer", maxSize: 320 }, audio: false });
      expect(ts.video!.encoder).not.toBe("webcodecs");
    });

    it("stops at an abort, and runs the next job", async () => {
      const ac = new AbortController();
      const p = ffmpeg.transcode(fixture("h264-aac.mp4"), { video: { codec: "h264", hardware: "prefer" }, audio: { codec: "aac" }, signal: ac.signal });
      setTimeout(() => ac.abort(), 150);
      await expect(p).rejects.toMatchObject({ code: "ABORTED" });
      const r = await ffmpeg.transcode(fixture("h264-aac.mp4"), { video: { codec: "h264", hardware: "prefer", maxSize: 320 }, audio: false });
      expect(r.video!.frames).toBeGreaterThan(100);
    });

    it("writes to a Matroska file too", async () => {
      const r = await ffmpeg.transcode(fixture("h264-aac.mp4"), { format: "matroska", video: { codec: "h264", hardware: "prefer", maxSize: 640 }, audio: { codec: "aac" } });
      if (hd) expect(r.video!.encoder).toBe("webcodecs");
      let n = 0;
      for await (const _ of ffmpeg.frames(r.data!, { width: 16 })) n++;
      expect(n).toBe(r.video!.frames);
    });
  });
}

describe("WebCodecs from a Worker", () => {
  it("runs a transcode in a module worker the page started", async () => {
    const w = new Worker(new URL("./webcodecs-worker.ts", import.meta.url), { type: "module" });
    const bytes = await harness.bytes("h264-aac.mp4");
    const r = await new Promise<{ encoder: string; frames: number; size: number } | { error: string }>((resolve) => {
      w.onmessage = (e) => resolve(e.data);
      w.onerror = (e) => resolve({ error: e.message });
      w.postMessage(bytes, [bytes.buffer]);
    });
    w.terminate();
    if ("error" in r) throw new Error(r.error);
    if (hd) expect(r.encoder).toBe("webcodecs");
    expect(r.frames).toBeGreaterThan(100);
    expect(r.size).toBeGreaterThan(10_000);
  });
});
