import { test, assert } from "./harness.js";

const collect = async stream => { const out = []; for await (const x of stream) out.push(x); return out; };

test("ReadableStream basics", async () => {
  const rs = new ReadableStream({
    start(c) { c.enqueue("a"); c.enqueue("b"); c.close(); },
  });
  assert.equal(rs.locked, false);
  const reader = rs.getReader();
  assert.equal(rs.locked, true);
  assert.deepEqual(await reader.read(), { value: "a", done: false });
  assert.deepEqual(await reader.read(), { value: "b", done: false });
  assert.deepEqual(await reader.read(), { value: undefined, done: true });
  await reader.closed;
  reader.releaseLock();
  assert.equal(rs.locked, false);
});

test("pull-based sources and backpressure", async () => {
  let pulls = 0;
  const rs = new ReadableStream({
    pull(c) { pulls++; if (pulls > 3) c.close(); else c.enqueue(pulls); },
  }, { highWaterMark: 0 });
  await null;
  assert.equal(pulls, 0, "highWaterMark 0 does not pull before a read");
  assert.deepEqual(await collect(rs), [1, 2, 3]);
});

test("errors and cancel", async () => {
  const err = new Error("boom");
  const rs = new ReadableStream({ pull(c) { c.error(err); } });
  await assert.rejects(rs.getReader().read(), /boom/);

  let reason;
  const cancelable = new ReadableStream({ pull(c) { c.enqueue(1); }, cancel(r) { reason = r; } });
  for await (const _ of cancelable) break;
  assert.equal(reason, undefined);
  assert.equal(cancelable.locked, false);

  const thrower = new ReadableStream({ start() { throw new Error("start failed"); } });
  await assert.rejects(collect(thrower), /start failed/);
});

test("ReadableStream.from, tee", async () => {
  async function* gen() { yield 1; yield 2; }
  assert.deepEqual(await collect(ReadableStream.from(gen())), [1, 2]);
  const [a, b] = ReadableStream.from(["x", "y"]).tee();
  assert.deepEqual(await Promise.all([collect(a), collect(b)]), [["x", "y"], ["x", "y"]]);
});

test("WritableStream, TransformStream, pipeThrough/pipeTo", async () => {
  const written = [];
  let closed = false;
  const ws = new WritableStream({
    async write(chunk) { await new Promise(r => setTimeout(r, 1)); written.push(chunk); },
    close() { closed = true; },
  });
  const upper = new TransformStream({
    transform(chunk, c) { c.enqueue(chunk.toUpperCase()); },
    flush(c) { c.enqueue("!"); },
  });
  await ReadableStream.from(["a", "b"]).pipeThrough(upper).pipeTo(ws);
  assert.deepEqual(written, ["A", "B", "!"]);
  assert.ok(closed);

  const writer = new WritableStream({ write() { throw new Error("sink failed"); } }).getWriter();
  await assert.rejects(writer.write("x"), /sink failed/);
  await assert.rejects(writer.closed, /sink failed/);
});

test("text encoder/decoder streams", async () => {
  const bytes = new TextEncoder().encode("héllo wörld");
  const split = ReadableStream.from([bytes.slice(0, 2), bytes.slice(2, 9), bytes.slice(9)]);
  const text = (await collect(split.pipeThrough(new TextDecoderStream()))).join("");
  assert.equal(text, "héllo wörld");
  const encoded = await collect(ReadableStream.from(["ab", "c"]).pipeThrough(new TextEncoderStream()));
  assert.deepEqual(encoded.map(b => [...b]), [[97, 98], [99]]);
});

test("Response and Request bodies are streams", async () => {
  const res = new Response("streamed");
  assert.ok(res.body instanceof ReadableStream);
  const chunks = await collect(res.body);
  assert.equal(new TextDecoder().decode(chunks[0]), "streamed");
  assert.equal(res.bodyUsed, true);
  await assert.rejects(res.text(), /consumed/);

  const fromStream = new Response(ReadableStream.from([new TextEncoder().encode("a"), new TextEncoder().encode("b")]));
  const copy = fromStream.clone();
  assert.equal(await fromStream.text(), "ab");
  assert.equal(await copy.text(), "ab");
  assert.equal(new Response(null).body, null);
});

test("subprocess stdio are streams", async () => {
  const { spawn } = await import("cottontail:process");
  const child = spawn(["cat"], { stdin: "pipe" });
  assert.ok(child.stdout instanceof ReadableStream);
  assert.ok(child.stdin instanceof WritableStream);
  await ReadableStream.from(["one\n", "two\n"]).pipeTo(child.stdin);
  const out = (await collect(child.stdout.pipeThrough(new TextDecoderStream()))).join("");
  assert.equal(out, "one\ntwo\n");
  assert.equal((await child.exited).code, 0);
});
