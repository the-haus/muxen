import { probe, transcode } from "@muxen/react-native";
declare const pickedUri: string; // a content:// URI from a picker on Android
declare const outPath: string;
// ---cut---
// Read through the ContentResolver: nothing is copied.
const info = await probe(pickedUri);
console.log(info.duration);

await transcode(pickedUri, { output: outPath, video: { codec: "h264", maxSize: 1080 } });
