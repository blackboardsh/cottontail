import { test, assert } from "./harness.js";
import data from "./fixtures/data.json";
import { relative } from "./fixtures/relative";
import { pkg, name, extra } from "./fixtures/app/main.js";

test("relative, json and package imports", () => {
  assert.deepEqual(data, { value: [1, 2, 3] });
  assert.equal(relative, "ok");
  assert.equal(pkg, 42);
  assert.equal(name, "esm-pkg");
  assert.equal(extra, true);
});

test("import.meta", () => {
  assert.ok(import.meta.filename.endsWith("modules.test.js"));
  assert.ok(import.meta.url.startsWith("file://"));
  assert.equal(import.meta.main, true);
});

test("dynamic import and errors", async () => {
  const m = await import("cottontail:path");
  assert.equal(typeof m.join, "function");
  await assert.rejects(import("./missing.js"), /Cannot find module/);
  await assert.rejects(import("node:fs"), /Node.js built-in/);
  await assert.rejects(import("cottontail:internal"), /internal/);
  await assert.rejects(import("cottontail:_fetch"), /internal/);
});
