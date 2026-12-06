import { test, assert } from "./harness.js";
import { run, execPath, stdout } from "cottontail:process";
import { makeTempDir, remove, writeFile, readFile } from "cottontail:fs";
import { join } from "cottontail:path";

test("native byte arguments use actual view ranges", async () => {
  const dir = await makeTempDir();
  try {
    const path = join(dir, "bytes");
    const bytes = new Uint8Array([10, 20, 30, 40]);
    const view = new DataView(bytes.buffer, 1, 2);
    for (const key of ["buffer", "byteOffset", "byteLength"]) {
      Object.defineProperty(view, key, { get() { throw new Error("property should not be consulted"); } });
    }
    await writeFile(path, view);
    assert.deepEqual([...await readFile(path)], [20, 30]);
    await writeFile(path, bytes.subarray(2));
    assert.deepEqual([...await readFile(path)], [30, 40]);
    await writeFile(path, new ArrayBuffer(0));
    assert.equal((await readFile(path)).length, 0);
    await writeFile(path, new DataView(new ArrayBuffer(0)));
    assert.equal((await readFile(path)).length, 0);
    const lookalike = { buffer: bytes.buffer, byteOffset: 0, byteLength: 1 };
    await assert.rejects(() => writeFile(path, lookalike), TypeError);
    assert.throws(() => stdout.write(lookalike), TypeError);
    assert.equal((await readFile(path)).length, 0);
    const moved = new ArrayBuffer(4);
    const movedView = new DataView(moved);
    moved.transfer();
    await assert.rejects(() => writeFile(path, moved), TypeError);
    await assert.rejects(() => writeFile(path, movedView), TypeError);
  } finally {
    await remove(dir, { recursive: true });
  }
});

test("DataView prototype changes do not change native byte arguments", async () => {
  const dir = await makeTempDir();
  const descriptor = Object.getOwnPropertyDescriptor(DataView.prototype, "buffer");
  try {
    const path = join(dir, "bytes");
    const bytes = new Uint8Array([1, 2, 3]);
    Object.defineProperty(DataView.prototype, "buffer", { get() { throw new Error("replacement getter"); }, configurable: true });
    await writeFile(path, new DataView(bytes.buffer, 1, 1));
    assert.deepEqual([...await readFile(path)], [2]);
  } finally {
    Object.defineProperty(DataView.prototype, "buffer", descriptor);
    await remove(dir, { recursive: true });
  }
});

test("unsettled entry modules report failure on natural exit", async () => {
  const result = await run([execPath, "-e", "await new Promise(() => {}); console.log('unreachable');"], { timeout: 2000 });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Module evaluation is pending/);
  const done = await run([execPath, "-e", "await new Promise(resolve => setTimeout(resolve, 5)); console.log('done');"], { timeout: 2000 });
  assert.equal(done.code, 0);
  assert.equal(done.stdout.trim(), "done");
});
