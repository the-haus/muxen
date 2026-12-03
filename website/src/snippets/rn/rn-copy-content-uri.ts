import { File, Paths } from "expo-file-system";
import { probe } from "@ffmpeg-bindings/react-native";
declare const pickedUri: string; // a content:// URI from a picker on Android
// ---cut---
// content:// can't be opened by path: copy it into the cache first.
const picked = new File(pickedUri);
const local = new File(Paths.cache, `pick-${Date.now()}.mp4`);
await picked.copy(local);

const info = await probe(local.uri); // file:// URIs and plain paths both work
console.log(info.duration);
local.delete(); // when you're done with it
