// The API model: every exported declaration of the packages, read from their
// TypeScript sources with the compiler's parser. The reference pages render
// from it (so they can't drift from packages/shared/src/types.ts), and
// scripts/check.mjs uses it to prove every export is documented.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

/** The repository root: the nearest folder up with pnpm-workspace.yaml and packages/shared. */
export function repoRoot(from = process.cwd()) {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml")) && existsSync(join(dir, "packages/shared/src/types.ts"))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new Error(`api-model: no repository root above ${from}`);
    dir = up;
  }
}

/** Source files, by the package that exports them. */
export const SOURCES = [
  { pkg: "shared", file: "packages/shared/src/types.ts" },
  { pkg: "shared", file: "packages/shared/src/errors.ts" },
  { pkg: "shared", file: "packages/shared/src/api.ts" },
  { pkg: "shared", file: "packages/shared/src/presets.ts" },
  { pkg: "shared", file: "packages/shared/src/io.ts" },
  { pkg: "shared", file: "packages/shared/src/engine.ts" },
  { pkg: "wasm", file: "packages/wasm/src/index.ts" },
  { pkg: "node", file: "packages/node/src/index.ts" },
  { pkg: "react-native", file: "packages/react-native/src/index.ts" },
];

/**
 * @typedef {{ name: string, optional: boolean, readonly: boolean, type: string, doc: string, defaultValue: string | null, method: boolean }} Member
 * @typedef {{
 *   name: string, kind: "interface" | "type" | "class" | "function" | "const" | "method",
 *   pkg: string, file: string, exported: boolean, doc: string, examples: string[],
 *   members: Member[], extends: string[], typeText: string, signature: string, source: string,
 * }} Decl
 */

function jsDocOf(node, sf) {
  const docs = /** @type {any} */ (node).jsDoc;
  if (!docs || docs.length === 0) return { doc: "", examples: [], tags: {} };
  const last = docs[docs.length - 1];
  let doc = ts.getTextOfJSDocComment(last.comment) ?? "";
  const examples = [];
  /** @type {Record<string, string>} */
  const tags = {};
  for (const tag of last.tags ?? []) {
    const name = tag.tagName.text;
    const text = ts.getTextOfJSDocComment(tag.comment) ?? "";
    if (name === "example") examples.push(text.replace(/^```\w*\n?|```$/g, "").trim());
    else tags[name] = text;
  }
  void sf;
  return { doc: doc.trim(), examples, tags };
}

/** "Default 70." / "Default: `"warning"`." / "(default)" → the default, when short. */
export function defaultFrom(doc, tags = {}) {
  if (tags.default) return tags.default.trim();
  const m = /\bDefault(?:s)?:?\s+([^.;]+?)(?:\.(?:\s|$)|;|$)/.exec(doc);
  if (!m) return null;
  const v = m[1].trim();
  return v.length <= 32 ? v : null;
}

