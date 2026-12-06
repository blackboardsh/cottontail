// WHATWG Streams (default/non-byte subset): ReadableStream, WritableStream,
// TransformStream, queuing strategies and TextEncoderStream/TextDecoderStream.
// Not implemented: BYOB readers and byte-stream controllers.
import { TextEncoder, TextDecoder } from "cottontail:_encoding";
import { DOMException, AbortController } from "cottontail:_events";

const kInternal = Symbol("internal");

export class CountQueuingStrategy {
  constructor({ highWaterMark }) { this.highWaterMark = highWaterMark; }
  size() { return 1; }
}
export class ByteLengthQueuingStrategy {
  constructor({ highWaterMark }) { this.highWaterMark = highWaterMark; }
  size(chunk) { return chunk.byteLength; }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const settledQuietly = p => { p.catch(() => {}); return p; };

// ---------------------------------------------------------------- readable

export class ReadableStreamDefaultController {
  #stream;
  constructor(key, stream) {
    if (key !== kInternal) throw new TypeError("Illegal constructor");
    this.#stream = stream;
  }
  get desiredSize() { return this.#stream._desiredSize(); }
  enqueue(chunk) { this.#stream._enqueue(chunk); }
  close() { this.#stream._closeRequest(); }
  error(e) { this.#stream._error(e); }
}

export class ReadableStream {
  #source; #controller; #strategySize; #hwm;
  #state = "readable"; #storedError; #queue = []; #queueSize = 0;
  #closeRequested = false; #started = false; #pulling = false; #pullAgain = false;
  #reader = null; #disturbed = false;

  constructor(source = {}, strategy = {}) {
    if (source.type === "bytes") {
      // Accept byte sources but treat them as default streams of Uint8Array.
    }
    this.#source = source;
    this.#hwm = strategy.highWaterMark ?? 1;
    this.#strategySize = strategy.size ?? (() => 1);
    this.#controller = new ReadableStreamDefaultController(kInternal, this);
    let start;
    try { start = source.start?.(this.#controller); }
    catch (e) { this._error(e); start = undefined; }
    Promise.resolve(start).then(() => { this.#started = true; this.#pullIfNeeded(); }, e => this._error(e));
  }

  static from(iterable) {
    const it = iterable[Symbol.asyncIterator]?.() ?? iterable[Symbol.iterator]();
    return new ReadableStream({
      async pull(c) {
        const { value, done } = await it.next();
        if (done) c.close(); else c.enqueue(value);
      },
      async cancel(reason) { await it.return?.(reason); },
    }, { highWaterMark: 0 });
  }

  get locked() { return this.#reader !== null; }

  // -- controller internals
  _desiredSize() {
    if (this.#state === "errored") return null;
    if (this.#state === "closed") return 0;
    return this.#hwm - this.#queueSize;
  }
  _enqueue(chunk) {
    if (this.#closeRequested || this.#state !== "readable") throw new TypeError("Cannot enqueue: stream is closed");
    const reader = this.#reader;
    if (reader && reader._hasPendingRead()) {
      reader._fulfill({ value: chunk, done: false });
    } else {
      let size = 1;
      try { size = this.#strategySize(chunk); } catch (e) { this._error(e); throw e; }
      this.#queue.push(chunk);
      this.#queueSize += size;
    }
    this.#pullIfNeeded();
  }
  _closeRequest() {
    if (this.#closeRequested || this.#state !== "readable") throw new TypeError("Stream is already closing");
    this.#closeRequested = true;
    if (this.#queue.length === 0) this.#finishClose();
  }
  _error(e) {
    if (this.#state !== "readable") return;
    this.#state = "errored";
    this.#storedError = e;
    this.#queue = [];
    this.#queueSize = 0;
    this.#reader?._errored(e);
  }
  #finishClose() {
    if (this.#state !== "readable") return;
    this.#state = "closed";
    this.#reader?._closed();
  }
  #pullIfNeeded() {
    if (!this.#started || this.#state !== "readable" || this.#closeRequested) return;
    const wanted = (this.#reader && this.#reader._hasPendingRead()) || this._desiredSize() > 0;
    if (!wanted || typeof this.#source.pull !== "function") return;
    if (this.#pulling) { this.#pullAgain = true; return; }
    this.#pulling = true;
    let result;
    try { result = this.#source.pull(this.#controller); }
    catch (e) { this._error(e); return; }
    Promise.resolve(result).then(() => {
      this.#pulling = false;
      if (this.#pullAgain) { this.#pullAgain = false; this.#pullIfNeeded(); }
    }, e => this._error(e));
  }

  // -- reader internals
  _attach(reader) {
    if (this.#reader) throw new TypeError("ReadableStream is locked");
    this.#reader = reader;
    if (this.#state === "closed") reader._closed();
    else if (this.#state === "errored") reader._errored(this.#storedError);
  }
  _detach() { this.#reader = null; }
  _read() {
    this.#disturbed = true;
    if (this.#queue.length) {
      const chunk = this.#queue.shift();
      try { this.#queueSize -= this.#strategySize(chunk); } catch { this.#queueSize = Math.max(0, this.#queueSize - 1); }
      if (this.#closeRequested && this.#queue.length === 0) this.#finishClose();
      else this.#pullIfNeeded();
      return Promise.resolve({ value: chunk, done: false });
    }
    if (this.#state === "closed") return Promise.resolve({ value: undefined, done: true });
    if (this.#state === "errored") return Promise.reject(this.#storedError);
    const p = this.#reader._pending();
    this.#pullIfNeeded();
    return p;
  }
  _cancel(reason) {
    this.#disturbed = true;
    if (this.#state === "closed") return Promise.resolve();
    if (this.#state === "errored") return Promise.reject(this.#storedError);
    this.#queue = [];
    this.#queueSize = 0;
    this.#finishClose();
    try { return Promise.resolve(this.#source.cancel?.(reason)).then(() => undefined); }
    catch (e) { return Promise.reject(e); }
  }
  get _disturbed() { return this.#disturbed; }

  // -- public API
  getReader(options = {}) {
    if (options.mode === "byob") throw new TypeError("BYOB readers are not supported");
    return new ReadableStreamDefaultReader(this);
  }
  cancel(reason) {
    if (this.locked) return Promise.reject(new TypeError("Cannot cancel a locked stream"));
    return this._cancel(reason);
  }
  tee() {
    const reader = this.getReader();
    let canceled = 0, reading = false;
    let c1, c2;
    const pull = async () => {
      if (reading) return;
      reading = true;
      try {
        const { value, done } = await reader.read();
        if (done) { try { c1.close(); } catch {} try { c2.close(); } catch {} return; }
        try { c1.enqueue(value); } catch {}
        try { c2.enqueue(value); } catch {}
      } catch (e) { c1.error(e); c2.error(e); }
      finally { reading = false; }
    };
    const cancel = () => { if (++canceled === 2) return reader.cancel(); };
    const a = new ReadableStream({ start(c) { c1 = c; }, pull, cancel });
    const b = new ReadableStream({ start(c) { c2 = c; }, pull, cancel });
    return [a, b];
  }
  async pipeTo(dest, { preventClose = false, preventAbort = false, preventCancel = false, signal } = {}) {
    const reader = this.getReader();
    let writer;
    try { writer = dest.getWriter(); }
    catch (err) { reader.releaseLock(); throw err; }
    const waits = new Set();
    let stopped = false, stopReason, closing = false, finished = false, destinationClosed = false;
    const stop = reason => {
      if (stopped || finished) return;
      stopped = true;
      stopReason = reason;
      for (const pending of waits) pending.reject(reason);
      waits.clear();
    };
    const onAbort = () => stop(signal.reason === undefined ? new DOMException("Aborted", "AbortError") : signal.reason);
    // Observe destination failure even while the source has no data. A single
    // subscription avoids retaining one closed-promise reaction per chunk.
    writer.closed.then(() => {
      destinationClosed = true;
      if (!closing && this.#state !== "closed") stop(new TypeError("Destination closed before the source finished"));
    }, stop);
    const wait = promise => {
      const pending = deferred();
      if (stopped) pending.reject(stopReason); else waits.add(pending);
      Promise.resolve(promise).then(value => {
        waits.delete(pending);
        pending.resolve(value);
      }, err => {
        waits.delete(pending);
        pending.reject(err);
      });
      return pending.promise;
    };
    if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (stopped) throw stopReason;
      while (true) {
        const { value, done } = await wait(reader.read());
        if (done) break;
        await wait(writer.ready);
        await wait(writer.write(value));
      }
      if (!preventClose && !destinationClosed) {
        closing = true;
        await wait(writer.close());
      }
    } catch (err) {
      const cleanup = [];
      if (!preventAbort) cleanup.push(writer.abort(err).catch(() => {}));
      if (!preventCancel) cleanup.push(reader.cancel(err).catch(() => {}));
      await Promise.all(cleanup);
      throw err;
    } finally {
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      reader.releaseLock();
      writer.releaseLock();
    }
  }
  pipeThrough({ writable, readable }, options) {
    settledQuietly(this.pipeTo(writable, options));
    return readable;
  }
  // A hand-written iterator rather than an async generator: `return()` must
  // release the lock synchronously, because QuickJS does not wait for an async
  // generator's `finally` when a for-await loop exits early.
  values({ preventCancel = false } = {}) {
    const reader = this.getReader();
    let done = false;
    const finish = () => { if (!done) { done = true; reader.releaseLock(); } };
    return {
      next: async () => {
        if (done) return { value: undefined, done: true };
        try {
          const result = await reader.read();
          if (result.done) finish();
          return result;
        } catch (e) { finish(); throw e; }
      },
      return: async value => {
        if (!done) {
          const cancel = preventCancel ? null : reader.cancel(value);
          finish();
          if (cancel) await cancel.catch(() => {});
        }
        return { value, done: true };
      },
      [Symbol.asyncIterator]() { return this; },
    };
  }
  [Symbol.asyncIterator](options) { return this.values(options); }
}

export class ReadableStreamDefaultReader {
  #stream; #pending = []; #closed = deferred();
  constructor(stream) {
    if (!(stream instanceof ReadableStream)) throw new TypeError("Expected a ReadableStream");
    this.#stream = stream;
    settledQuietly(this.#closed.promise);
    stream._attach(this);
  }
  get closed() { return this.#closed.promise; }
  read() {
    if (!this.#stream) return Promise.reject(new TypeError("Reader has been released"));
    return this.#stream._read();
  }
  cancel(reason) {
    if (!this.#stream) return Promise.reject(new TypeError("Reader has been released"));
    return this.#stream._cancel(reason);
  }
  releaseLock() {
    if (!this.#stream) return;
    const err = new TypeError("Reader was released");
    for (const p of this.#pending.splice(0)) p.reject(err);
    this.#closed.reject(err);
    this.#closed = deferred();
    settledQuietly(this.#closed.promise);
    this.#closed.reject(err);
    this.#stream._detach();
    this.#stream = null;
  }
  _hasPendingRead() { return this.#pending.length > 0; }
  _pending() { const d = deferred(); this.#pending.push(d); return d.promise; }
  _fulfill(result) { this.#pending.shift().resolve(result); }
  _closed() {
    for (const p of this.#pending.splice(0)) p.resolve({ value: undefined, done: true });
    this.#closed.resolve();
  }
  _errored(e) {
    for (const p of this.#pending.splice(0)) p.reject(e);
    this.#closed.reject(e);
  }
}

// ---------------------------------------------------------------- writable

export class WritableStreamDefaultController {
  #stream; #abort = new AbortController();
  constructor(key, stream) {
    if (key !== kInternal) throw new TypeError("Illegal constructor");
    this.#stream = stream;
  }
  get signal() { return this.#abort.signal; }
  error(e) { this.#stream._error(e); }
  _abort(reason) { this.#abort.abort(reason); }
}

export class WritableStream {
  #sink; #controller; #state = "writable"; #storedError;
  #tail; #pendingCount = 0; #hwm; #writer = null; #readyWaiters = [];
  #closed = deferred();

  constructor(sink = {}, strategy = {}) {
    this.#sink = sink;
    this.#hwm = strategy.highWaterMark ?? 1;
    this.#controller = new WritableStreamDefaultController(kInternal, this);
    settledQuietly(this.#closed.promise);
    this.#tail = Promise.resolve().then(() => sink.start?.(this.#controller)).catch(e => { this._error(e); });
  }
  get locked() { return this.#writer !== null; }
  getWriter() {
    if (this.#writer) throw new TypeError("WritableStream is locked");
    this.#writer = new WritableStreamDefaultWriter(kInternal, this);
    return this.#writer;
  }
  abort(reason) {
    if (this.locked) return Promise.reject(new TypeError("Cannot abort a locked stream"));
    return this._abort(reason);
  }
  close() {
    if (this.locked) return Promise.reject(new TypeError("Cannot close a locked stream"));
    return this._close();
  }

  _error(e) {
    if (this.#state === "errored" || this.#state === "closed") return;
    this.#state = "errored";
    this.#storedError = e;
    this.#closed.reject(e);
    this.#flushReady();
  }
  _desiredSize() {
    if (this.#state === "errored") return null;
    if (this.#state === "closed") return 0;
    return this.#hwm - this.#pendingCount;
  }
  _ready() {
    if (this.#state === "errored") return Promise.reject(this.#storedError);
    if (this._desiredSize() > 0 || this.#state !== "writable") return Promise.resolve();
    const d = deferred();
    this.#readyWaiters.push(d);
    return d.promise;
  }
  #flushReady() {
    if (this._desiredSize() <= 0 && this.#state === "writable") return;
    for (const d of this.#readyWaiters.splice(0)) {
      if (this.#state === "errored") d.reject(this.#storedError); else d.resolve();
    }
  }
  _write(chunk) {
    if (this.#state !== "writable") {
      return Promise.reject(this.#state === "errored" ? this.#storedError : new TypeError("Cannot write to a closing or closed stream"));
    }
    this.#pendingCount++;
    const run = async () => {
      try {
        if (this.#state === "errored") throw this.#storedError;
        await this.#sink.write?.(chunk, this.#controller);
        if (this.#state === "errored") throw this.#storedError;
      }
      catch (e) { this._error(e); throw e; }
      finally { this.#pendingCount--; this.#flushReady(); }
    };
    const p = this.#tail.then(run);
    this.#tail = p.catch(() => {});
    return p;
  }
  _close() {
    if (this.#state !== "writable") return Promise.reject(this.#state === "errored" ? this.#storedError : new TypeError("Stream is already closing or closed"));
    this.#state = "closing";
    this.#flushReady();
    const p = this.#tail.then(async () => {
      try {
        if (this.#state === "errored") throw this.#storedError;
        await this.#sink.close?.();
        if (this.#state === "errored") throw this.#storedError;
        this.#state = "closed";
        this.#closed.resolve();
        this.#flushReady();
      } catch (err) { this._error(err); throw err; }
    });
    this.#tail = p.catch(() => {});
    return p;
  }
  _abort(reason) {
    if (this.#state === "closed" || this.#state === "errored") return Promise.resolve();
    this.#controller._abort(reason);
    this._error(reason);
    try { return Promise.resolve(this.#sink.abort?.(reason)).then(() => undefined); }
    catch (err) { return Promise.reject(err); }
  }
  _closedPromise() { return this.#closed.promise; }
  _release() { this.#writer = null; }
}

export class WritableStreamDefaultWriter {
  #stream;
  #closed = deferred();
  #readyWaiters = new Set();
  #releaseError;
  constructor(key, stream) {
    if (key instanceof WritableStream) return key.getWriter();
    if (key !== kInternal) throw new TypeError("Illegal constructor");
    this.#stream = stream;
    settledQuietly(this.#closed.promise);
    stream._closedPromise().then(this.#closed.resolve, this.#closed.reject);
  }
  get #s() { if (!this.#stream) throw new TypeError("Writer has been released"); return this.#stream; }
  get desiredSize() { return this.#s._desiredSize(); }
  get ready() {
    if (!this.#stream) return Promise.reject(this.#releaseError);
    const ready = deferred();
    this.#readyWaiters.add(ready);
    this.#stream._ready().then(value => {
      this.#readyWaiters.delete(ready);
      ready.resolve(value);
    }, err => {
      this.#readyWaiters.delete(ready);
      ready.reject(err);
    });
    return ready.promise;
  }
  get closed() { return this.#closed.promise; }
  write(chunk) { return this.#s._write(chunk); }
  close() { return this.#s._close(); }
  abort(reason) { return this.#s._abort(reason); }
  releaseLock() {
    if (!this.#stream) return;
    const err = new TypeError("Writer was released");
    this.#releaseError = err;
    for (const waiter of this.#readyWaiters) waiter.reject(err);
    this.#readyWaiters.clear();
    this.#closed.reject(err);
    this.#closed = deferred();
    settledQuietly(this.#closed.promise);
    this.#closed.reject(err);
    this.#stream._release();
    this.#stream = null;
  }
}

// ---------------------------------------------------------------- transform

export class TransformStream {
  constructor(transformer = {}, writableStrategy = {}, readableStrategy = {}) {
    let readableController;
    let backpressure = true;
    let pressureChanged = deferred();
    let finished = false, failure;
    const started = deferred();
    const setBackpressure = value => {
      if (backpressure === value) return;
      pressureChanged.resolve();
      pressureChanged = deferred();
      backpressure = value;
    };
    const error = reason => {
      if (finished) return;
      finished = true;
      failure = reason;
      readableController.error(reason);
      this.writable._error(reason);
      setBackpressure(false);
    };
    this.readable = new ReadableStream({
      start(c) { readableController = c; return started.promise; },
      pull() {
        setBackpressure(false);
        return pressureChanged.promise;
      },
      cancel: reason => {
        error(reason);
        return transformer.cancel?.(reason);
      },
    }, { highWaterMark: readableStrategy.highWaterMark ?? 0, size: readableStrategy.size });
    const controller = {
      enqueue(chunk) {
        try { readableController.enqueue(chunk); }
        catch (err) { error(err); throw err; }
        if (readableController.desiredSize <= 0) setBackpressure(true);
      },
      error,
      terminate: () => {
        if (finished) return;
        readableController.close();
        finished = true;
        failure = new TypeError("TransformStream was terminated");
        this.writable._error(failure);
        setBackpressure(false);
      },
      get desiredSize() { return readableController.desiredSize; },
    };
    this.writable = new WritableStream({
      start: () => started.promise,
      async write(chunk) {
        if (backpressure) await pressureChanged.promise;
        if (finished) throw failure;
        try {
          if (transformer.transform) await transformer.transform(chunk, controller);
          else controller.enqueue(chunk);
        } catch (err) { error(err); throw err; }
      },
      async close() {
        try {
          await transformer.flush?.(controller);
          if (finished) throw failure;
          readableController.close();
          finished = true;
          setBackpressure(false);
        } catch (err) { error(err); throw err; }
      },
      abort: error,
    }, writableStrategy);
    try {
      Promise.resolve(transformer.start?.(controller)).then(started.resolve, err => {
        error(err);
        started.reject(err);
      });
    } catch (err) { error(err); started.reject(err); }
  }
}

export class TextEncoderStream extends TransformStream {
  constructor() {
    const encoder = new TextEncoder();
    let pending = "";
    super({
      transform(chunk, c) {
        let text = pending + String(chunk);
        pending = "";
        const last = text.charCodeAt(text.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) {
          pending = text.slice(-1);
          text = text.slice(0, -1);
        }
        const bytes = encoder.encode(text);
        if (bytes.length) c.enqueue(bytes);
      },
      flush(c) { if (pending) c.enqueue(encoder.encode(pending)); },
    });
  }
  get encoding() { return "utf-8"; }
}

export class TextDecoderStream extends TransformStream {
  constructor(label = "utf-8", options = {}) {
    const decoder = new TextDecoder(label, options);
    super({
      transform(chunk, c) { const s = decoder.decode(chunk, { stream: true }); if (s) c.enqueue(s); },
      flush(c) { const s = decoder.decode(); if (s) c.enqueue(s); },
    });
  }
  get encoding() { return "utf-8"; }
}

// ---------------------------------------------------------------- byte helpers

function concat(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

export async function readAllBytes(stream) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = chunk instanceof Uint8Array ? chunk : typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
    chunks.push(bytes);
    total += bytes.length;
  }
  return concat(chunks, total);
}

/**
 * A ReadableStream of Uint8Array chunks with convenience readers. Used for
 * stdin, subprocess output and sockets. `read` resolves to a chunk or null
 * at end of stream; nothing is read until a consumer asks.
 */
export class ByteStream extends ReadableStream {
  constructor(read, cancel) {
    super({
      async pull(c) {
        const chunk = await read();
        if (chunk === null) c.close(); else c.enqueue(chunk);
      },
      cancel,
    }, { highWaterMark: 0 });
  }
  bytes() { return readAllBytes(this); }
  async text() { return new TextDecoder().decode(await this.bytes()); }
  async json() { return JSON.parse(await this.text()); }
  /** Async iterator of lines (without "\n" / "\r\n"). */
  lines() {
    const chunks = this.values();
    const decoder = new TextDecoder();
    let buffered = "", ended = false;
    return {
      async next() {
        while (true) {
          const nl = buffered.indexOf("\n");
          if (nl >= 0) {
            const line = buffered.slice(0, nl).replace(/\r$/, "");
            buffered = buffered.slice(nl + 1);
            return { value: line, done: false };
          }
          if (ended) {
            if (!buffered) return { value: undefined, done: true };
            const rest = buffered;
            buffered = "";
            return { value: rest, done: false };
          }
          const { value, done } = await chunks.next();
          if (done) { ended = true; buffered += decoder.decode(); }
          else buffered += decoder.decode(value, { stream: true });
        }
      },
      return(value) { ended = true; buffered = ""; return chunks.return(value); },
      [Symbol.asyncIterator]() { return this; },
    };
  }
}

/** A WritableStream of bytes/strings with `write()` / `end()` shortcuts. */
export class ByteSink extends WritableStream {
  #writer = null;
  constructor(write, close, abort) {
    const encoder = new TextEncoder();
    super({
      write: chunk => write(typeof chunk === "string" ? encoder.encode(chunk) : chunk),
      close,
      abort,
    });
  }
  #ended = null;
  #w() { return (this.#writer ??= this.getWriter()); }
  /** Writes a chunk; resolves once it has been handed to the OS. */
  write(chunk) { return this.#w().write(chunk); }
  /** Closes after pending writes. Idempotent. */
  end() { return (this.#ended ??= this.#w().close()); }
}
