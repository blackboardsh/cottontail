// Value formatting for console output. Intentionally small: readable output
// for plain data, errors, collections and typed arrays.

const MAX_DEPTH = 4;
const MAX_ITEMS = 100;
const identifier = /^[A-Za-z_$][\w$]*$/;

function quote(s) {
  return JSON.stringify(s).replace(/^"|"$/g, "'").replace(/\\"/g, '"').replace(/'/g, (m, i, all) => (i === 0 || i === all.length - 1) ? "'" : "\\'");
}

function key(k) {
  return typeof k === "symbol" ? `[${k.toString()}]` : identifier.test(k) ? k : quote(k);
}

function constructorName(value) {
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === null) return "[Object: null prototype]";
    const name = proto?.constructor?.name;
    return typeof name === "string" ? name : "Object";
  } catch {
    return "Object";
  }
}

function formatError(err, seen, depth) {
  let text = err.stack ? `${err.name ?? "Error"}: ${err.message}\n${String(err.stack).trimEnd()}` : String(err);
  const extra = Object.keys(err).filter(k => k !== "stack" && k !== "message");
  if (extra.length) {
    const props = extra.map(k => `${key(k)}: ${inspectValue(err[k], seen, depth + 1)}`);
    text += ` { ${props.join(", ")} }`;
  }
  if (err.cause !== undefined) text += `\n  [cause]: ${inspectValue(err.cause, seen, depth + 1)}`;
  return text;
}

function wrap(open, items, close, indent) {
  if (items.length === 0) return `${open}${close}`;
  const oneLine = `${open} ${items.join(", ")} ${close}`;
  if (oneLine.length <= 72 && !items.some(i => i.includes("\n"))) return oneLine;
  const pad = "  ".repeat(indent + 1);
  return `${open}\n${items.map(i => pad + i.replace(/\n/g, "\n" + pad)).join(",\n")}\n${"  ".repeat(indent)}${close}`;
}

function inspectValue(value, seen, depth) {
  switch (typeof value) {
    case "string": return depth === 0 ? value : quote(value);
    case "number": return Object.is(value, -0) ? "-0" : String(value);
    case "bigint": return `${value}n`;
    case "boolean": case "undefined": return String(value);
    case "symbol": return value.toString();
    case "function": {
      const name = value.name ? `: ${value.name}` : " (anonymous)";
      const isClass = /^class\b/.test(Function.prototype.toString.call(value));
      return `[${isClass ? "class" : "Function"}${name}]`;
    }
  }
  if (value === null) return "null";
  if (seen.includes(value)) return "[Circular]";
  if (value instanceof Error) return formatError(value, seen, depth);
  if (value instanceof Date) return isNaN(value) ? "Invalid Date" : value.toISOString();
  if (value instanceof RegExp) return String(value);
  if (value instanceof Promise) return "Promise { <pending> }";
  if (value instanceof WeakMap || value instanceof WeakSet) return `${constructorName(value)} { <items unknown> }`;
  if (depth > MAX_DEPTH) return Array.isArray(value) ? "[Array]" : `[${constructorName(value)}]`;

  seen.push(value);
  try {
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ITEMS).map(v => inspectValue(v, seen, depth + 1));
      if (value.length > MAX_ITEMS) items.push(`... ${value.length - MAX_ITEMS} more items`);
      return wrap("[", items, "]", depth);
    }
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
      const items = Array.from(value.slice(0, MAX_ITEMS), v => inspectValue(v, seen, depth + 1));
      if (value.length > MAX_ITEMS) items.push(`... ${value.length - MAX_ITEMS} more items`);
      return `${constructorName(value)}(${value.length}) ${wrap("[", items, "]", depth)}`;
    }
    if (value instanceof ArrayBuffer) return `ArrayBuffer { byteLength: ${value.byteLength} }`;
    if (value instanceof Map) {
      const items = [...value].slice(0, MAX_ITEMS).map(([k, v]) => `${inspectValue(k, seen, depth + 1)} => ${inspectValue(v, seen, depth + 1)}`);
      return `Map(${value.size}) ${wrap("{", items, "}", depth)}`;
    }
    if (value instanceof Set) {
      const items = [...value].slice(0, MAX_ITEMS).map(v => inspectValue(v, seen, depth + 1));
      return `Set(${value.size}) ${wrap("{", items, "}", depth)}`;
    }
    const custom = value[Symbol.for("cottontail.inspect")];
    if (typeof custom === "function") return custom.call(value, depth);

    const name = constructorName(value);
    const keys = [...Object.keys(value), ...Object.getOwnPropertySymbols(value).filter(s => Object.prototype.propertyIsEnumerable.call(value, s))];
    const items = keys.slice(0, MAX_ITEMS).map(k => {
      const d = Object.getOwnPropertyDescriptor(value, k);
      const v = d && (d.get || d.set) ? (d.get && d.set ? "[Getter/Setter]" : d.get ? "[Getter]" : "[Setter]") : inspectValue(value[k], seen, depth + 1);
      return `${key(k)}: ${v}`;
    });
    if (keys.length > MAX_ITEMS) items.push(`... ${keys.length - MAX_ITEMS} more properties`);
    const prefix = name === "Object" ? "" : `${name} `;
    return prefix + wrap("{", items, "}", depth);
  } finally {
    seen.pop();
  }
}

export function inspect(value) {
  return inspectValue(value, [], typeof value === "string" ? 1 : 0);
}

// console.log formatting with %s %d %i %f %j %o %O %c %% substitutions.
export function format(...args) {
  if (args.length === 0) return "";
  let first = args[0];
  let rest = 1;
  let out = "";
  if (typeof first === "string" && first.includes("%")) {
    out = first.replace(/%[sdifjoOc%]/g, token => {
      if (token === "%%") return "%";
      if (rest >= args.length) return token;
      const a = args[rest++];
      switch (token) {
        case "%s": return typeof a === "string" ? a : inspectValue(a, [], 1);
        case "%d": case "%i": return typeof a === "bigint" ? `${a}n` : String(token === "%i" ? parseInt(a) : Number(a));
        case "%f": return String(parseFloat(a));
        case "%j": try { return JSON.stringify(a); } catch { return "[Circular]"; }
        case "%c": return "";
        default: return inspectValue(a, [], 1);
      }
    });
  } else {
    out = inspectValue(first, [], 0);
  }
  for (; rest < args.length; rest++) out += " " + inspectValue(args[rest], [], 0);
  return out;
}
