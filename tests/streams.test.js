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

test("TransformStream bounds upstream reads until its output is consumed", async () => {
  let pulls = 0;
  const source = new ReadableStream({
    pull(c) { if (++pulls > 1000) c.close(); else c.enqueue(pulls); },
  }, { highWaterMark: 0 });
  const output = source.pipeThrough(new TransformStream());
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(pulls, 1, "the pending transform write must stop upstream reads");
  const values = await collect(output);
  assert.equal(values.length, 1000);
  assert.equal(values[999], 1000);
});

test("TransformStream propagates start, transform and flush failures to both sides", async () => {
  for (const stage of ["start", "transform", "flush"]) {
    const failure = new Error(`${stage} failed`);
    const transform = new TransformStream({ [stage]() { throw failure; } });
    const reader = transform.readable.getReader();
    const writer = transform.writable.getWriter();
    const read = assert.rejects(reader.read(), new RegExp(`${stage} failed`));
    const closed = assert.rejects(writer.closed, new RegExp(`${stage} failed`));
    if (stage === "flush") await assert.rejects(writer.close(), /flush failed/);
    else await assert.rejects(writer.write(1), new RegExp(`${stage} failed`));
    await Promise.all([read, closed]);
  }
  const broken = ReadableStream.from([1]).pipeThrough(new TransformStream({
    transform() { throw new Error("pipeline failed"); },
  }));
  await assert.rejects(broken.getReader().read(), /pipeline failed/);
});

test("canceling transform output releases a write blocked by backpressure", async () => {
  const transform = new TransformStream();
  const writer = transform.writable.getWriter();
  const failedWrite = assert.rejects(writer.write("waiting"), /consumer stopped/);
  await transform.readable.cancel(new Error("consumer stopped"));
  await failedWrite;
  await assert.rejects(writer.closed, /consumer stopped/);
});

test("canceling transform output cancels a stalled upstream read and releases pipe locks", async () => {
  let startedPull, canceled;
  const pulling = new Promise(resolve => { startedPull = resolve; });
  const source = new ReadableStream({
    pull() { startedPull(); return new Promise(() => {}); },
    cancel(reason) { canceled = reason; },
  }, { highWaterMark: 0 });
  const transform = new TransformStream();
  const reader = source.pipeThrough(transform).getReader();
  const reading = reader.read();
  await pulling;
  const reason = new Error("downstream canceled");
  await reader.cancel(reason);
  assert.equal((await reading).done, true);
  // pipeThrough exposes only the output stream, so allow its upstream pipe to
  // finish cancellation and release both locks before inspecting them.
  await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(canceled, reason);
  assert.equal(source.locked, false);
  assert.equal(transform.writable.locked, false);
});

