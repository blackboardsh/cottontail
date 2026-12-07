// WebSocket client (RFC 6455) over cottontail:net. No extensions
// (permessage-deflate is not negotiated).
import { native } from "cottontail:internal";
import { EventTarget, Event, DOMException, AbortController } from "cottontail:_events";
import { TextEncoder, TextDecoder } from "cottontail:_encoding";
import { URL } from "cottontail:_url";
import { Blob } from "cottontail:_fetch";
import { connect } from "cottontail:net";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const encoder = new TextEncoder();
const CONNECTING = 0, OPEN = 1, CLOSING = 2, CLOSED = 3;

export class MessageEvent extends Event {
  constructor(type, init = {}) {
    super(type, init);
    this.data = init.data ?? null;
    this.origin = init.origin ?? "";
    this.lastEventId = init.lastEventId ?? "";
  }
}

export class CloseEvent extends Event {
  constructor(type, init = {}) {
    super(type, init);
    this.code = init.code ?? 0;
    this.reason = init.reason ?? "";
    this.wasClean = !!init.wasClean;
  }
}

export class ErrorEvent extends Event {
  constructor(type, init = {}) {
    super(type, init);
    this.message = init.message ?? "";
    this.error = init.error;
  }
}

function concat(a, b) {
  if (!a.length) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function frame(opcode, payload) {
  const len = payload.length;
  const header = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = new Uint8Array(header + 4 + len);
  out[0] = 0x80 | opcode;
  if (len < 126) out[1] = 0x80 | len;
  else if (len < 65536) { out[1] = 0x80 | 126; out[2] = len >> 8; out[3] = len & 0xff; }
  else {
    out[1] = 0x80 | 127;
    const view = new DataView(out.buffer);
    view.setUint32(2, Math.floor(len / 2 ** 32));
    view.setUint32(6, len >>> 0);
  }
  const mask = native.randomFill(new Uint8Array(4));
  out.set(mask, header);
  for (let i = 0; i < len; i++) out[header + 4 + i] = payload[i] ^ mask[i & 3];
  return out;
}

export class WebSocket extends EventTarget {
  static CONNECTING = CONNECTING;
  static OPEN = OPEN;
  static CLOSING = CLOSING;
  static CLOSED = CLOSED;
  CONNECTING = CONNECTING;
  OPEN = OPEN;
  CLOSING = CLOSING;
  CLOSED = CLOSED;

  onopen = null;
  onmessage = null;
  onerror = null;
  onclose = null;

  #url; #state = CONNECTING; #socket = null; #protocol = ""; #binaryType = "blob";
  #buffered = 0; #closeSent = false; #closeTimer = 0; #closeInfo = null; #finished = false;
  #connectAbort = new AbortController();

  constructor(url, protocols = []) {
    super();
    const u = new URL(String(url));
    if (u.protocol === "http:") u.protocol = "ws:";
    else if (u.protocol === "https:") u.protocol = "wss:";
    if (u.protocol !== "ws:" && u.protocol !== "wss:") throw new DOMException(`Invalid WebSocket URL scheme: ${u.protocol}`, "SyntaxError");
    if (u.hash) throw new DOMException("WebSocket URL must not contain a fragment", "SyntaxError");
    this.#url = u.href;
    protocols = typeof protocols === "string" ? [protocols] : [...protocols];
    this.#run(u, protocols).catch(err => this.#fail(err));
  }

  get url() { return this.#url; }
  get readyState() { return this.#state; }
  get protocol() { return this.#protocol; }
  get extensions() { return ""; }
  get bufferedAmount() { return this.#buffered; }
  get binaryType() { return this.#binaryType; }
  set binaryType(v) { if (v === "blob" || v === "arraybuffer") this.#binaryType = v; }

  send(data) {
    if (this.#state === CONNECTING) throw new DOMException("WebSocket is still connecting", "InvalidStateError");
    if (this.#state !== OPEN) return;
    let opcode = 2, bytes;
    if (typeof data === "string") { opcode = 1; bytes = encoder.encode(data); }
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else if (data instanceof Blob) {
      // Blob reads are async; keep ordering by queuing behind them.
      this.#buffered += data.size;
      const size = data.size;
      this.#write(data.bytes().then(b => frame(2, b)), size);
      return;
    } else { opcode = 1; bytes = encoder.encode(String(data)); }
    this.#buffered += bytes.length;
    this.#write(Promise.resolve(frame(opcode, bytes)), bytes.length);
  }

  close(code, reason = "") {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) throw new DOMException(`Invalid close code ${code}`, "InvalidAccessError");
    const reasonBytes = encoder.encode(String(reason));
    if (reasonBytes.length > 123) throw new DOMException("Close reason is too long", "SyntaxError");
    if (this.#state === CLOSING || this.#state === CLOSED) return;
    if (this.#state === CONNECTING) {
      this.#state = CLOSING;
      this.#finish({ code: 1006, reason: "", wasClean: false }, new Error("WebSocket closed before the connection was established"));
      return;
    }
    this.#state = CLOSING;
    this.#sendClose(code, reasonBytes);
  }

  // ------------------------------------------------------------ internals

  #writes = Promise.resolve();
  #write(framePromise, size) {
    this.#writes = this.#writes.then(async () => {
      const bytes = await framePromise;
      if (!this.#socket || this.#finished) return;
      await this.#socket.write(bytes);
    }).then(() => { this.#buffered -= size; }, err => { this.#buffered -= size; this.#fail(err); });
  }

  #sendClose(code, reasonBytes = new Uint8Array(0)) {
    if (this.#closeSent) return;
    this.#closeSent = true;
    let payload = new Uint8Array(0);
    if (code !== undefined) {
      payload = new Uint8Array(2 + reasonBytes.length);
      payload[0] = code >> 8;
      payload[1] = code & 0xff;
      payload.set(reasonBytes, 2);
    }
    this.#write(Promise.resolve(frame(8, payload)), 0);
    // Give the server a moment to answer before dropping the connection.
    this.#closeTimer = setTimeout(() => this.#finish(this.#closeInfo ?? { code: 1006, reason: "", wasClean: false }), 5000);
  }

  async #run(u, protocols) {
    const secure = u.protocol === "wss:";
    const port = u.port ? Number(u.port) : secure ? 443 : 80;
    const socket = await connect({ hostname: u.hostname, port, tls: secure, signal: this.#connectAbort.signal });
    if (this.#state !== CONNECTING) { socket.close(); return; }
    this.#socket = socket;

    const key = native.base64Encode(native.randomFill(new Uint8Array(16)), false);
    const lines = [
      `GET ${u.pathname || "/"}${u.search} HTTP/1.1`,
      `Host: ${u.host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      `User-Agent: ${navigator.userAgent}`,
    ];
    if (protocols.length) lines.push(`Sec-WebSocket-Protocol: ${protocols.join(", ")}`);
    if (u.username || u.password) lines.push(`Authorization: Basic ${btoa(decodeURIComponent(u.username) + ":" + decodeURIComponent(u.password))}`);
    await socket.write(lines.join("\r\n") + "\r\n\r\n");

    const reader = socket.readable.getReader();
    let buffer = new Uint8Array(0);
    let headerEnd = -1;
    while (headerEnd < 0) {
      const { value, done } = await reader.read();
      if (done) throw new Error("WebSocket handshake failed: connection closed");
      buffer = concat(buffer, value);
      for (let i = 3; i < buffer.length; i++) {
        if (buffer[i - 3] === 13 && buffer[i - 2] === 10 && buffer[i - 1] === 13 && buffer[i] === 10) { headerEnd = i + 1; break; }
      }
      if (headerEnd < 0 && buffer.length > 64 * 1024) throw new Error("WebSocket handshake failed: response headers too large");
    }
    const head = new TextDecoder().decode(buffer.subarray(0, headerEnd)).split("\r\n");
    buffer = buffer.slice(headerEnd);
    const status = /^HTTP\/1\.1 (\d{3})/.exec(head[0]);
    if (!status || status[1] !== "101") throw new Error(`WebSocket handshake failed: ${head[0]}`);
    const headers = new Map();
    for (const line of head.slice(1)) {
      const i = line.indexOf(":");
      if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
    }
    const expected = native.base64Encode(native.digest("SHA-1", encoder.encode(key + GUID)), false);
    if (headers.get("sec-websocket-accept") !== expected) throw new Error("WebSocket handshake failed: bad Sec-WebSocket-Accept");
    if ((headers.get("upgrade") ?? "").toLowerCase() !== "websocket") throw new Error("WebSocket handshake failed: missing Upgrade header");
    const protocol = headers.get("sec-websocket-protocol") ?? "";
    if (protocol && !protocols.includes(protocol)) throw new Error(`WebSocket handshake failed: unexpected subprotocol ${protocol}`);
    if (headers.get("sec-websocket-extensions")) throw new Error("WebSocket handshake failed: server negotiated an extension");
    this.#protocol = protocol;

    if (this.#state !== CONNECTING) { this.#finish({ code: 1006, reason: "", wasClean: false }); return; }
    this.#state = OPEN;
    this.dispatchEvent(new Event("open"));
    await this.#readFrames(reader, buffer);
  }

  async #readFrames(reader, buffer) {
    let message = null; // { opcode, chunks: Uint8Array[], size }
    const need = async n => {
      while (buffer.length < n) {
        const { value, done } = await reader.read();
        if (done) return false;
        buffer = concat(buffer, value);
      }
      return true;
    };
    while (!this.#finished) {
      if (!await need(2)) break;
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      if (buffer[0] & 0x70) return this.#protocolError("reserved bits set");
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (!await need(4)) break;
        len = (buffer[2] << 8) | buffer[3];
        offset = 4;
      } else if (len === 127) {
        if (!await need(10)) break;
        const view = new DataView(buffer.buffer, buffer.byteOffset, 10);
        len = view.getUint32(2) * 2 ** 32 + view.getUint32(6);
        offset = 10;
      }
      if (len > 2 ** 31) return this.#protocolError("frame too large");
      const maskLen = masked ? 4 : 0;
      if (!await need(offset + maskLen + len)) break;
      let payload = buffer.slice(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buffer = buffer.slice(offset + maskLen + len);

      if (opcode >= 8) {
        if (!fin || len > 125) return this.#protocolError("invalid control frame");
        if (opcode === 8) {
          let code = 1005, reason = "";
          if (payload.length >= 2) {
            code = (payload[0] << 8) | payload[1];
            try { reason = new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(2)); }
            catch { return this.#protocolError("invalid close reason"); }
          }
          this.#closeInfo = { code, reason, wasClean: true };
          if (this.#state === OPEN) this.#state = CLOSING;
          this.#sendClose(code === 1005 ? undefined : code);
          await this.#writes;
          this.#finish(this.#closeInfo);
          return;
        }
        if (opcode === 9) this.#write(Promise.resolve(frame(10, payload)), 0);
        continue; // pong: ignore
      }

      if (opcode === 0) {
        if (!message) return this.#protocolError("unexpected continuation frame");
        message.chunks.push(payload);
        message.size += payload.length;
      } else if (opcode === 1 || opcode === 2) {
        if (message) return this.#protocolError("expected continuation frame");
        message = { opcode, chunks: [payload], size: payload.length };
      } else {
        return this.#protocolError(`unknown opcode ${opcode}`);
      }
      if (!fin) continue;

      let bytes = message.chunks.length === 1 ? message.chunks[0] : message.chunks.reduce(concat, new Uint8Array(0));
      const kind = message.opcode;
      message = null;
      let data;
      if (kind === 1) {
        try { data = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch { return this.#protocolError("invalid UTF-8 in text message", 1007); }
      } else {
        data = this.#binaryType === "arraybuffer" ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : new Blob([bytes]);
      }
      if (this.#state === OPEN) this.dispatchEvent(new MessageEvent("message", { data, origin: new URL(this.#url).origin }));
    }
    // Connection ended without a close frame.
    this.#finish(this.#closeInfo ?? { code: 1006, reason: "", wasClean: false }, this.#closeInfo ? null : this.#closeSent ? null : new Error("WebSocket connection closed abnormally"));
  }

  #protocolError(message, code = 1002) {
    this.#state = CLOSING;
    this.#sendClose(code);
    this.#writes.then(() => this.#finish({ code: 1006, reason: "", wasClean: false }, new Error(`WebSocket protocol error: ${message}`)));
  }

  #fail(err) {
    if (this.#finished) return;
    this.#finish({ code: 1006, reason: "", wasClean: false }, err);
  }

  #finish(info, error = null) {
    if (this.#finished) return;
    this.#finished = true;
    clearTimeout(this.#closeTimer);
    this.#state = CLOSED;
    this.#connectAbort.abort();
    this.#socket?.close();
    if (error) this.dispatchEvent(new ErrorEvent("error", { message: error.message ?? String(error), error }));
    this.dispatchEvent(new CloseEvent("close", info));
  }
}
