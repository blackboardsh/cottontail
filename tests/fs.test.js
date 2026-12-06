import { test, assert } from "./harness.js";
import * as fs from "cottontail:fs";
import { join } from "cottontail:path";
import { run, execPath } from "cottontail:process";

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

test("concurrent append retains every record", async () => {
  const file = join(dir, "concurrent.txt");
  const records = Array.from({ length: 100 }, (_, i) => `${String(i).padStart(3, "0")}:${"x".repeat(1000)}\n`);
  await Promise.all(records.map(record => fs.appendFile(file, record)));
  const actual = (await fs.readText(file)).trimEnd().split("\n").sort();
  assert.deepEqual(actual, records.map(record => record.trimEnd()).sort());
  fs.appendFileSync(file, "last\n");
  assert.ok((await fs.readText(file)).endsWith("last\n"));
});

test("append coordinates across processes", async () => {
  const file = join(dir, "processes.txt");
  const programs = Array.from({ length: 4 }, (_, worker) => `
    import { appendFile } from "cottontail:fs";
    await Promise.all(Array.from({ length: 40 }, (_, i) =>
      appendFile(${JSON.stringify(file)}, ${JSON.stringify(`${worker}:`)} + i + "\\n")));
  `);
  const results = await Promise.all(programs.map(program => run([execPath, "-e", program])));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const expected = programs.flatMap((_, worker) => Array.from({ length: 40 }, (_, i) => `${worker}:${i}`)).sort();
  assert.deepEqual((await fs.readText(file)).trimEnd().split("\n").sort(), expected);
});

test("cleanup", async () => {
  await fs.remove(dir, { recursive: true });
  assert.equal(await fs.exists(dir), false);
});
