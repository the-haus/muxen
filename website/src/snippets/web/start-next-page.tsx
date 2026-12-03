"use client";
// app/editor/page.tsx: FFmpeg runs in Web Workers, so load it in the browser only.
import { useState } from "react";
// ---cut---
export default function Editor() {
  const [status, setStatus] = useState("Pick a video");

  async function onFile(file: File) {
    const { probe } = await import("@ffmpeg-bindings/ffmpeg"); // client-side, on demand
    const info = await probe(file);
    setStatus(`${info.video?.codec ?? "no video"}, ${info.duration?.toFixed(1)} s`);
  }

  return (
    <label>
      <input type="file" accept="video/*" onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
      {status}
    </label>
  );
}
