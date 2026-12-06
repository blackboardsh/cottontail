import { test, assert } from "./harness.js";
import { evaluate } from "cottontail:module";
import { execPath, run } from "cottontail:process";
import { makeTempDir, writeFile, remove } from "cottontail:fs";
import { join, toFileURL } from "cottontail:path";

test("evaluate in-memory module", async () => {
  const mod = await evaluate(`
    import { join } from "cottontail:path";
    export const value = join("a", "b");
    export default async function (x) { await null; return x * 2; }
    export const meta = import.meta.url;
  `, { name: "workflow:test" });
  assert.equal(mod.value, "a/b");
  assert.equal(await mod.default(21), 42);
  assert.equal(mod.meta, "workflow:test");
});

test("same name twice gets a unique module", async () => {
  const a = await evaluate("export const n = 1", { name: "workflow:dup" });
  const b = await evaluate("export const n = 2", { name: "workflow:dup" });
  assert.equal(a.n + b.n, 3);
});

test("errors: syntax, top-level throw, relative import", async () => {
  await assert.rejects(evaluate("export const = 1"), SyntaxError);
  await assert.rejects(evaluate("throw new Error('top-level')"), /top-level/);
  await assert.rejects(evaluate("import './x.js'", { name: "workflow:rel" }), /relative imports need a file/);
});

test("stack traces name the virtual module", async () => {
  const mod = await evaluate("export function boom() { throw new Error('x') }", { name: "workflow:stack" });
  const err = assert.throws(() => mod.boom());
  assert.match(err.stack, /workflow:stack/);
});

test("generated evaluation names do not collide with explicit suffixes", async () => {
  const source = "export const name = import.meta.url";
  const modules = [];
  for (let i = 1; i <= 10; i++) {
    modules.push(await evaluate(source, { name: `workflow:collision#${i}` }));
  }
  modules.push(await evaluate(source, { name: "workflow:collision" }));
  modules.push(await evaluate(source, { name: "workflow:collision" }));
  const names = modules.map(mod => mod.name);
  assert.equal(new Set(names).size, modules.length);
});

test("evaluated modules cannot impersonate builtins or file modules", async () => {
  await assert.rejects(evaluate("export default 1", { name: "cottontail:internal" }), TypeError);
  await assert.rejects(evaluate("export default 1", { name: import.meta.filename }), TypeError);
});

test("caught module failures exit naturally without duplicate rejections", async () => {
  for (const source of [
    "throw new Error('caught module failure')",
    "await null; throw new Error('caught module failure')",
  ]) {
    const result = await run([execPath, "-e", `
      import { evaluate } from "cottontail:module";
      try { await evaluate(${JSON.stringify(source)}); }
      catch (error) { console.log(error.message); }
    `], { timeout: 2000 });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "caught module failure");
    assert.equal(result.stderr, "");
  }
});

test("unhandled user promises remain visible alongside a caught module failure", async () => {
  const source = "const error = new Error('user rejection'); Promise.reject(error); throw error;";
  const result = await run([execPath, "-e", `
    import { evaluate } from "cottontail:module";
    try { await evaluate(${JSON.stringify(source)}); } catch {}
  `], { timeout: 2000 });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Uncaught \(in promise\) Error: user rejection/);
});

test("dynamic module failures are handled only when the caller catches them", async () => {
  const dir = await makeTempDir("cottontail-module-rejection-");
  try {
    const path = join(dir, "throws.js");
    await writeFile(path, "throw new Error('dynamic module failure');");
    const url = JSON.stringify(toFileURL(path).href);
    const caught = await run([execPath, "-e", `
      try { await import(${url}); }
      catch (error) { console.log(error.message); }
    `], { timeout: 2000 });
    assert.equal(caught.code, 0, caught.stderr);
    assert.equal(caught.stdout.trim(), "dynamic module failure");
    assert.equal(caught.stderr, "");
    const uncaught = await run([execPath, "-e", `await import(${url});`], { timeout: 2000 });
    assert.equal(uncaught.code, 1);
    assert.match(uncaught.stderr, /Uncaught \(in promise\) Error: dynamic module failure/);
  } finally {
    await remove(dir, { recursive: true });
  }
});
