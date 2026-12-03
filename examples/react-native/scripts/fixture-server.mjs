#!/usr/bin/env node
// Serves fixtures/media with range requests on port 8765 (HOST=0.0.0.0 for a phone), for the
// conformance suite's http tests. The iOS simulator reaches it directly; for
// an Android emulator run `adb reverse tcp:8765 tcp:8765` first.
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { join, normalize } from "node:path";

const root = new URL("../../../fixtures/media/", import.meta.url).pathname;
const port = Number(process.env.PORT || 8765);

createServer((req, res) => {
  if (req.method === "POST" && req.url === "/__report") {
    // The example app's results, one JSON line (Release builds print no console).
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      console.log("REPORT " + body.replace(/\n/g, " "));
      res.writeHead(204).end();
    });
    return;
  }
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
}).listen(port, process.env.HOST || "127.0.0.1", () => console.log(`fixtures on http://${process.env.HOST || "127.0.0.1"}:${port}/`));
