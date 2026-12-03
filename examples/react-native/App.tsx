import { Asset } from "expo-asset";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { Image, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import api, { capabilities, ffmpegVersion, probe, thumbnail, transcode, waveform } from "@muxen/react-native";
import { report, runConformance, type TestResult } from "./conformance/run";

type Row = { label: string; value: string; ok: boolean };

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Runs a few jobs on a bundled clip and shows what came back. */
export default function App() {
  const [rows, setRows] = useState<Row[]>([]);
  const smoke: Row[] = [];
  const [thumb, setThumb] = useState<string>();
  const [progress, setProgress] = useState(0);
  const [tests, setTests] = useState<TestResult[]>([]);
  const [suiteDone, setSuiteDone] = useState(false);

  useEffect(() => {
    const add = (label: string, value: string, ok = true) => {
      console.log(`[muxen] ${ok ? "OK" : "FAIL"} ${label}: ${value}`);
      smoke.push({ label, value, ok });
      setRows((r) => [...r, { label, value, ok }]);
    };
    (async () => {
      const step = async (label: string, fn: () => Promise<string>) => {
        const t0 = Date.now();
        try {
          add(label, `${await fn()}  (${Date.now() - t0} ms)`);
        } catch (e) {
          add(label, String(e), false);
        }
      };
      const [asset] = await Asset.loadAsync(require("./assets/fixtures/h264-aac.mp4"));
      const uri = asset!.localUri!;
      add("FFmpeg", ffmpegVersion());
      await step("capabilities", async () => {
        const c = await capabilities();
        return `${c.license}, h264 encoders: ${c.encoders.filter((e) => e.codec === "h264").map((e) => e.name).join(", ")}`;
      });
      await step("probe", async () => {
        const r = await probe(uri);
        return `${r.format.name}, ${r.duration?.toFixed(2)} s, ${r.video?.codec} ${r.video?.width}×${r.video?.height}, ${r.audio?.codec}`;
      });
      await step("transcode", async () => {
        const r = await transcode(uri, {
          video: { codec: "h264", maxSize: 480 },
          onProgress: (p) => setProgress(p.ratio),
          logLevel: "warning",
          onLog: ({ level, message }) => console.log(`[muxen-log] ${level} ${message.trim()}`),
        });
        return `${r.video?.encoder} ${r.video?.width}×${r.video?.height}, ${r.duration.toFixed(2)} s, ${(r.data!.length / 1024).toFixed(0)} KB`;
      });
      await step("thumbnail", async () => {
        const t = await thumbnail(uri, { at: 2, width: 320 });
        setThumb(`data:${t.mimeType};base64,${base64(t.data)}`);
        return `${t.width}×${t.height} ${t.mimeType}, ${t.data.length} bytes`;
      });
      await step("waveform", async () => {
        const w = await waveform(uri, { buckets: 40 });
        return `${w.peaks.length} buckets, max peak ${Math.max(...w.peaks).toFixed(2)}`;
      });
      const results = await runConformance(api, (r) => {
        console.log(`[muxen] ${r.ok ? "PASS" : "FAIL"} ${r.name} (${r.ms} ms)${r.error ? " — " + r.error : ""}`);
        setTests((t) => [...t, r]);
      });
      setSuiteDone(true);
      console.log(`[muxen] SUITE ${results.filter((r) => r.ok).length}/${results.length} passed`);
      console.log("[muxen] DONE");
      await report({
        platform: Platform.OS,
        version: Platform.Version,
        constants: Platform.constants,
        dev: __DEV__,
        smoke,
        passed: results.filter((r) => r.ok).length,
        total: results.length,
        results,
      });
    })();
  }, []);

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>@muxen/react-native</Text>
      <View style={styles.bar}>
        <View style={[styles.fill, { width: `${Math.max(0, progress) * 100}%` }]} />
      </View>
      {rows.map((r) => (
        <View key={r.label} style={styles.row}>
          <Text style={[styles.label, !r.ok && styles.fail]}>{r.ok ? "✓" : "✗"} {r.label}</Text>
          <Text style={styles.value}>{r.value}</Text>
        </View>
      ))}
      {thumb ? <Image source={{ uri: thumb }} style={styles.thumb} /> : null}
      <Text style={styles.title} testID="suite">
        Conformance: {tests.filter((t) => t.ok).length}/{tests.length} passed{suiteDone ? "" : "…"}
      </Text>
      {tests.filter((t) => !t.ok).map((t) => (
        <View key={t.name} style={styles.row}>
          <Text style={[styles.label, styles.fail]}>✗ {t.name}</Text>
          <Text style={styles.value}>{t.error}</Text>
        </View>
      ))}
      <StatusBar style="auto" />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 20, paddingTop: 70, gap: 12 },
  title: { fontSize: 20, fontWeight: "700" },
  bar: { height: 6, borderRadius: 3, backgroundColor: "#e5e5ea", overflow: "hidden" },
  fill: { height: 6, backgroundColor: "#34c759" },
  row: { gap: 2 },
  label: { fontWeight: "600", color: "#1c7c3a" },
  fail: { color: "#c62828" },
  value: { fontFamily: "Menlo", fontSize: 12, color: "#333" },
  thumb: { width: 320, height: 180, borderRadius: 8, marginTop: 8 },
});
