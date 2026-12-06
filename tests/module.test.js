import { test, assert } from "./harness.js";
import { evaluate } from "cottontail:module";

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
