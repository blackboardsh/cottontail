import { test, assert } from "./harness.js";
import * as fs from "cottontail:fs";
import { join } from "cottontail:path";

const dir = await fs.makeTempDir("ct-fs-");

test("write/read text and bytes", async () => {
  const file = join(dir, "a.txt");
  await fs.writeFile(file, "hello");
  await fs.appendFile(file, " world");
  assert.equal(await fs.readText(file), "hello world");
  const bytes = await fs.readFile(file);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.length, 11);
  await fs.writeFile(file, new Uint8Array([1, 2, 3]));
  assert.deepEqual(fs.readFileSync(file), new Uint8Array([1, 2, 3]));
});

test("mkdir, readDir, stat, exists", async () => {
  await fs.mkdir(join(dir, "x/y/z"), { recursive: true });
  await fs.writeJSON(join(dir, "x/data.json"), { ok: true });
  const entries = (await fs.readDir(join(dir, "x"))).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(entries, [{ name: "data.json", type: "file" }, { name: "y", type: "directory" }]);
  const st = await fs.stat(join(dir, "x/data.json"));
  assert.ok(st.isFile());
  assert.ok(st.size > 0);
  assert.ok(st.mtimeMs > 0);
  assert.equal(await fs.exists(join(dir, "nope")), false);
  assert.equal(fs.existsSync(join(dir, "x")), true);
  assert.deepEqual(await fs.readJSON(join(dir, "x/data.json")), { ok: true });
});

test("rename, copy, remove", async () => {
  const a = join(dir, "r1.txt"), b = join(dir, "r2.txt"), c = join(dir, "r3.txt");
  fs.writeFileSync(a, "r");
  await fs.rename(a, b);
  await fs.copyFile(b, c);
  assert.equal(await fs.readText(c), "r");
  await fs.remove(b);
  assert.equal(await fs.exists(b), false);
  await assert.rejects(fs.readText(b), { code: "FileNotFound" });
});

test("errors carry a code", () => {
  const err = assert.throws(() => fs.readTextSync(join(dir, "missing")));
  assert.equal(err.code, "FileNotFound");
});

test("cleanup", async () => {
  await fs.remove(dir, { recursive: true });
  assert.equal(await fs.exists(dir), false);
});
