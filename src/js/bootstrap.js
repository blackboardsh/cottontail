// Installs web-standard globals. Runs before the user's entry module.
import { native } from "cottontail:internal";
import { format } from "cottontail:_inspect";
import { EventTarget, Event, CustomEvent, AbortController, AbortSignal, DOMException, reportError } from "cottontail:_events";
import { TextEncoder, TextDecoder, atob, btoa } from "cottontail:_encoding";
import { URL, URLSearchParams } from "cottontail:_url";
import { crypto, CryptoKey } from "cottontail:_crypto";
import { Intl, installDateMethods } from "cottontail:_intl";
import { fetch, Headers, Request, Response, Blob, File, FormData } from "cottontail:_fetch";
import * as streams from "cottontail:_streams";
import { WebSocket, MessageEvent, CloseEvent, ErrorEvent } from "cottontail:_websocket";

const define = (name, value) => Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });

define("DOMException", DOMException);
define("EventTarget", EventTarget);
define("Event", Event);
define("CustomEvent", CustomEvent);
define("AbortController", AbortController);
define("AbortSignal", AbortSignal);
define("reportError", reportError);
define("TextEncoder", TextEncoder);
define("TextDecoder", TextDecoder);
define("atob", atob);
define("btoa", btoa);
define("URL", URL);
define("URLSearchParams", URLSearchParams);
define("crypto", crypto);
define("CryptoKey", CryptoKey);
define("Intl", Intl);
installDateMethods();

// ---- timers
const timerArgs = (fn, args) => {
  if (typeof fn !== "function") throw new TypeError("Callback must be a function");
  return args.length ? () => fn(...args) : fn;
};
define("setTimeout", (fn, ms = 0, ...args) => native.timerStart(timerArgs(fn, args), Number(ms) || 0, false));
define("setInterval", (fn, ms = 0, ...args) => native.timerStart(timerArgs(fn, args), Number(ms) || 0, true));
define("setImmediate", (fn, ...args) => native.timerStart(timerArgs(fn, args), 0, false));
define("clearTimeout", id => { if (id) native.timerClear(id); });
define("clearInterval", id => { if (id) native.timerClear(id); });
define("clearImmediate", id => { if (id) native.timerClear(id); });

// ---- console
const counts = new Map();
const timers = new Map();
let groupIndent = "";
const write = (fd, args) => {
  const text = format(...args);
  native.print(fd, (groupIndent ? text.replace(/^/gm, groupIndent) : text) + "\n");
};
const console = {
  log: (...a) => write(1, a),
  info: (...a) => write(1, a),
  debug: (...a) => write(1, a),
  warn: (...a) => write(2, a),
  error: (...a) => write(2, a),
  trace: (...a) => write(2, [format("Trace:", ...a) + "\n" + (new Error().stack ?? "").split("\n").slice(1).join("\n")]),
  dir: value => write(1, [value]),
  assert: (cond, ...a) => { if (!cond) write(2, ["Assertion failed" + (a.length ? ":" : ""), ...a]); },
  count: (label = "default") => { const n = (counts.get(label) ?? 0) + 1; counts.set(label, n); write(1, [`${label}: ${n}`]); },
  countReset: (label = "default") => counts.delete(label),
  time: (label = "default") => timers.set(label, performance.now()),
  timeLog: (label = "default", ...a) => write(1, [`${label}: ${(performance.now() - (timers.get(label) ?? 0)).toFixed(3)}ms`, ...a]),
  timeEnd: (label = "default") => { write(1, [`${label}: ${(performance.now() - (timers.get(label) ?? 0)).toFixed(3)}ms`]); timers.delete(label); },
  group: (...a) => { if (a.length) write(1, a); groupIndent += "  "; },
  groupEnd: () => { groupIndent = groupIndent.slice(2); },
  table: data => write(1, [data]),
};
console.groupCollapsed = console.group;
define("console", console);

// ---- structuredClone (data only: no functions, DOM objects or transfer)
function clone(value, seen) {
  if (typeof value !== "object" || value === null) {
    if (typeof value === "function" || typeof value === "symbol") throw new DOMException(`${typeof value} could not be cloned`, "DataCloneError");
    return value;
  }
  if (seen.has(value)) return seen.get(value);
  let out;
  if (value instanceof Date) out = new Date(value.getTime());
  else if (value instanceof RegExp) out = new RegExp(value.source, value.flags);
  else if (value instanceof ArrayBuffer) out = value.slice(0);
  else if (ArrayBuffer.isView(value)) out = new value.constructor(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  else if (value instanceof Map) { out = new Map(); seen.set(value, out); for (const [k, v] of value) out.set(clone(k, seen), clone(v, seen)); return out; }
  else if (value instanceof Set) { out = new Set(); seen.set(value, out); for (const v of value) out.add(clone(v, seen)); return out; }
  else if (value instanceof Error) { out = new (globalThis[value.name] ?? Error)(value.message); if (value.stack) out.stack = value.stack; }
  else if (Array.isArray(value)) { out = []; seen.set(value, out); for (let i = 0; i < value.length; i++) out[i] = clone(value[i], seen); return out; }
  else {
    out = {};
    seen.set(value, out);
    for (const k of Object.keys(value)) out[k] = clone(value[k], seen);
    return out;
  }
  seen.set(value, out);
  return out;
}
define("structuredClone", value => clone(value, new Map()));

// ---- navigator
const info = native.info();
define("navigator", Object.freeze({ userAgent: `cottontail/${info.version}`, platform: info.platform, hardwareConcurrency: 1, language: "en-US" }));

// ---- fetch
define("fetch", fetch);
define("Headers", Headers);
define("Request", Request);
define("Response", Response);
define("Blob", Blob);
define("File", File);
define("FormData", FormData);

// ---- streams
for (const name of [
  "ReadableStream", "ReadableStreamDefaultReader", "ReadableStreamDefaultController",
  "WritableStream", "WritableStreamDefaultWriter", "WritableStreamDefaultController",
  "TransformStream", "TextEncoderStream", "TextDecoderStream",
  "CountQueuingStrategy", "ByteLengthQueuingStrategy",
]) define(name, streams[name]);

// ---- WebSocket
define("WebSocket", WebSocket);
define("MessageEvent", MessageEvent);
define("CloseEvent", CloseEvent);
define("ErrorEvent", ErrorEvent);
