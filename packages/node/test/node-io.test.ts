// Node.js's own input and output types, as an app hands them over.
import http from "node:http";
import { createReadStream, createWriteStream, mkdtempSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as ff from "../src/index.js";

const file = join(__dirname, "../../../fixtures/media/h264-aac.mp4");

describe("Node.js inputs and outputs", () => {
  it("reads an http.IncomingMessage (an upload) as a stream, not its .url as a path", async () => {
    const srv = http.createServer(async (req, res) => {
      try { res.end(String((await ff.probe(req)).duration)); } catch (e) { res.end(`FAIL ${(e as Error).message}`); }
    });
    await new Promise<void>((r) => srv.listen(0, r));
    const { port } = srv.address() as { port: number };
    const r = await fetch(`http://127.0.0.1:${port}/upload`, { method: "POST", body: createReadStream(file) as any, duplex: "half" } as RequestInit);
    srv.close();
    expect(await r.text()).toBe("5");
  });
  it("reads an fs.ReadStream and a FileHandle", async () => {
    expect((await ff.probe(createReadStream(file))).duration).toBe(5);
    const h = await open(file);
    try { expect((await ff.probe(h)).duration).toBe(5); } finally { await h.close(); }
  });
  it("writes to an fs.WriteStream", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "ffb-")), "out.mp4");
    await ff.remux(file, { output: createWriteStream(out) });
    expect((await ff.probe(out)).duration).toBeCloseTo(5, 1);
    expect(statSync(out).size).toBeGreaterThan(100_000);
  });
});
