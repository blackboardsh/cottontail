// fetch, Headers, Request, Response and Blob. Response bodies stream from the
// native layer as a ReadableStream; request bodies are buffered before sending.
// Redirects are followed here so that the native layer performs exactly one
// HTTP exchange per call.
import { native } from "cottontail:internal";
import { URL, URLSearchParams } from "cottontail:_url";
import { TextEncoder, TextDecoder } from "cottontail:_encoding";
import { DOMException } from "cottontail:_events";
import { ReadableStream, readAllBytes } from "cottontail:_streams";

const encoder = new TextEncoder();
const decoder = () => new TextDecoder();

function normalizeName(name) {
  name = String(name);
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) throw new TypeError(`Invalid header name: ${name}`);
  return name.toLowerCase();
}
const normalizeValue = value => String(value).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");

export class Headers {
  #map = new Map(); // lowercased name -> string[]
  constructor(init) {
    if (init instanceof Headers) init.forEach((v, k) => this.append(k, v));
    else if (Array.isArray(init) || (init && typeof init[Symbol.iterator] === "function")) {
      for (const pair of init) {
        if (pair.length !== 2) throw new TypeError("Headers: each pair must have two items");
        this.append(pair[0], pair[1]);
      }
    } else if (init && typeof init === "object") {
      for (const k of Object.keys(init)) this.append(k, init[k]);
    }
  }
  append(name, value) {
    const k = normalizeName(name);
    const list = this.#map.get(k);
    if (list) list.push(normalizeValue(value)); else this.#map.set(k, [normalizeValue(value)]);
  }
  set(name, value) { this.#map.set(normalizeName(name), [normalizeValue(value)]); }
  get(name) {
    const list = this.#map.get(normalizeName(name));
    return list ? list.join(", ") : null;
  }
  getSetCookie() { return [...(this.#map.get("set-cookie") ?? [])]; }
  has(name) { return this.#map.has(normalizeName(name)); }
  delete(name) { this.#map.delete(normalizeName(name)); }
  forEach(fn, thisArg) { for (const [k, v] of this) fn.call(thisArg, v, k, this); }
  *entries() {
    for (const k of [...this.#map.keys()].sort()) {
      if (k === "set-cookie") for (const v of this.#map.get(k)) yield [k, v];
      else yield [k, this.#map.get(k).join(", ")];
    }
  }
  *keys() { for (const [k] of this.entries()) yield k; }
  *values() { for (const [, v] of this.entries()) yield v; }
  [Symbol.iterator]() { return this.entries(); }
  [Symbol.for("cottontail.inspect")]() { return `Headers { ${[...this].map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")} }`; }
}

let blobBytes;

export class Blob {
  #bytes; #type;
  static { blobBytes = blob => blob.#bytes; }
  constructor(parts = [], options = {}) {
    const chunks = [];
    for (const part of parts) {
      if (part instanceof Blob) chunks.push(part.#bytes);
      else if (part instanceof ArrayBuffer) chunks.push(new Uint8Array(part));
      else if (ArrayBuffer.isView(part)) chunks.push(new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
      else chunks.push(encoder.encode(String(part)));
    }
    this.#bytes = concat(chunks);
    this.#type = options.type ? String(options.type).toLowerCase() : "";
  }
  get size() { return this.#bytes.length; }
  get type() { return this.#type; }
  async arrayBuffer() { return this.#bytes.slice().buffer; }
  async bytes() { return this.#bytes.slice(); }
  async text() { return decoder().decode(this.#bytes); }
  slice(start = 0, end = this.size, type = "") { return new Blob([this.#bytes.slice(start, end)], { type }); }
}

export class File extends Blob {
  #name; #lastModified;
  constructor(parts, name, options = {}) {
    if (arguments.length < 2) throw new TypeError("File requires parts and a name");
    super(parts, options);
    this.#name = String(name);
    this.#lastModified = options.lastModified ?? Date.now();
  }
  get name() { return this.#name; }
  get lastModified() { return this.#lastModified; }
}

const toFile = (value, filename) => {
  if (value instanceof File && filename === undefined) return value;
  return new File([value], filename ?? (value instanceof File ? value.name : "blob"), { type: value.type, lastModified: value.lastModified });
};

export class FormData {
  #entries = []; // [name, string | File]
  constructor(form) {
    if (form !== undefined) throw new TypeError("FormData: constructing from a form element is not supported");
  }
  #value(value, filename) {
    if (value instanceof Blob) return toFile(value, filename);
    if (filename !== undefined) throw new TypeError("FormData: a filename requires a Blob value");
    return String(value);
  }
  append(name, value, filename) { this.#entries.push([String(name), this.#value(value, filename)]); }
  set(name, value, filename) {
    name = String(name);
    const entry = [name, this.#value(value, filename)];
    const i = this.#entries.findIndex(([n]) => n === name);
    if (i < 0) { this.#entries.push(entry); return; }
    this.#entries[i] = entry;
    this.#entries = this.#entries.filter(([n], j) => n !== name || j === i);
  }
  get(name) { return this.#entries.find(([n]) => n === String(name))?.[1] ?? null; }
  getAll(name) { return this.#entries.filter(([n]) => n === String(name)).map(([, v]) => v); }
  has(name) { return this.#entries.some(([n]) => n === String(name)); }
  delete(name) { this.#entries = this.#entries.filter(([n]) => n !== String(name)); }
  forEach(fn, thisArg) { for (const [k, v] of this) fn.call(thisArg, v, k, this); }
  *entries() { for (const [k, v] of this.#entries) yield [k, v]; }
  *keys() { for (const [k] of this.#entries) yield k; }
  *values() { for (const [, v] of this.#entries) yield v; }
  [Symbol.iterator]() { return this.entries(); }
}

const escapeField = s => s.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");

/** multipart/form-data encoding (RFC 7578 / HTML). Returns [bytes, contentType]. */
function encodeMultipart(form) {
  const boundary = "----cottontail" + Array.from(native.randomFill(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("");
  const parts = [];
  for (const [name, value] of form) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeField(name)}"`;
    if (typeof value === "string") {
      parts.push(encoder.encode(`${head}\r\n\r\n${value.replace(/\r?\n|\r/g, "\r\n")}\r\n`));
    } else {
      head += `; filename="${escapeField(value.name)}"\r\nContent-Type: ${value.type || "application/octet-stream"}\r\n\r\n`;
      parts.push(encoder.encode(head), blobBytes(value), encoder.encode("\r\n"));
    }
  }
  parts.push(encoder.encode(`--${boundary}--\r\n`));
  return [concat(parts), `multipart/form-data; boundary=${boundary}`];
}

function indexOf(haystack, needle, from) {
  outer: for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function headerParam(value, param) {
  const m = new RegExp(`;\\s*${param}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]*))`, "i").exec(value);
  if (!m) return undefined;
  return m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2];
}

function parseMultipart(bytes, contentType) {
  const boundary = headerParam(contentType, "boundary");
  if (!boundary) throw new TypeError("multipart/form-data body is missing a boundary");
  const delimiter = encoder.encode(`--${boundary}`);
  const form = new FormData();
  let pos = indexOf(bytes, delimiter, 0);
  if (pos < 0) throw new TypeError("Invalid multipart/form-data body");
  for (;;) {
    pos += delimiter.length;
    if (bytes[pos] === 45 && bytes[pos + 1] === 45) break; // closing "--"
    if (bytes[pos] === 13 && bytes[pos + 1] === 10) pos += 2;
    const headerEnd = indexOf(bytes, encoder.encode("\r\n\r\n"), pos);
    if (headerEnd < 0) throw new TypeError("Invalid multipart/form-data body");
    const headers = new Headers();
    for (const line of decoder().decode(bytes.subarray(pos, headerEnd)).split("\r\n")) {
      const i = line.indexOf(":");
      if (i > 0) headers.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
    }
    const next = indexOf(bytes, concat([encoder.encode("\r\n"), delimiter]), headerEnd + 4);
    if (next < 0) throw new TypeError("Invalid multipart/form-data body: missing closing boundary");
    const content = bytes.slice(headerEnd + 4, next);
    const disposition = headers.get("content-disposition") ?? "";
    const name = headerParam(disposition, "name");
    if (name !== undefined) {
      const filename = headerParam(disposition, "filename");
      if (filename !== undefined) form.append(name, new File([content], filename, { type: headers.get("content-type") ?? "" }));
      else form.append(name, decoder().decode(content));
    }
    pos = next + 2;
  }
  return form;
}

function concat(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

// Returns [bytes | ReadableStream | null, contentType | null].
function extractBody(body) {
  if (body === undefined || body === null) return [null, null];
  if (typeof body === "string") return [encoder.encode(body), "text/plain;charset=UTF-8"];
  if (body instanceof ReadableStream) {
    if (body.locked || body._disturbed) throw new TypeError("ReadableStream body is locked or disturbed");
    return [body, null];
  }
  if (body instanceof URLSearchParams) return [encoder.encode(body.toString()), "application/x-www-form-urlencoded;charset=UTF-8"];
  if (body instanceof FormData) return encodeMultipart(body);
  if (body instanceof Blob) return [blobBytes(body).slice(), body.type || null];
  if (body instanceof ArrayBuffer) return [new Uint8Array(body.slice(0)), null];
  if (ArrayBuffer.isView(body)) return [new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)), null];
  return [encoder.encode(String(body)), "text/plain;charset=UTF-8"];
}

/** A body is either buffered bytes or a ReadableStream (created lazily for bytes). */
class Body {
  #bytes = null;
  #stream = null;
  #used = false;
  _setBody(body) {
    if (body instanceof ReadableStream) { this.#stream = body; this.#bytes = null; }
    else { this.#bytes = body; this.#stream = null; }
  }
  _hasBody() { return this.#bytes !== null || this.#stream !== null; }
  get body() {
    if (this.#stream === null && this.#bytes !== null) {
      const bytes = this.#bytes;
      this.#bytes = null;
      this.#stream = new ReadableStream({ start(c) { if (bytes.length) c.enqueue(bytes.slice()); c.close(); } });
    }
    return this.#stream;
  }
  get bodyUsed() { return this.#used || (this.#stream !== null && this.#stream._disturbed); }
  async #consume() {
    if (this.bodyUsed) throw new TypeError("Body has already been consumed");
    this.#used = true;
    if (this.#stream) {
      if (this.#stream.locked) throw new TypeError("Body is locked");
      return readAllBytes(this.#stream);
    }
    return this.#bytes ?? new Uint8Array(0);
  }
  async arrayBuffer() { const b = await this.#consume(); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
  async bytes() { return new Uint8Array(await this.#consume()); }
  async text() { return decoder().decode(await this.#consume()); }
  async json() { return JSON.parse(await this.text()); }
  async blob() { return new Blob([await this.#consume()], { type: this.headers.get("content-type") ?? "" }); }
  async formData() {
    const type = this.headers.get("content-type") ?? "";
    const bytes = await this.#consume();
    if (/^multipart\/form-data/i.test(type)) return parseMultipart(bytes, type);
    if (/^application\/x-www-form-urlencoded/i.test(type)) {
      const form = new FormData();
      for (const [k, v] of new URLSearchParams(decoder().decode(bytes))) form.append(k, v);
      return form;
    }
    throw new TypeError(`Cannot parse a ${type || "body without a content type"} as FormData`);
  }
  /** A second copy of the body (tees a stream). */
  _cloneBody() {
    if (this.bodyUsed) throw new TypeError("Body has already been consumed");
    if (this.#stream) { const [a, b] = this.#stream.tee(); this.#stream = a; return b; }
    return this.#bytes;
  }
  /** The body as bytes for sending (null when there is none). */
  async _buffered() {
    if (!this._hasBody()) return null;
    return this.#consume();
  }
}

export class Request extends Body {
  #url; #method; #headers; #signal; #redirect;
  constructor(input, init = {}) {
    super();
    let source = null;
    if (input instanceof Request) {
      source = input;
      this.#url = input.url;
    } else {
      this.#url = new URL(String(input)).href;
    }
    const method = String(init.method ?? source?.method ?? "GET").toUpperCase();
    if (!/^[A-Z]+$/.test(method)) throw new TypeError(`Invalid method: ${init.method}`);
    this.#method = method;
    this.#headers = new Headers(init.headers ?? source?.headers);
    this.#signal = init.signal ?? source?.signal ?? null;
    this.#redirect = init.redirect ?? source?.redirect ?? "follow";
    let body = init.body !== undefined ? init.body : null;
    let bytes, type;
    if (body === null && source) { bytes = source._hasBody() ? source._cloneBody() : null; type = null; }
    else [bytes, type] = extractBody(body);
    if (bytes && (method === "GET" || method === "HEAD")) throw new TypeError("Request with GET/HEAD method cannot have body");
    if (type && !this.#headers.has("content-type")) this.#headers.set("content-type", type);
    this._setBody(bytes);
  }
  get url() { return this.#url; }
  get method() { return this.#method; }
  get headers() { return this.#headers; }
  get signal() { return this.#signal; }
  get redirect() { return this.#redirect; }
  clone() { return new Request(this); }
}

export class Response extends Body {
  #status; #statusText; #headers; #url = ""; #redirected = false; #type = "default";
  constructor(body = null, init = {}) {
    super();
    const status = init.status ?? 200;
    if (status < 200 || status > 599) throw new RangeError(`Invalid status: ${status}`);
    this.#status = status;
    this.#statusText = init.statusText ?? "";
    this.#headers = new Headers(init.headers);
    const [bytes, type] = extractBody(body);
    if (type && !this.#headers.has("content-type")) this.#headers.set("content-type", type);
    this._setBody(bytes);
  }
  static json(data, init = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    return new Response(JSON.stringify(data), { ...init, headers });
  }
  static error() { const r = new Response(null, { status: 200 }); r.#type = "error"; r.#status = 0; return r; }
  static redirect(url, status = 302) { return new Response(null, { status, headers: { location: new URL(url).href } }); }
  static _from(raw, body, url, redirected) {
    const r = new Response(null, { status: raw.status < 200 ? 200 : raw.status, statusText: raw.statusText, headers: raw.headers });
    r.#status = raw.status;
    r.#url = url;
    r.#redirected = redirected;
    r._setBody(body);
    return r;
  }
  get status() { return this.#status; }
  get statusText() { return this.#statusText; }
  get ok() { return this.#status >= 200 && this.#status < 300; }
  get headers() { return this.#headers; }
  get url() { return this.#url; }
  get redirected() { return this.#redirected; }
  get type() { return this.#type; }
  clone() {
    if (this.bodyUsed) throw new TypeError("Cannot clone a used Response");
    return Response._from({ status: this.#status, statusText: this.#statusText, headers: this.#headers }, this._cloneBody(), this.#url, this.#redirected);
  }
}

function abortError(signal) {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

function withSignal(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError(signal));
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// Unread response bodies hold a connection; release them when collected.
const bodies = new FinalizationRegistry(id => native.httpClose(id));

/** The native response body as a ReadableStream; aborting `signal` errors it. */
function nativeBody(id, signal) {
  let finished = false;
  let controller;
  const finish = () => {
    if (finished) return;
    finished = true;
    signal?.removeEventListener("abort", onAbort);
    bodies.unregister(token);
    native.httpClose(id);
  };
  const onAbort = () => { controller.error(abortError(signal)); finish(); };
  const token = {};
  const stream = new ReadableStream({
    start(c) { controller = c; },
    async pull(c) {
      let chunk;
      try { chunk = await native.httpRead(id); }
      catch (e) { if (finished || e === null) return; finish(); throw e; }
      if (finished) return;
      if (chunk === null) { finish(); c.close(); } else c.enqueue(chunk);
    },
    cancel: finish,
  }, { highWaterMark: 0 });
  bodies.register(stream, id, token);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  return stream;
}

/** One native exchange; aborting cancels its in-flight native operation. */
function exchange(method, url, headers, body, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  const { id, promise: pending } = native.httpRequest(method, url, headers, body);
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const onAbort = () => { native.httpClose(id); reject(abortError(signal)); };
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(raw => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) { if (raw.bodyId) native.httpClose(raw.bodyId); return; }
      resolve(raw);
    }, err => { signal.removeEventListener("abort", onAbort); reject(err); });
  });
}

function dataUrl(url) {
  const m = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(url);
  if (!m) throw new TypeError("Invalid data: URL");
  const body = m[2] ? native.base64Decode(m[3], false) : encoder.encode(decodeURIComponent(m[3]));
  return Response._from({ status: 200, statusText: "OK", headers: [["content-type", m[1] || "text/plain;charset=US-ASCII"]] }, body, url, false);
}

export async function fetch(input, init = {}) {
  const request = new Request(input, init);
  const signal = request.signal;
  if (signal?.aborted) throw abortError(signal);
  let url = request.url;
  let method = request.method;
  let body = await withSignal(request._buffered(), signal);
  const headers = new Headers(request.headers);
  if (!headers.has("accept")) headers.set("accept", "*/*");

  if (url.startsWith("data:")) return dataUrl(url);
  if (url.startsWith("file:")) {
    const path = decodeURIComponent(new URL(url).pathname);
    const bytes = await withSignal(native.fsAsync("readFile", path), signal);
    return Response._from({ status: 200, statusText: "OK", headers: [] }, bytes, url, false);
  }

  for (let redirects = 0; ; redirects++) {
    const raw = await exchange(method, url, [...headers], body, signal);
    const location = raw.status >= 300 && raw.status < 400 ? raw.headers.find(([k]) => k.toLowerCase() === "location")?.[1] : undefined;
    if (location === undefined || request.redirect === "manual") {
      return Response._from(raw, raw.bodyId ? nativeBody(raw.bodyId, signal) : null, url, redirects > 0);
    }
    if (raw.bodyId) native.httpClose(raw.bodyId);
    if (request.redirect === "error") throw new TypeError(`fetch: redirect to ${location} not allowed (redirect: "error")`);
    if (redirects >= 20) throw new TypeError("fetch: too many redirects");
    const next = new URL(location, url);
    if (next.protocol !== "http:" && next.protocol !== "https:") throw new TypeError(`fetch: cannot redirect to ${next.protocol}`);
    if (raw.status === 303 && method !== "HEAD" || (raw.status === 301 || raw.status === 302) && method === "POST") {
      method = "GET";
      body = null;
      for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) headers.delete(h);
    }
    if (new URL(url).origin !== next.origin) {
      headers.delete("authorization");
      headers.delete("cookie");
      headers.delete("proxy-authorization");
    }
    url = next.href;
  }
}
