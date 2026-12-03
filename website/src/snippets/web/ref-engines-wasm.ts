import { configure, preload, terminate } from "@ffmpeg-bindings/wasm";
// ---cut---
// Before the first job: where the modules are served from, and how many workers.
configure({
  wasmBase: "https://cdn.example.com/ffmpeg-bindings/0.1.0/",
  maxWorkers: 2,      // single-threaded build: jobs that may run at once
  threadsPerJob: 4,   // threaded build
});

// Compile and start the worker now, while the user picks a file.
void preload();

// Later, to give the memory back: every worker stops; the next job starts a fresh one.
terminate();
