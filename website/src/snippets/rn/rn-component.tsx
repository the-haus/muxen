import { useEffect, useRef, useState } from "react";
import { Button, Image, Text, View } from "react-native";
import { File, Paths } from "expo-file-system";
import { AbortError, thumbnail, transcode } from "@ffmpeg-bindings/react-native";

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function Compress({ uri }: { uri: string }) {
  const [poster, setPoster] = useState<string>();
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState<string>();
  const job = useRef<AbortController | null>(null);

  useEffect(() => {
    // In memory, shown as a data: URI.
    thumbnail(uri, { width: 480, format: "jpeg" }).then((t) =>
      setPoster(`data:${t.mimeType};base64,${base64(t.data)}`),
    );
    return () => job.current?.abort(); // leaving the screen stops the native thread
  }, [uri]);

  async function start() {
    job.current = new AbortController();
    const out = new File(Paths.cache, "compressed.mp4");
    try {
      const r = await transcode(uri, {
        output: out.uri,
        video: { codec: "h264", maxSize: 1280 },
        signal: job.current.signal,
        onProgress: (p) => setProgress(p.ratio),
      });
      setResult(`${r.video?.width}×${r.video?.height}, ${(r.size / 1e6).toFixed(1)} MB`);
    } catch (e) {
      if (!(e instanceof AbortError)) throw e;
    }
  }

  return (
    <View>
      {poster && <Image source={{ uri: poster }} style={{ width: 240, height: 135 }} />}
      <Button title="Compress" onPress={start} />
      <Button title="Cancel" onPress={() => job.current?.abort()} />
      <Text>{Math.round(progress * 100)} %</Text>
      {result && <Text>{result}</Text>}
    </View>
  );
}
