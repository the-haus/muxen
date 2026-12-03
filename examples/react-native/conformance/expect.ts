/** The few Jest-style matchers the conformance suite uses, for running it on a device. */

function show(v: unknown): string {
  try {
    return typeof v === "string" ? JSON.stringify(v) : v instanceof Uint8Array ? `Uint8Array(${v.length})` : JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => equal((a as any)[k], (b as any)[k]));
}

export function expect(actual: any, message?: string) {
  const check = (ok: boolean, what: string) => {
    if (!ok) throw new Error(`${message ? message + ": " : ""}expected ${show(actual)} ${what}`);
  };
  return {
    toBe: (e: unknown) => check(Object.is(actual, e), `to be ${show(e)}`),
    toEqual: (e: unknown) => check(equal(actual, e), `to equal ${show(e)}`),
    toBeCloseTo: (e: number, digits = 2) => check(Math.abs(actual - e) < 10 ** -digits / 2, `to be close to ${e} (${digits} digits)`),
    toBeGreaterThan: (e: number) => check(actual > e, `> ${e}`),
    toBeGreaterThanOrEqual: (e: number) => check(actual >= e, `>= ${e}`),
    toBeLessThan: (e: number) => check(actual < e, `< ${e}`),
    toBeLessThanOrEqual: (e: number) => check(actual <= e, `<= ${e}`),
    toBeNull: () => check(actual === null, "to be null"),
    toBeUndefined: () => check(actual === undefined, "to be undefined"),
    toBeInstanceOf: (c: Function) => check(actual instanceof c, `to be an instance of ${c.name}`),
    toContain: (e: unknown) => check(actual != null && actual.includes(e), `to contain ${show(e)}`),
    toHaveLength: (n: number) => check(actual?.length === n, `to have length ${n}`),
    toMatch: (r: RegExp | string) => check(typeof actual === "string" && (typeof r === "string" ? actual.includes(r) : r.test(actual)), `to match ${r}`),
  };
}
