import type { Api } from "@muxen/react-native";
import { conformance } from "../../../conformance/suite";
import { expect } from "./expect";
import { loadFixtures } from "./fixtures";

export interface TestResult {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
}

/** Runs the shared conformance suite against the React Native engine, one test at a time. */
/**
 * scripts/fixture-server.mjs, if it's running: on this machine for simulators
 * (adb reverse on Android); for a phone, bundle with
 * EXPO_PUBLIC_FIXTURE_SERVER=http://<this Mac's LAN address>:8765/.
 */
export const SERVER = process.env.EXPO_PUBLIC_FIXTURE_SERVER || "http://127.0.0.1:8765/";

async function serverUp(api: Api): Promise<boolean> {
  // Asked through FFmpeg itself: its sockets aren't subject to Android's cleartext policy.
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 3000);
  try {
    await api.probe(SERVER + "sine.mp3", { signal: ac.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

export async function runConformance(api: Api, onResult: (r: TestResult) => void): Promise<TestResult[]> {
  const files = await loadFixtures();
  const http = await serverUp(api);
  console.log(`[muxen] http tests ${http ? "on" : "off (start scripts/fixture-server.mjs)"}`);
  const tests: Array<{ name: string; fn: () => unknown; timeout: number }> = [];
  const path: string[] = [];
  conformance(api, {
    describe(name, fn) {
      path.push(name);
      fn();
      path.pop();
    },
    it(name, fn, timeout = 60_000) {
      tests.push({ name: [...path, name].join(" › "), fn, timeout });
    },
    expect,
    fixture: (name) => {
      const uri = files[name];
      if (!uri) throw new Error(`no fixture ${name}`);
      return uri;
    },
    bytes: async (name) => new Uint8Array(await (await fetch(files[name]!)).arrayBuffer()),
    ...(http ? { url: (name: string) => SERVER + name } : {}),
  });
  const results: TestResult[] = [];
  for (const t of tests) {
    const t0 = Date.now();
    let r: TestResult;
    try {
      await Promise.race([
        Promise.resolve().then(t.fn),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${t.timeout} ms`)), t.timeout)),
      ]);
      r = { name: t.name, ok: true, ms: Date.now() - t0 };
    } catch (e) {
      r = { name: t.name, ok: false, ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) };
    }
    results.push(r);
    onResult(r);
  }
  return results;
}

/** Sends the results to the fixture server (Release builds print no console). Best effort. */
export async function report(body: unknown): Promise<void> {
  try {
    await fetch(SERVER + "__report", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    // no server: the screen shows the results
  }
}
