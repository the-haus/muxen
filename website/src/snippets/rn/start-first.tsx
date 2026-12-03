import { useState } from "react";
import { Button, Text, View } from "react-native";
import { File, Paths } from "expo-file-system";
import { probe, transcode } from "@ffmpeg-bindings/react-native";
// ---cut---
export function Compress({ videoUri }: { videoUri: string }) {
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState("");

  async function run() {
    const info = await probe(videoUri); // a file:// URI, an absolute path or an http(s) URL
    const out = new File(Paths.cache, "upload.mp4");
    const r = await transcode(videoUri, {
      output: out.uri,
      video: { codec: "h264", maxSize: 1280, quality: 70 },
      audio: { codec: "aac", bitrate: 128_000 },
      onProgress: (p) => setProgress(p.ratio),
    });
    setResult(`${info.duration?.toFixed(1)} s → ${r.video?.width}×${r.video?.height}, ` +
      `${r.video?.hardware ? "hardware" : "software"} ${r.video?.encoder}, ${(r.size / 1e6).toFixed(1)} MB`);
  }

  return (
    <View>
      <Button title="Compress" onPress={run} />
      <Text>{Math.round(progress * 100)} %</Text>
      <Text>{result}</Text>
    </View>
  );
}
