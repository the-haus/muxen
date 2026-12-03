#!/usr/bin/env node
// Serves fixtures/media with range requests on 127.0.0.1:8765, for the
// conformance suite's http tests. The iOS simulator reaches it directly; for
// an Android emulator run `adb reverse tcp:8765 tcp:8765` first.
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { join, normalize } from "node:path";

const root = new URL("../../../fixtures/media/", import.meta.url).pathname;
const port = Number(process.env.PORT || 8765);

createServer((req, res) => {
  const path = join(root, normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, ""));
  let size;
  try {
    size = statSync(path).size;
  } catch {
    return void res.writeHead(404).end();
  }
  res.setHeader("Accept-Ranges", "bytes");
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (!m) {
    res.writeHead(200, { "Content-Length": size });
    return void (req.method === "HEAD" ? res.end() : createReadStream(path).pipe(res));
  }
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size) return void res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
  res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
  if (req.method === "HEAD") return void res.end();
  createReadStream(path, { start, end }).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`fixtures on http://127.0.0.1:${port}/`));
