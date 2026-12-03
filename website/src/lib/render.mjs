// Turning the API model into HTML: TSDoc text (a small Markdown subset) and
// type expressions with every known type name linked to its reference entry.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./api-model.mjs";

export function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Where each documented name lives: name → "reference/<page>/#<anchor>", from the reference MDX. */
let registry;
export function anchorOf(name) {
  return name.toLowerCase().replace(/[^a-z0-9_-]/g, "");
}
export function referenceRegistry(root = repoRoot()) {
  if (registry) return registry;
  registry = new Map();
  const dir = join(root, "website/src/content/docs/reference");
  for (const f of readdirSync(dir).filter((f) => /\.mdx?$/.test(f))) {
    const page = f.replace(/\.mdx?$/, "");
    const slug = page === "index" ? "reference/" : `reference/${page}/`;
    const text = readFileSync(join(dir, f), "utf8");
    for (const m of text.matchAll(/<(?:TypeTable|ApiFn)\s+name="([^"]+)"/g)) {
      const name = m[1].replace(/^[a-z-]+:/, "");
      if (!registry.has(name)) registry.set(name, `${slug}#${anchorOf(name)}`);
    }
  }
  return registry;
}

/** A type expression as HTML, known names linked. */
export function linkTypes(text, base = "/", self) {
  const reg = referenceRegistry();
  return escapeHtml(text).replace(/\b[A-Z][A-Za-z0-9]*\b/g, (id) => {
    const to = reg.get(id);
    if (!to || id === self) return id;
    return `<a href="${base}${to}">${id}</a>`;
  });
}

function inline(s, base) {
  const reg = referenceRegistry();
  const parts = s.split(/(`[^`]+`)/g);
  return parts
    .map((p) => {
      if (p.startsWith("`") && p.endsWith("`") && p.length > 1) {
        const code = p.slice(1, -1);
        const to = reg.get(code);
        return to ? `<a href="${base}${to}"><code>${escapeHtml(code)}</code></a>` : `<code>${escapeHtml(code)}</code>`;
      }
      return escapeHtml(p)
        .replace(/\{@link\s+([A-Za-z0-9_.]+)(?:\s*\|\s*([^}]+))?\}/g, (_, name, label) => {
          const to = reg.get(name);
          const text = `<code>${label ?? name}</code>`;
          return to ? `<a href="${base}${to}">${text}</a>` : text;
        })
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2">$1</a>');
    })
    .join("");
}

/** TSDoc text as HTML: paragraphs, "- " lists and ``` fences. */
export function docHtml(text, base = "/") {
  if (!text) return "";
  const out = [];
  const lines = text.split("\n");
  let para = [];
  let list = null;
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(" "), base)}</p>`);
    para = [];
    if (list) out.push(`<ul>${list.map((li) => `<li>${inline(li, base)}</li>`).join("")}</ul>`);
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (t.startsWith("```")) {
      flush();
      const code = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith("```"); i++) code.push(lines[i]);
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (!t) { flush(); continue; }
    if (t.startsWith("- ")) {
      if (para.length) { out.push(`<p>${inline(para.join(" "), base)}</p>`); para = []; }
      (list ??= []).push(t.slice(2));
      continue;
    }
    if (list && /^\s+/.test(line)) { list[list.length - 1] += " " + t; continue; }
    if (list) { out.push(`<ul>${list.map((li) => `<li>${inline(li, base)}</li>`).join("")}</ul>`); list = null; }
    para.push(t);
  }
  flush();
  return out.join("");
}