test("destination errors respect preventCancel and release a stalled source", async () => {
  let sourceController, sinkController, startedPull, canceled = false;
  const pulling = new Promise(resolve => { startedPull = resolve; });
  const source = new ReadableStream({
    start(c) { sourceController = c; },
    pull() { startedPull(); return new Promise(() => {}); },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  const sink = new WritableStream({ start(c) { sinkController = c; } });
  const failed = assert.rejects(source.pipeTo(sink, { preventCancel: true }), /destination failed/);
  await pulling;
  sinkController.error(new Error("destination failed"));
  await failed;
  assert.equal(canceled, false);
  assert.equal(source.locked, false);
  assert.equal(sink.locked, false);
  sourceController.enqueue("preserved");
  sourceController.close();
  assert.deepEqual(await collect(source), ["preserved"]);
});

test("normal pipe completion honors preventClose and an already closed destination rejects", async () => {
  const values = [];
  const sink = new WritableStream({ write(value) { values.push(value); } });
  await ReadableStream.from([1]).pipeTo(sink, { preventClose: true });
  const writer = sink.getWriter();
  await writer.write(2);
  await writer.close();
  writer.releaseLock();
  assert.deepEqual(values, [1, 2]);
  for (const preventClose of [false, true]) {
    const ended = new ReadableStream({ start(c) { c.close(); } });
    await ended.pipeTo(sink, { preventClose });
  }

  let canceled = false;
  const source = new ReadableStream({ cancel() { canceled = true; } }, { highWaterMark: 0 });
  await assert.rejects(source.pipeTo(sink), /Destination closed/);
  assert.equal(canceled, true);
  assert.equal(source.locked, false);
  assert.equal(sink.locked, false);
});

test("destination errors interrupt a pending close operation", async () => {
  let controller, startedClose;
  const closing = new Promise(resolve => { startedClose = resolve; });
  const sink = new WritableStream({
    start(c) { controller = c; },
    close() { startedClose(); return new Promise(() => {}); },
  });
  const source = ReadableStream.from([]);
  const failed = assert.rejects(source.pipeTo(sink), /close interrupted/);
  await closing;
  controller.error(new Error("close interrupted"));
  await failed;
  assert.equal(source.locked, false);
  assert.equal(sink.locked, false);
});

test("canceling a stalled fetch decoder pipeline allows natural process exit", async () => {
  const { startServer } = await import("./servers.js");
  const { run, execPath } = await import("cottontail:process");
  const server = await startServer("http-stall");
  try {
    const result = await run([execPath, "-e", `
      const response = await fetch("http://127.0.0.1:${server.port}/body");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      setTimeout(() => reader.cancel(), 80);
      if (!(await reader.read()).done) throw new Error("expected canceled pipeline");
      console.log("pipeline canceled");
    `], { timeout: 2000 });
    assert.equal(result.code, 0, result.stderr || "process did not exit after pipeline cancellation");
    assert.equal(result.stdout.trim(), "pipeline canceled");
  } finally {
    server.stop();
  }
});

test("terminating a transform preserves output already enqueued", async () => {
  const transform = new TransformStream({
    transform(value, controller) {
      controller.enqueue(value);
      controller.enqueue("last");
      controller.terminate();
    },
  });
  const output = collect(transform.readable);
  const writer = transform.writable.getWriter();
  await assert.rejects(writer.write("first"), /terminated/);
  assert.deepEqual(await output, ["first", "last"]);
  await assert.rejects(writer.closed, /terminated/);
});

test("writer.closed waits for closing and rejects on failure or release", async () => {
  let finishClose;
  const writer = new WritableStream({
    close() { return new Promise(resolve => { finishClose = resolve; }); },
  }).getWriter();
  let closed = false;
  const whenClosed = writer.closed;
  whenClosed.then(() => { closed = true; });
  await writer.write("first");
  await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(closed, false);
  const closing = writer.close();
  await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(closed, false, "the underlying close must finish first");
  finishClose();
  await Promise.all([closing, whenClosed]);
  assert.equal(closed, true);

  const released = new WritableStream().getWriter();
  const rejected = assert.rejects(released.closed, /released/);
  released.releaseLock();
  await rejected;

  let finishWrite;
  const busy = new WritableStream({ write() { return new Promise(resolve => { finishWrite = resolve; }); } }).getWriter();
  const writing = busy.write("pending");
  const readyRejected = assert.rejects(busy.ready, /released/);
  await new Promise(resolve => setTimeout(resolve, 1));
  busy.releaseLock();
  await readyRejected;
  finishWrite();
  await writing;

  const broken = new WritableStream({ close() { throw new Error("close failed"); } }).getWriter();
  const failedClose = assert.rejects(broken.closed, /close failed/);
  await assert.rejects(broken.close(), /close failed/);
  await failedClose;
  await assert.rejects(broken.write("late"), /close failed/);
});

test("aborting pipeTo honors preventCancel while a read is pending", async () => {
  let controller, canceled = false, aborted;
  const source = new ReadableStream({
    start(c) { controller = c; },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  const sink = new WritableStream({ abort(reason) { aborted = reason; } });
  const signal = new AbortController();
  const reason = new Error("pipe stopped");
  const rejected = assert.rejects(source.pipeTo(sink, { signal: signal.signal, preventCancel: true }), /pipe stopped/);
  await Promise.resolve();
  signal.abort(reason);
  await rejected;
  assert.equal(canceled, false);
  assert.equal(aborted, reason);
  assert.equal(source.locked, false);
  assert.equal(sink.locked, false);
  controller.enqueue("still readable");
  controller.close();
  assert.deepEqual(await collect(source), ["still readable"]);
});

test("aborting pipeTo honors preventAbort while a write is pending", async () => {
  let releaseWrite, startedWrite, sinkAborted = false, sourceCanceled = false;
  const writing = new Promise(resolve => { startedWrite = resolve; });
  const source = new ReadableStream({
    pull(c) { c.enqueue("one"); },
    cancel() { sourceCanceled = true; },
  }, { highWaterMark: 0 });
  const sink = new WritableStream({
    write() {
      const pending = new Promise(resolve => { releaseWrite = resolve; });
      startedWrite();
      return pending;
    },
    abort() { sinkAborted = true; },
  });
  const abort = new AbortController();
  const rejected = assert.rejects(source.pipeTo(sink, { signal: abort.signal, preventAbort: true }), /stopped/);
  await writing;
  abort.abort(new Error("stopped"));
  await rejected;
  assert.equal(sourceCanceled, true);
  assert.equal(sinkAborted, false);
  releaseWrite();
  await sink.close();
});

test("TextEncoderStream preserves surrogate pairs split across chunks", async () => {
  const chunks = await collect(ReadableStream.from(["\ud83c", "\udf0d", "\ud800"]).pipeThrough(new TextEncoderStream()));
  assert.deepEqual(chunks.map(bytes => [...bytes]), [[240, 159, 140, 141], [239, 191, 189]]);
});
