// Copies the built addon into its platform package (npm/<platform>-<arch>[-musl]),
// stripped, ready for `npm publish` from that folder.
import { copyFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const musl = process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime;
const id = `${process.platform}-${process.arch}${musl ? "-musl" : ""}`;
const from = join(root, "build/Release/ffb_node.node");
const dir = join(root, "npm", id);
if (!existsSync(from)) throw new Error("build the addon first: pnpm build:native");
if (!existsSync(dir)) throw new Error(`no platform package for ${id}`);
const to = join(dir, "ffb_node.node");
copyFileSync(from, to);
if (process.platform === "darwin") execFileSync("strip", ["-x", to]);
else if (process.platform === "linux") execFileSync("strip", ["--strip-unneeded", to]);
console.log(`staged ${to}`);
