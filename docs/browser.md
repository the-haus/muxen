# In the browser

`@muxen/web` (also what `@muxen/media` resolves to in a
browser bundle) runs FFmpeg compiled to WebAssembly, in Web Workers. The page
never blocks.

```ts
import { probe, transcode, thumbnail } from "@muxen/media";

const file = input.files![0]!;
const info = await probe(file);
const { data } = await transcode(file, { video: { codec: "h264", maxSize: 1280 } });
```

## Threads: cross-origin isolation

Pages that are **cross-origin isolated** get the threaded build, several
times faster for video. Isolation needs two response headers on the page:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

(`credentialless` instead of `require-corp` works in Chromium and Firefox
and is easier with third-party images.) Check with `crossOriginIsolated` in
the console. Elsewhere the single-threaded build is used automatically; the
API and results are identical. Force one with `configure({ threads: false })`.

| Dev server | How |
| --- | --- |
| Vite | `server: { headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } }` |
| Next.js | `headers()` in `next.config.js`, for the routes that use FFmpeg |
| Netlify / Cloudflare Pages | a `_headers` file |

## How files are read

A `File` or `Blob` is read in slices with `FileReaderSync` inside the worker
as FFmpeg asks for bytes: a 4 GB video costs a few megabytes of memory, and
opening one to probe it reads only its header. An `https:` URL on a server
that answers range requests (and allows your origin, CORS) is read the same
way, by range. Anything else (a stream, a server without ranges) is
gathered into a `Blob` first.

## Where results go

| `output` | What you get |
| --- | --- |
| omitted | `result.data`, a `Uint8Array` (an MP4's index already moved to the front) |
| a `WritableStream`, `{ write(chunk) }` | chunks as they're made; MP4 is written fragmented |
| a `FileSystemFileHandle` from the Origin Private File System | written in place from the worker, seekable: a regular MP4 of any size, no memory spent |

```ts
const root = await navigator.storage.getDirectory();
const handle = await root.getFileHandle("out.mp4", { create: true });
await transcode(file, { output: handle });
```

## Serving the `.wasm` files

Bundlers that understand `new URL("…", import.meta.url)` (Vite, webpack 5,
Parcel, esbuild with a plugin) copy the worker and the modules for you. If
yours doesn't, or you serve them from a CDN:

```ts
import { configure } from "@muxen/web";
configure({ wasmBase: "https://cdn.example.com/muxen/0.1.0/" });
```

Copy `node_modules/@muxen/web/wasm/*` there. The modules are
compiled on first use; call `preload()` early (on page load, or when the user
picks a file) to hide that.

## Cancelling and limits

Pass an `AbortSignal`. In the threaded build the job stops at its next
packet; in the single-threaded build its worker is terminated and a fresh one
starts on the next job.

Browsers cap a page's WebAssembly memory at 4 GB (and some mobile browsers
well below). Memory grows as a job needs it and is reused by the next one.
For untrusted uploads, set `limits` (`maxDuration`, `maxPixels`, `maxBytes`)
to fail fast instead of running out.

## WebCodecs

`capabilities()` lists the codecs this browser's WebCodecs can encode in
hardware (`webCodecs`). The FFmpeg encoders are always available; WebCodecs
acceleration for H.264 is planned.

## Files for filter graphs

`transcode({ inputs, graph, files })` writes each of `files` (a LUT, a
curves preset) into the module's in-memory file system for the job, under a
directory of its own, and removes it after; the graph names it `{name}`. Its
bytes are copied into the worker once, so keep these small (a 33³ `.cube` is
~1 MB).
