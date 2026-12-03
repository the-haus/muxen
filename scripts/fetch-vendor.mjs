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

// Mirrors (SourceForge especially) time out now and then: try a few times.
async function retry(what, fn, tries = 4) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (i === tries) throw e;
      const wait = 5 * 2 ** i;
      console.log(`  ${what}: ${e.message}; retrying in ${wait}s (${i}/${tries - 1})`);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
}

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
    await retry(name, () => {
      rmSync(dir, { recursive: true, force: true });
      execFileSync("git", ["clone", "-q", "--depth", "1", "--branch", s.tag, s.git, dir], { stdio: "inherit" });
    });
    const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (head !== s.commit) throw new Error(`${name}: tag ${s.tag} is ${head}, pinned ${s.commit}`);
  } else if (s.tarball) {
    if (existsSync(join(dir, ".sha256")) && readFileSync(join(dir, ".sha256"), "utf8") === s.sha256) { console.log(`✓ ${name}`); continue; }
    console.log(`↓ ${name}`);
    const buf = await retry(name, async () => {
      const res = await fetch(s.tarball, { signal: AbortSignal.timeout(5 * 60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    });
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