function isExported(node) {
  return !!ts.getCombinedModifierFlags(node) && (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;
}

function memberOf(m, sf) {
  const { doc, tags } = jsDocOf(m, sf);
  const name = m.name ? m.name.getText(sf) : "";
  if (ts.isPropertySignature(m)) {
    // An inline object type (`video: { codec: string; … } | null`): its fields become children.
    const lit = m.type && (ts.isTypeLiteralNode(m.type) ? m.type
      : ts.isUnionTypeNode(m.type) ? m.type.types.find((t) => ts.isTypeLiteralNode(t) && t.members.length > 2) : undefined);
    const type = m.type ? m.type.getText(sf) : "unknown";
    return {
      name,
      optional: !!m.questionToken,
      readonly: !!m.modifiers?.some((x) => x.kind === ts.SyntaxKind.ReadonlyKeyword),
      type: lit ? type.replace(lit.getText(sf), "{ … }") : type,
      doc,
      defaultValue: defaultFrom(doc, tags),
      method: false,
      ...(lit ? { children: lit.members.map((c) => memberOf(c, sf)).filter(Boolean) } : {}),
    };
  }
  if (ts.isMethodSignature(m)) {
    const params = m.parameters.map((p) => p.getText(sf)).join(", ");
    const ret = m.type ? m.type.getText(sf) : "void";
    return { name, optional: !!m.questionToken, readonly: false, type: `(${params}) => ${ret}`, doc, defaultValue: null, method: true };
  }
  if (ts.isPropertyDeclaration(m)) {
    return {
      name,
      optional: !!m.questionToken,
      readonly: !!m.modifiers?.some((x) => x.kind === ts.SyntaxKind.ReadonlyKeyword),
      type: m.type ? m.type.getText(sf) : "unknown",
      doc,
      defaultValue: defaultFrom(doc, tags),
      method: false,
    };
  }
  return null;
}

function functionSignature(node, sf, name) {
  const tps = node.typeParameters ? `<${node.typeParameters.map((t) => t.getText(sf)).join(", ")}>` : "";
  const params = node.parameters.map((p) => p.getText(sf)).join(", ");
  const ret = node.type ? node.type.getText(sf) : "void";
  return `${name}${tps}(${params}): ${ret}`;
}

/** @returns {Map<string, Decl>} */
function parse(root) {
  /** @type {Map<string, Decl>} */
  const decls = new Map();
  /** Destructured `export const { probe, … } = api` names, per package. */
  const add = (/** @type {Decl} */ d) => {
    const key = d.kind === "method" || decls.has(d.name) ? `${d.pkg}:${d.name}` : d.name;
    decls.set(key, d);
  };
  for (const { pkg, file } of SOURCES) {
    const path = join(root, file);
    const text = readFileSync(path, "utf8");
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const base = { pkg, file, members: [], extends: [], typeText: "", signature: "", examples: [], source: "" };
    for (const st of sf.statements) {
      const exported = isExported(st);
      const { doc, examples, tags } = jsDocOf(st, sf);
      void tags;
      if (ts.isInterfaceDeclaration(st)) {
        add({
          ...base, name: st.name.text, kind: "interface", exported, doc, examples,
          extends: (st.heritageClauses ?? []).flatMap((h) => h.types.map((t) => t.getText(sf))),
          members: st.members.map((m) => memberOf(m, sf)).filter(Boolean),
          source: st.getText(sf),
        });
      } else if (ts.isTypeAliasDeclaration(st)) {
        add({ ...base, name: st.name.text, kind: "type", exported, doc, examples, typeText: st.type.getText(sf), source: st.getText(sf) });
      } else if (ts.isClassDeclaration(st) && st.name) {
        add({
          ...base, name: st.name.text, kind: "class", exported, doc, examples,
          extends: (st.heritageClauses ?? []).flatMap((h) => h.types.map((t) => t.getText(sf))),
          members: st.members.map((m) => memberOf(m, sf)).filter(Boolean),
          source: st.getText(sf),
        });
      } else if (ts.isFunctionDeclaration(st) && st.name) {
        add({ ...base, name: st.name.text, kind: "function", exported, doc, examples, signature: functionSignature(st, sf, st.name.text), source: st.getText(sf) });
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isObjectBindingPattern(d.name)) {
            // export const { probe, transcode, … } = api: the Api methods, re-exported.
            for (const el of d.name.elements) {
              add({ ...base, name: el.name.getText(sf), kind: "method", exported, doc: "", examples: [], signature: "", source: "" });
            }
          } else {
            const init = d.initializer;
            /** @type {Member[]} */
            const members = [];
            if (init && ts.isSatisfiesExpression(init) && ts.isObjectLiteralExpression(init.expression)) {
              for (const p of init.expression.properties) {
                const pd = jsDocOf(p, sf);
                members.push({ name: p.name.getText(sf), optional: false, readonly: false, type: p.initializer.getText(sf), doc: pd.doc, defaultValue: null, method: false });
              }
            }
            add({
              ...base, name: d.name.getText(sf), kind: "const", exported, doc, examples, members,
              typeText: d.type ? d.type.getText(sf) : "", source: st.getText(sf),
            });
          }
        }
      }
    }
  }
  // The Api interface's methods, as first-class functions.
  const api = decls.get("Api");
  if (api) {
    for (const m of api.members) {
      if (!m.method) continue;
      const sig = `${m.name}${m.type.replace(/\) => /, "): ").replace(/^\(/, "(")}`;
      decls.set(`fn:${m.name}`, { ...api, name: m.name, kind: "function", exported: true, doc: m.doc, examples: [], members: [], extends: [], signature: sig, typeText: "", source: "" });
    }
  }
  return decls;
}

let cached;
/** @returns {Map<string, Decl>} */
export function apiModel(root = repoRoot()) {
  return (cached ??= parse(root));
}

/** A declaration by name, or a function (`fn:probe`). Throws when missing, so pages can't render stale names. */
export function decl(name, root) {
  const model = apiModel(root);
  const d = model.get(name) ?? model.get(`fn:${name}`);
  if (!d) throw new Error(`api-model: no declaration named "${name}" in the package sources`);
  return d;
}

/**
 * The public names: what each package exports, for the completeness check.
 * Everything exported from the shared sources (index.ts re-exports them),
 * plus each engine's own exports.
 */
export function publicNames(root = repoRoot()) {
  const model = apiModel(root);
  const names = new Set();
  for (const d of model.values()) {
    if (!d.exported) continue;
    if (d.kind === "method") continue; // the Api methods are counted below
    names.add(d.name);
  }
  const api = model.get("Api");
  for (const m of api?.members ?? []) if (m.method) names.add(m.name); // `engine` is a property of the default export
  return [...names].sort();
}
