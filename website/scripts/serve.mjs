// A small static server for the built site (dist/), like a static host:
// with or without the cross-origin isolation headers, with range requests.
// Usage: node scripts/serve.mjs [--port 4402] [--no-isolation]
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".xml": "application/xml",
  ".txt": "text/plain",
  ".pf_meta": "application/octet-stream",
};

/**
 * @param {{ dir: string, port?: number, isolated?: boolean, base?: string }} o
 * @returns {Promise<import("node:http").Server>}
 */
export function serve({ dir, port = 0, isolated = true, base = "/" }) {
  const server = createServer((req, res) => {
    let path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    if (base !== "/" && path.startsWith(base)) path = "/" + path.slice(base.length);
    let file = normalize(join(dir, path));
    if (!file.startsWith(dir)) { res.writeHead(403).end(); return; }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    if (!existsSync(file)) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      createReadStream(join(dir, "404.html")).pipe(res);
      return;
    }
    const size = statSync(file).size;
    const headers = { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Accept-Ranges": "bytes" };
    if (isolated) {
      headers["Cross-Origin-Opener-Policy"] = "same-origin";
      headers["Cross-Origin-Embedder-Policy"] = "require-corp";
    }
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (range) {
      const start = range[1] ? Number(range[1]) : size - Number(range[2]);
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, "Content-Length": size });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const port = Number(args[args.indexOf("--port") + 1] || 4402);
  const isolated = !args.includes("--no-isolation");
  const dir = join(import.meta.dirname, "../dist");
  const s = await serve({ dir, port, isolated, base: process.env.BASE_PATH ?? "/" });
  const addr = s.address();
  console.log(`dist/ on http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : port}/ (${isolated ? "cross-origin isolated" : "no isolation headers"})`);
}
