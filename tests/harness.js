// Test harness for cottontail's own test suite (not part of the runtime).
//
//   import { test, assert } from "./harness.js";
//   test("adds", () => assert.equal(1 + 1, 2));
//
// Tests run after the module finishes evaluating. Successful files drain the
// event loop naturally so unhandled rejections, late errors and leaked handles
// cannot be hidden by an explicit successful exit. The outer runner bounds
// each file's lifetime. Assertion failures exit with status 1.
import { exit } from "cottontail:process";
const inspect = value => { try { return typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value, (k, v) => typeof v === "bigint" ? `${v}n` : v) ?? String(value); } catch { return String(value); } };
const print = text => console.log(text.replace(/\n$/, ""));

const tests = [];
let scheduled = false;
let only = false;

export function test(name, fn, options = {}) {
  if (options.only) only = true;
  tests.push({ name, fn, ...options });
  if (!scheduled) {
    scheduled = true;
    setTimeout(runAll, 0);
  }
}
test.skip = (name, fn) => test(name, fn, { skip: true });
test.only = (name, fn) => test(name, fn, { only: true });

async function runAll() {
  let passed = 0, failed = 0, skipped = 0;
  const start = performance.now();
  for (const t of tests) {
    if (t.skip || (only && !t.only)) { skipped++; continue; }
    const began = performance.now();
    try {
      await withTimeout(t.fn(), t.timeout ?? 10000, t.name);
      passed++;
      print(`  \x1b[32m✓\x1b[0m ${t.name} \x1b[2m(${(performance.now() - began).toFixed(1)}ms)\x1b[0m\n`);
    } catch (err) {
      failed++;
      print(`  \x1b[31m✗\x1b[0m ${t.name}\n${indent(err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : inspect(err))}\n`);
    }
  }
  const ms = (performance.now() - start).toFixed(0);
  print(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""} (${ms}ms)\n`);
  if (failed) exit(1);
}

const indent = s => String(s).trimEnd().replace(/^/gm, "      ");

function withTimeout(value, ms, name) {
  if (!value || typeof value.then !== "function") return value;
  let timer;
  return Promise.race([
    value,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Test "${name}" timed out after ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

export class AssertionError extends Error {
  constructor(message, { actual, expected } = {}) {
    super(message);
    this.name = "AssertionError";
    this.actual = actual;
    this.expected = expected;
  }
}

function fail(message, actual, expected) {
  throw new AssertionError(message, { actual, expected });
}

export function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof RegExp) return String(a) === String(b);
  if (ArrayBuffer.isView(a)) return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  if (a instanceof Map || a instanceof Set) {
    if (a.size !== b.size) return false;
    if (a instanceof Set) return [...a].every(v => b.has(v));
    return [...a].every(([k, v]) => b.has(k) && deepEqual(v, b.get(k)));
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

export function assert(value, message = "Expected value to be truthy") {
  if (!value) fail(message, value, true);
}
assert.ok = assert;
assert.equal = (actual, expected, message) => {
  if (!Object.is(actual, expected)) fail(message ?? `Expected ${inspect(expected)}, got ${inspect(actual)}`, actual, expected);
};
assert.notEqual = (actual, expected, message) => {
  if (Object.is(actual, expected)) fail(message ?? `Expected value not to be ${inspect(expected)}`, actual, expected);
};
assert.deepEqual = (actual, expected, message) => {
  if (!deepEqual(actual, expected)) fail(message ?? `Expected ${inspect(expected)}\n     got ${inspect(actual)}`, actual, expected);
};
assert.match = (actual, regex, message) => {
  if (!regex.test(String(actual))) fail(message ?? `Expected ${inspect(actual)} to match ${regex}`, actual, regex);
};
function checkError(err, expected) {
  if (expected === undefined) return;
  if (typeof expected === "function" && expected.prototype instanceof Error || expected === Error) {
    if (!(err instanceof expected)) fail(`Expected error of type ${expected.name}, got ${inspect(err)}`);
  } else if (expected instanceof RegExp) {
    if (!expected.test(String(err?.message ?? err))) fail(`Expected error matching ${expected}, got ${inspect(err?.message ?? err)}`);
  } else if (typeof expected === "object") {
    for (const k of Object.keys(expected)) {
      if (!deepEqual(err?.[k], expected[k])) fail(`Expected error.${k} to be ${inspect(expected[k])}, got ${inspect(err?.[k])}`);
    }
  }
}
assert.throws = (fn, expected, message) => {
  try { fn(); } catch (err) { checkError(err, expected); return err; }
  fail(message ?? "Expected function to throw");
};
assert.rejects = async (promiseOrFn, expected, message) => {
  try { await (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn); }
  catch (err) { checkError(err, expected); return err; }
  fail(message ?? "Expected promise to reject");
};
