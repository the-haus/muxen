import { defineConfig } from "vitest/config";
// Each file in its own process: one runs the threaded module, one the single-threaded.
export default defineConfig({ test: { testTimeout: 120_000, pool: "forks", fileParallelism: false } });
