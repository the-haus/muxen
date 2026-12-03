#!/usr/bin/env node
// Fetches the pinned library sources in build/sources.json into vendor/.
// Idempotent: a library already at its pinned commit is left alone.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const sources = JSON.parse(readFileSync(join(root, "build/sources.json"), "utf8"));
const only = process.argv.slice(2);
mkdirSync(join(root, "vendor"), { recursive: true });

for (const [name, s] of Object.entries(sources)) {
  if (only.length && !only.includes(name)) continue;
  const dir = join(root, "vendor", name);
  if (s.git) {
    if (existsSync(join(dir, ".git"))) {
      const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      if (head === s.commit) { console.log(`✓ ${name} ${s.tag}`); continue; }
      rmSync(dir, { recursive: true, force: true });
    }
    console.log(`↓ ${name} ${s.tag}`);
    execFileSync("git", ["clone", "-q", "--depth", "1", "--branch", s.tag, s.git, dir], { stdio: "inherit" });
    const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (head !== s.commit) throw new Error(`${name}: tag ${s.tag} is ${head}, pinned ${s.commit}`);
  } else if (s.tarball) {
    if (existsSync(join(dir, ".sha256")) && readFileSync(join(dir, ".sha256"), "utf8") === s.sha256) { console.log(`✓ ${name}`); continue; }
    console.log(`↓ ${name}`);
    const res = await fetch(s.tarball);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const sum = createHash("sha256").update(buf).digest("hex");
    if (sum !== s.sha256) throw new Error(`${name}: sha256 ${sum}, pinned ${s.sha256}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const tgz = join(root, "vendor", `${name}.tgz`);
    writeFileSync(tgz, buf);
    execFileSync("tar", ["xzf", tgz, "-C", dir, "--strip-components", "1"]);
    rmSync(tgz);
    writeFileSync(join(dir, ".sha256"), s.sha256);
  }
}
