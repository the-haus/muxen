import { frames } from "@ffmpeg-bindings/ffmpeg";
declare function classify(tensor: Float32Array, shape: [number, number, number]): Promise<string>;
// ---cut---
// #region gray
// One grey 224×224 frame per second, cropped to fill, scaled to 0–1 for a model.
for await (const f of frames(input, { fps: 1, width: 224, height: 224, fit: "cover", pixelFormat: "gray" })) {
  const tensor = Float32Array.from(f.data, (v) => v / 255);       // one byte per pixel
  console.log(f.time, await classify(tensor, [1, f.height, f.width]));
}
// #endregion gray

// #region rgb
// Channels-first RGB (C × H × W), as many vision models expect.
for await (const f of frames(input, { fps: 1, width: 224, height: 224, fit: "cover", pixelFormat: "rgb24" })) {
  const plane = f.width * f.height;
  const chw = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    chw[i] = f.data[i * 3]! / 255;
    chw[plane + i] = f.data[i * 3 + 1]! / 255;
    chw[2 * plane + i] = f.data[i * 3 + 2]! / 255;
  }
  console.log(await classify(chw, [3, f.height, f.width]));
}
// #endregion rgb

// #region planes
// Planar formats: the planes follow each other; `planes` gives their offsets.
for await (const f of frames(input, { pixelFormat: "yuv420p", width: 640, fps: 1 })) {
  const [y, u, v] = f.planes as [number, number, number];
  const luma = f.data.subarray(y, u);       // width × height
  const cb = f.data.subarray(u, v);         // (width / 2) × (height / 2)
  const cr = f.data.subarray(v);
  console.log(luma.length, cb.length, cr.length);
}
// #endregion planes
