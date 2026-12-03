/**
 * Loads the compiled addon: the prebuilt package for this platform
 * (@muxen/node-<platform>-<arch>), or a local build.
 */
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeAddon {
  run(task: string, inputs: unknown[], output: unknown, options: string, job: object): [Promise<{ json: string; data?: Uint8Array }>, () => void];
  open(kind: string, input: unknown, options: string, job: object): [Promise<{
    info: string;
    next(): Promise<null | Record<string, unknown>>;
    close(): Promise<void>;
  }>, () => void];
  capabilities(): string;
  version(): string;
}

function platformId(): string {
  const { platform, arch } = process;
  if (platform === "linux") {
    const report = (process.report?.getReport?.() ?? {}) as { header?: { glibcVersionRuntime?: string } };
    const musl = !report.header?.glibcVersionRuntime;
    return `linux-${arch}${musl ? "-musl" : ""}`;
  }
  return `${platform === "win32" ? "win32" : platform}-${arch}`;
}

let cached: NativeAddon | undefined;

/**
 * The addon path to use instead of the prebuilt one: MUXEN_ADDON, or the
 * name from before the rename, FFMPEG_BINDINGS_ADDON (warned about once).
 */
function addonOverride(): string | undefined {
  if (process.env.MUXEN_ADDON) return process.env.MUXEN_ADDON;
  const old = process.env.FFMPEG_BINDINGS_ADDON;
  if (old) {
    process.emitWarning("FFMPEG_BINDINGS_ADDON is deprecated: set MUXEN_ADDON instead.", {
      type: "DeprecationWarning",
      code: "MUXEN_DEP_ADDON_ENV",
    });
  }
  return old || undefined;
}

export function loadAddon(): NativeAddon {
  if (cached) return cached;
  // Both builds: CommonJS has __filename, ESM has import.meta.url.
  const self = typeof __filename !== "undefined" ? __filename : fileURLToPath(import.meta.url);
  const require = createRequire(self);
  const here = dirname(self);
  const id = platformId();
  const errors: string[] = [];
  const override = addonOverride();
  const candidates = [
    ...(override ? [override] : []),
    `@muxen/node-${id}`,
    join(here, "..", "build", "Release", "ffb_node.node"),
    join(here, "..", "..", "build", "Release", "ffb_node.node"),
  ];
  for (const c of candidates) {
    try {
      if (c.endsWith(".node") && !existsSync(c)) continue;
      cached = require(c) as NativeAddon;
      return cached;
    } catch (e) {
      errors.push(`${c}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  throw new Error(
    `@muxen/node has no binary for ${id}. Install the optional dependency @muxen/node-${id} ` +
      `(check that optional dependencies aren't disabled), or build from source with \`pnpm build:native\`.\n` +
      errors.join("\n"),
  );
}
