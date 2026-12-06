import { native } from "cottontail:internal";
import { DOMException } from "cottontail:_events";

const toBytes = input => {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError("Expected an ArrayBuffer or ArrayBufferView");
};

export class TextEncoder {
  get encoding() { return "utf-8"; }
  encode(input = "") { return native.utf8Encode(String(input)); }
  encodeInto(input, dest) {
    let read = 0, written = 0;
    for (const ch of String(input)) {
      const cp = ch.codePointAt(0);
      const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (written + size > dest.length) break;
      if (size === 1) dest[written] = cp; else dest.set(native.utf8Encode(ch), written);
      written += size;
      read += ch.length;
    }
    return { read, written };
  }
}

// Number of bytes at the end of `bytes` that start an incomplete sequence.
function incompleteTail(bytes) {
  for (let i = 1; i <= Math.min(3, bytes.length); i++) {
    const b = bytes[bytes.length - i];
    if ((b & 0xc0) === 0x80) continue; // continuation byte
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return need > i ? i : 0;
  }
  return 0;
}

export class TextDecoder {
  #fatal; #ignoreBOM; #pending = null; #bomSeen = false;
  constructor(label = "utf-8", options = {}) {
    const name = String(label).trim().toLowerCase();
    if (name !== "utf-8" && name !== "utf8" && name !== "unicode-1-1-utf-8") {
      throw new RangeError(`TextDecoder: unsupported encoding '${label}' (only utf-8)`);
    }
    this.#fatal = !!options.fatal;
    this.#ignoreBOM = !!options.ignoreBOM;
  }
  get encoding() { return "utf-8"; }
  get fatal() { return this.#fatal; }
  get ignoreBOM() { return this.#ignoreBOM; }
  decode(input, options = {}) {
    let bytes = input === undefined ? new Uint8Array(0) : toBytes(input);
    if (this.#pending) {
      const merged = new Uint8Array(this.#pending.length + bytes.length);
      merged.set(this.#pending);
      merged.set(bytes, this.#pending.length);
      bytes = merged;
      this.#pending = null;
    }
    if (options.stream) {
      const tail = incompleteTail(bytes);
      if (tail) {
        this.#pending = bytes.slice(bytes.length - tail);
        bytes = bytes.subarray(0, bytes.length - tail);
      }
    }
    let text = native.utf8Decode(bytes, this.#fatal);
    if (text.length && !this.#bomSeen) {
      this.#bomSeen = true;
      if (!this.#ignoreBOM && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    if (!options.stream) this.#bomSeen = false;
    return text;
  }
}

export function btoa(data) {
  const s = String(data);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code > 0xff) throw new DOMException("btoa: string contains characters outside of Latin1", "InvalidCharacterError");
    bytes[i] = code;
  }
  return native.base64Encode(bytes, false);
}

export function atob(data) {
  let bytes;
  try { bytes = native.base64Decode(String(data), false); }
  catch { throw new DOMException("atob: invalid base64", "InvalidCharacterError"); }
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return out;
}

/** Base64 helpers on bytes (exported from cottontail:encoding... via globals). */
export const base64 = {
  encode: (bytes, { url = false } = {}) => native.base64Encode(typeof bytes === "string" ? bytes : toBytes(bytes), url),
  decode: (text, { url = false } = {}) => native.base64Decode(String(text), url),
};

export const hex = {
  encode: bytes => Array.from(toBytes(bytes), b => b.toString(16).padStart(2, "0")).join(""),
  decode: text => {
    const s = String(text);
    if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new TypeError("invalid hex string");
    const out = new Uint8Array(s.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  },
};
