// cottontail:path — POSIX path helpers (Windows separators are normalized to "/").
import { native } from "cottontail:internal";

const info = native.info();
export const sep = "/";
export const delimiter = info.platform === "win32" ? ";" : ":";

const fix = p => (info.platform === "win32" ? String(p).replace(/\\/g, "/") : String(p));

export function isAbsolute(p) {
  p = fix(p);
  return p.startsWith("/") || /^[A-Za-z]:\//.test(p);
}

export function normalize(p) {
  p = fix(p);
  if (p === "") return ".";
  const absolute = p.startsWith("/");
  const trailing = p.endsWith("/");
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
    } else out.push(seg);
  }
  let result = (absolute ? "/" : "") + out.join("/");
  if (trailing && out.length) result += "/";
  return result || (absolute ? "/" : ".");
}

export function join(...parts) {
  const joined = parts.map(fix).filter(Boolean).join("/");
  return normalize(joined);
}

export function resolve(...parts) {
  let result = "";
  for (let i = parts.length - 1; i >= 0 && !isAbsolute(result); i--) {
    const p = fix(parts[i]);
    if (p) result = result ? `${p}/${result}` : p;
  }
  if (!isAbsolute(result)) result = `${fix(info.cwd)}/${result}`;
  const n = normalize(result);
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

export function dirname(p) {
  p = fix(p);
  if (!p) return ".";
  const trimmed = p.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const i = trimmed.lastIndexOf("/");
  if (i < 0) return ".";
  return i === 0 ? "/" : trimmed.slice(0, i);
}

export function basename(p, ext) {
  const trimmed = fix(p).replace(/\/+$/, "");
  let base = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  if (ext && base.endsWith(ext) && base !== ext) base = base.slice(0, -ext.length);
  return base;
}

export function extname(p) {
  const base = basename(p);
  const i = base.lastIndexOf(".");
  return i <= 0 ? "" : base.slice(i);
}

export function relative(from, to) {
  const a = resolve(from).split("/").filter(Boolean);
  const b = resolve(to).split("/").filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill(".."), ...b.slice(i)].join("/");
}

export function parse(p) {
  const root = isAbsolute(p) ? "/" : "";
  const base = basename(p);
  const ext = extname(p);
  return { root, dir: dirname(p), base, ext, name: ext ? base.slice(0, -ext.length) : base };
}

export function format({ dir = "", root = "", base, name = "", ext = "" }) {
  const file = base ?? name + ext;
  const d = dir || root;
  return d ? (d.endsWith("/") ? d + file : `${d}/${file}`) : file;
}

export function toFileURL(p) {
  return new URL("file://" + resolve(p).split("/").map(encodeURIComponent).join("/"));
}

export function fromFileURL(url) {
  const u = url instanceof URL ? url : new URL(url);
  if (u.protocol !== "file:") throw new TypeError("Expected a file: URL");
  return decodeURIComponent(u.pathname);
}
