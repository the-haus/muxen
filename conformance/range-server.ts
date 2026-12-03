// A static file server that answers range requests, for the http tests under Node.
import { createReadStream, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, normalize } from "node:path";

export async function rangeServer(root: string): Promise<{ url(name: string): string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const path = join(root, normalize(decodeURIComponent(new URL(req.url!, "http://x").pathname)).replace(/^(\.\.[/\\])+/, ""));
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      res.writeHead(404).end();
      return;
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", "application/octet-stream");
    if (m) {
      const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start >= size) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
        return;
      }
      res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
      if (req.method === "HEAD") return void res.end();
      createReadStream(path, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { "Content-Length": size });
      if (req.method === "HEAD") return void res.end();
      createReadStream(path).pipe(res);
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  server.unref();
  return {
    url: (name) => `http://127.0.0.1:${port}/${name}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
