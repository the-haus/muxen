import { Asset } from "expo-asset";

/** Every fixture the conformance suite names, bundled with the app. */
const MODULES: Record<string, number> = {
  "av1.mp4": require("../assets/fixtures/av1.mp4"),
  "bad-utf8-tag.mp3": require("../assets/fixtures/bad-utf8-tag.mp3"),
  "burst.wav": require("../assets/fixtures/burst.wav"),
  "dts-no-sample-format.wav": require("../assets/fixtures/dts-no-sample-format.wav"),
  "garbage.bin": require("../assets/fixtures/garbage.bin"),
  "h264-aac.mp4": require("../assets/fixtures/h264-aac.mp4"),
  "hdr10-hevc.mp4": require("../assets/fixtures/hdr10-hevc.mp4"),
  "iphone-hevc-rotated.mov": require("../assets/fixtures/iphone-hevc-rotated.mov"),
  "moov-at-end.mp4": require("../assets/fixtures/moov-at-end.mp4"),
  "sine.mp3": require("../assets/fixtures/sine.mp3"),
  "stereo.wav": require("../assets/fixtures/stereo.wav"),
  // Android release builds turn .png assets into drawables with no file path: keep it opaque.
  "still.png": require("../assets/fixtures/still.png.bin"),
  "truncated.mp4": require("../assets/fixtures/truncated.mp4"),
  "two-audio.mkv": require("../assets/fixtures/two-audio.mkv"),
  "voice.m4a": require("../assets/fixtures/voice.m4a"),
  "vp9-opus.webm": require("../assets/fixtures/vp9-opus.webm"),
};

/** Copies every fixture to a local file; returns name → file:// URI. */
export async function loadFixtures(): Promise<Record<string, string>> {
  const names = Object.keys(MODULES);
  const assets = await Asset.loadAsync(names.map((n) => MODULES[n]!));
  return Object.fromEntries(names.map((n, i) => [n, assets[i]!.localUri!]));
}
