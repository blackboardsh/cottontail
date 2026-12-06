import { test, assert } from "./harness.js";
import data from "./fixtures/data.json";
import { relative } from "./fixtures/relative";
import { pkg, name, extra } from "./fixtures/app/main.js";
import * as fs from "cottontail:fs";
import { join, toFileURL } from "cottontail:path";
import { platform, run, execPath } from "cottontail:process";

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
  await assert.rejects(import(""), { code: "ERR_MODULE_NOT_FOUND" });
});

test("JSON imports parse data, preserve __proto__, and ignore mutable JSON.parse", async () => {
  const dir = await fs.makeTempDir("ct-json-module-");
  const parse = JSON.parse;
  try {
    const file = join(dir, "data.json");
    await fs.writeFile(file, '{"__proto__":{"inherited":true},"value":"line\\nquote\\\""}');
    JSON.parse = () => { throw new Error("global JSON.parse should not load modules"); };
    const { default: data } = await import(file);
    assert.equal(Object.getPrototypeOf(data), Object.prototype);
    assert.equal(Object.hasOwn(data, "__proto__"), true);
    assert.equal(data.inherited, undefined);
    assert.deepEqual(data.__proto__, { inherited: true });
    assert.equal(data.value, 'line\nquote"');
    assert.equal((await import(file)).default, data);
  } finally {
    JSON.parse = parse;
    await fs.remove(dir, { recursive: true });
  }
});

test("JSON imports reject expressions and malformed JSON without executing it", async () => {
  const dir = await fs.makeTempDir("ct-invalid-json-module-");
  try {
    globalThis.__jsonModuleExecuted = false;
    const expression = join(dir, "expression.json");
    await fs.writeFile(expression, '(()=>{globalThis.__jsonModuleExecuted=true;return 12})()');
    await assert.rejects(import(expression), SyntaxError);
    assert.equal(globalThis.__jsonModuleExecuted, false);
    const entry = await run([execPath, expression]);
    assert.equal(entry.code, 1);
    assert.match(entry.stderr, /SyntaxError/);
    const malformed = join(dir, "malformed.json");
    await fs.writeFile(malformed, '{"trailing":true,}');
    await assert.rejects(import(malformed), SyntaxError);
    const valid = join(dir, "valid.json");
    await fs.writeFile(valid, '{"ok":true}');
    assert.equal((await run([execPath, valid])).code, 0);
  } finally {
    delete globalThis.__jsonModuleExecuted;
    await fs.remove(dir, { recursive: true });
  }
});

test("recursive package entries terminate and fall back to index files", async () => {
  const dir = await fs.makeTempDir("ct-package-cycle-");
  try {
    const self = join(dir, "self");
    await fs.mkdir(self);
    await fs.writeJSON(join(self, "package.json"), { main: "." });
    await fs.writeFile(join(self, "index.js"), "export default 42;");
    assert.equal((await import(self)).default, 42);

    const exportsDir = join(dir, "exports");
    await fs.mkdir(exportsDir);
    await fs.writeJSON(join(exportsDir, "package.json"), { exports: "." });
    await fs.writeFile(join(exportsDir, "index.mjs"), "export default 43;");
    assert.equal((await import(exportsDir)).default, 43);

    for (const [name, main] of [["a", "../b"], ["b", "../a"]]) {
      await fs.mkdir(join(dir, name));
      await fs.writeJSON(join(dir, name, "package.json"), { main });
    }
    await assert.rejects(import(join(dir, "a")), { code: "ERR_MODULE_NOT_FOUND" });
  } finally {
    await fs.remove(dir, { recursive: true });
  }
});

test("file URLs round trip escaped paths through imports and import.meta", async () => {
  const dir = await fs.makeTempDir("ct-file-url-");
  try {
    const file = join(dir, "space #percent% café.js");
    await fs.writeFile(file, "export const url = import.meta.url; export const filename = import.meta.filename;");
    const mod = await import(file);
    const url = platform === "win32" ? mod.url : String(toFileURL(file));
    assert.equal((await import(url)), mod);
    assert.equal((await import(mod.url)), mod);
    assert.ok(mod.url.includes("%20"));
    assert.ok(mod.url.includes("%23"));
    assert.ok(mod.url.includes("%25"));
    assert.ok(mod.url.includes("%C3%A9"));
    if (platform !== "win32") {
      assert.equal((await import(url.replace("file:///", "file://localhost/"))), mod);
      assert.equal(mod.filename, file);
    }
  } finally {
    await fs.remove(dir, { recursive: true });
  }
});

test("file URLs reject invalid escapes, separators, authorities and metadata", async () => {
  const invalid = [
    "file:///tmp/a%00.js", "file:///tmp/a%2f.js", "file:///tmp/a%.js",
    "file:///tmp/a%+A.js", "file:///tmp/a%GG.js", "file:///tmp/a%FF.js",
    "file://user@localhost/tmp/a.js", "file://localhost:80/tmp/a.js",
    "file:///tmp/a.js?query", "file:///tmp/a.js#fragment", "file:relative.js",
  ];
  if (platform !== "win32") invalid.push("file://remote-host/tmp/a.js");
  for (const url of invalid) await assert.rejects(import(url), { code: "ERR_INVALID_FILE_URL" });
});
