// A port of Dash's Scripts runner (platform-apps/scripts/src/runner.js) to
// cottontail. Dash owns the real runner; this example shows the runtime
// provides everything it needs.
//
// Protocol: newline-delimited JSON. The host writes to our stdin, we write to
// stdout.
//   host -> runner  {type:"start", machineId, source, id}   (in-memory script)
//                   {type:"start", machineId, url}          (script file)
//                   {type:"response", id, ok, value | error}
//   runner -> host  {type:"log", level, text} {type:"progress", message, completed, total}
//                   {type:"call", id, method, params}
//                   {type:"done", result} {type:"failed", error}
import { stdin, stdout, stderr, exit } from "cottontail:process";
import { toFileURL } from "cottontail:path";
import { evaluate } from "cottontail:module";

const write = stdout.write.bind(stdout);
const postMessage = message => write(JSON.stringify(message) + "\n");
const printable = value => {
  try { return typeof value === "string" ? value : JSON.stringify(value); } catch { return String(value); }
};

// Script output becomes log events; the real stdout carries the protocol.
const counts = new Map();
const timers = new Map();
let indent = "";
const log = (level, args) => postMessage({ type: "log", level, text: (indent + args.map(printable).join(" ")).slice(0, 16384) });
for (const level of ["log", "info", "warn", "error", "debug"]) {
  console[level] = (...args) => log(level, args);
}
// These methods normally write directly through the runtime's native console
// sink, so replacing stdout.write alone does not capture them.
console.dir = console.table = value => log("log", [value]);
console.trace = (...args) => log("error", ["Trace:", ...args, new Error().stack]);
console.assert = (condition, ...args) => { if (!condition) log("error", ["Assertion failed:", ...args]); };
console.count = (label = "default") => {
  label = String(label);
  const count = (counts.get(label) ?? 0) + 1;
  counts.set(label, count);
  log("log", [`${label}: ${count}`]);
};
console.countReset = (label = "default") => counts.delete(String(label));
console.time = (label = "default") => timers.set(String(label), performance.now());
console.timeLog = (label = "default", ...args) => {
  label = String(label);
  log("log", [`${label}: ${(performance.now() - (timers.get(label) ?? 0)).toFixed(3)}ms`, ...args]);
};
console.timeEnd = (label = "default") => { console.timeLog(label); timers.delete(String(label)); };
console.group = console.groupCollapsed = (...args) => { if (args.length) log("log", args); indent += "  "; };
console.groupEnd = () => { indent = indent.slice(2); };
for (const [stream, level] of [[stdout, "stdout"], [stderr, "stderr"]]) {
  const decoder = new TextDecoder();
  stream.write = chunk => {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    for (let offset = 0; offset < text.length; offset += 16384) postMessage({ type: "log", level, text: text.slice(offset, offset + 16384) });
    return true;
  };
  // pipeTo(stdout.writable) must use the same protocol writer as stdout.write.
  const writable = new WritableStream({ write: chunk => { stream.write(chunk); } });
  Object.defineProperty(stream, "writable", { get: () => writable });
}

const pending = new Map();
let sequence = 0;
function call(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    postMessage({ type: "call", id, method, params });
  });
}

async function start(data) {
  const dash = Object.freeze({
    machineId: data.machineId,
    tools: Object.freeze({ list: () => call("list", {}), call: (name, args = {}) => call("call", { name, args }) }),
    progress: (message, completed, total) => postMessage({ type: "progress", message: String(message), completed, total }),
  });
  try {
    const script = data.source !== undefined
      ? await evaluate(data.source, { name: `workflow:${data.id ?? "script"}` })
      : await import(toFileURL(data.url).href);
    if (typeof script.default !== "function") throw new Error("Export a default async function that accepts dash.");
    const result = await script.default(dash);
    postMessage({ type: "done", result: result === undefined ? null : JSON.parse(JSON.stringify(result)) });
  } catch (error) {
    postMessage({ type: "failed", error: error?.stack ? `${error.name}: ${error.message}\n${error.stack}` : String(error) });
  }
}

for await (const line of stdin.lines()) {
  if (!line.trim()) continue;
  const data = JSON.parse(line);
  if (data.type === "response") {
    const p = pending.get(data.id);
    if (!p) continue;
    pending.delete(data.id);
    data.ok ? p.resolve(data.value) : p.reject(new Error(data.error));
  } else if (data.type === "start") {
    start(data); // not awaited: responses must keep flowing while it runs
  }
}
exit(0);
