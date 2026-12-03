// ---cut---
// In a client component or an event handler: load the engine only in the browser.
export async function makePoster(f: File): Promise<Blob> {
  const { thumbnail } = await import("@ffmpeg-bindings/wasm");
  const t = await thumbnail(f, { width: 640, format: "webp" });
  return new Blob([t.data as BlobPart], { type: t.mimeType });
}
