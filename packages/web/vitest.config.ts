import { defineConfig } from "vitest/config";
// Under Node: each file in its own process, one per build (threaded, single-threaded).
export default defineConfig({ test: { include: ["test/*.test.ts"], testTimeout: 120_000, pool: "forks", fileParallelism: false } });
