// URL and URLSearchParams. A pragmatic subset of the WHATWG URL standard:
// special schemes (http, https, ws, wss, ftp, file) get authority parsing,
// dot-segment normalization and default-port elision; other schemes keep an
// opaque path. IDNA/punycode host processing is not implemented.

const special = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443", "ftp:": "21", "file:": "" };

function encodeSet(str, extra) {
  let out = "";
  for (const ch of str) {
    const code = ch.codePointAt(0);
    if (code <= 0x20 || code >= 0x7f || extra.includes(ch)) {
      out += Array.from(new TextEncoder().encode(ch), b => "%" + b.toString(16).toUpperCase().padStart(2, "0")).join("");
    } else {
      out += ch;
    }
  }
  return out;
}
const encodePath = s => encodeSet(s, "\"#<>?`{}");
const encodeQuery = (s, isSpecial) => encodeSet(s, isSpecial ? "\"#<>'" : "\"#<>");
const encodeFragment = s => encodeSet(s, "\"<>`");
const encodeUserinfo = s => encodeSet(s, "\"#<>?`{}/:;=@[\\]^|");

function normalizePath(path, isSpecial) {
  if (isSpecial) path = path.replace(/\\/g, "/");
  const input = path.split("/");
  const out = [];
  for (let i = 0; i < input.length; i++) {
    const seg = input[i];
    const last = i === input.length - 1;
    if (seg === ".." || seg.toLowerCase() === "%2e%2e") {
      if (out.length > 1) out.pop();
      if (last) out.push("");
    } else if (seg === "." || seg.toLowerCase() === "%2e") {
      if (last) out.push("");
    } else {
      out.push(seg);
    }
  }
  let result = out.join("/");
  if (!result.startsWith("/")) result = "/" + result;
  return result;
}

const schemeRe = /^([a-zA-Z][a-zA-Z0-9+.\-]*):/;

function parseAbsolute(input) {
  const m = schemeRe.exec(input);
  if (!m) return null;
  const protocol = m[1].toLowerCase() + ":";
  let rest = input.slice(m[0].length);
  const record = { protocol, username: "", password: "", hostname: "", port: "", pathname: "", search: "", hash: "", opaque: false };

  const hashAt = rest.indexOf("#");
  if (hashAt >= 0) { record.hash = rest.slice(hashAt); rest = rest.slice(0, hashAt); }
  const queryAt = rest.indexOf("?");
  if (queryAt >= 0) { record.search = rest.slice(queryAt); rest = rest.slice(0, queryAt); }

  const isSpecial = protocol in special;
  if (isSpecial) rest = rest.replace(/\\/g, "/");
  if (protocol === "file:" ? rest.startsWith("//") : isSpecial || rest.startsWith("//")) {
    // file: keeps "///path" (empty host); other special schemes tolerate any slashes.
    rest = protocol === "file:" || !isSpecial ? rest.slice(2) : rest.replace(/^\/*/, "");
    const slash = rest.indexOf("/");
    let authority = slash >= 0 ? rest.slice(0, slash) : rest;
    record.pathname = slash >= 0 ? rest.slice(slash) : "";
    if (protocol === "file:" && /^[a-zA-Z]:$/.test(authority)) {
      record.pathname = "/" + authority + record.pathname;
      authority = "";
    }
    const at = authority.lastIndexOf("@");
    if (at >= 0) {
      const userinfo = authority.slice(0, at);
      authority = authority.slice(at + 1);
      const colon = userinfo.indexOf(":");
      record.username = encodeUserinfo(colon >= 0 ? userinfo.slice(0, colon) : userinfo);
      record.password = colon >= 0 ? encodeUserinfo(userinfo.slice(colon + 1)) : "";
    }
    const portMatch = /:(\d*)$/.exec(authority);
    if (portMatch && !authority.endsWith("]")) {
      record.port = portMatch[1];
      authority = authority.slice(0, -portMatch[0].length);
    }
    if (record.port !== "") {
      const n = Number(record.port);
      if (!Number.isInteger(n) || n > 65535) return null;
      record.port = String(n);
      if (special[protocol] === record.port) record.port = "";
    }
    record.hostname = isSpecial ? authority.toLowerCase() : authority;
    if (isSpecial && protocol !== "file:" && !record.hostname) return null;
    if (/[\s<>^|]/.test(record.hostname)) return null;
    if (isSpecial || record.pathname) record.pathname = normalizePath(record.pathname || "/", isSpecial);
    record.pathname = encodePath(record.pathname);
  } else if (protocol === "file:") {
    record.pathname = encodePath(normalizePath(rest, true));
  } else {
    record.opaque = !rest.startsWith("/");
    record.pathname = record.opaque ? encodeSet(rest, "") : encodePath(normalizePath(rest, false));
  }
  record.search = record.search === "?" ? "" : record.search && "?" + encodeQuery(record.search.slice(1), isSpecial);
  record.hash = record.hash === "#" ? "" : record.hash && "#" + encodeFragment(record.hash.slice(1));
  return record;
}

function resolveRelative(input, base) {
  const isSpecial = base.protocol in special;
  if (isSpecial) input = input.replace(/\\/g, "/");
  if (input.startsWith("//")) return parseAbsolute(base.protocol + input);
  if (base.opaque) {
    if (input.startsWith("#")) return { ...base, hash: input === "#" ? "" : "#" + encodeFragment(input.slice(1)) };
    return null;
  }
  const record = { ...base, search: base.search, hash: "" };
  let rest = input;
  const hashAt = rest.indexOf("#");
  if (hashAt >= 0) { record.hash = rest.slice(hashAt) === "#" ? "" : "#" + encodeFragment(rest.slice(hashAt + 1)); rest = rest.slice(0, hashAt); }
  const queryAt = rest.indexOf("?");
  let search = null;
  if (queryAt >= 0) { search = rest.slice(queryAt); rest = rest.slice(0, queryAt); }
  if (rest === "") {
    if (search !== null) record.search = search === "?" ? "" : "?" + encodeQuery(search.slice(1), isSpecial);
    return record;
  }
  record.search = search === null || search === "?" ? "" : "?" + encodeQuery(search.slice(1), isSpecial);
  const path = rest.startsWith("/") ? rest : base.pathname.slice(0, base.pathname.lastIndexOf("/") + 1) + rest;
  record.pathname = encodePath(normalizePath(path, isSpecial));
  return record;
}

export class URL {
  #r;
  #params = null;
  constructor(url, base) {
    const input = String(url).trim();
    let record = parseAbsolute(input);
    if (!record) {
      if (base === undefined) throw new TypeError(`Invalid URL: ${input}`);
      const baseRecord = base instanceof URL ? base.#r : parseAbsolute(String(base).trim());
      if (!baseRecord) throw new TypeError(`Invalid base URL: ${base}`);
      record = resolveRelative(input, baseRecord);
    }
    if (!record) throw new TypeError(`Invalid URL: ${input}`);
    this.#r = record;
  }
  static canParse(url, base) { try { new URL(url, base); return true; } catch { return false; } }
  static parse(url, base) { try { return new URL(url, base); } catch { return null; } }

  get protocol() { return this.#r.protocol; }
  set protocol(v) { const p = String(v).replace(/:.*$/, "").toLowerCase() + ":"; if (/^[a-z][a-z0-9+.\-]*:$/.test(p)) this.#r.protocol = p; }
  get username() { return this.#r.username; }
  set username(v) { this.#r.username = encodeUserinfo(String(v)); }
  get password() { return this.#r.password; }
  set password(v) { this.#r.password = encodeUserinfo(String(v)); }
  get hostname() { return this.#r.hostname; }
  set hostname(v) { if (!this.#r.opaque) this.#r.hostname = String(v).toLowerCase(); }
  get port() { return this.#r.port; }
  set port(v) {
    const s = String(v);
    if (s === "") { this.#r.port = ""; return; }
    const n = parseInt(s, 10);
    if (Number.isInteger(n) && n >= 0 && n <= 65535) this.#r.port = special[this.#r.protocol] === String(n) ? "" : String(n);
  }
  get host() { return this.#r.hostname + (this.#r.port ? ":" + this.#r.port : ""); }
  set host(v) { const [h, p = ""] = String(v).split(":"); this.hostname = h; this.port = p; }
  get origin() {
    const p = this.#r.protocol;
    return p in special && p !== "file:" ? `${p}//${this.host}` : "null";
  }
  get pathname() { return this.#r.pathname; }
  set pathname(v) { if (!this.#r.opaque) { const s = String(v); this.#r.pathname = encodePath(normalizePath(s.startsWith("/") ? s : "/" + s, this.#r.protocol in special)); } }
  get search() { return this.#r.search; }
  set search(v) {
    const s = String(v).replace(/^\?/, "");
    this.#r.search = s ? "?" + encodeQuery(s, this.#r.protocol in special) : "";
    if (this.#params) this.#params._replace(s);
  }
  get searchParams() {
    if (!this.#params) {
      this.#params = new URLSearchParams(this.#r.search);
      this.#params._attach(query => { this.#r.search = query ? "?" + query : ""; });
    }
    return this.#params;
  }
  get hash() { return this.#r.hash; }
  set hash(v) { const s = String(v).replace(/^#/, ""); this.#r.hash = s ? "#" + encodeFragment(s) : ""; }
  get href() {
    const r = this.#r;
    if (r.opaque) return `${r.protocol}${r.pathname}${r.search}${r.hash}`;
    const hasAuthority = r.protocol in special || r.hostname !== "" || r.protocol === "file:";
    const userinfo = r.username || r.password ? `${r.username}${r.password ? ":" + r.password : ""}@` : "";
    const authority = hasAuthority ? `//${userinfo}${this.host}` : "";
    return `${r.protocol}${authority}${r.pathname}${r.search}${r.hash}`;
  }
  set href(v) { this.#r = new URL(v).#r; this.#params = null; }
  toString() { return this.href; }
  toJSON() { return this.href; }
  [Symbol.for("cottontail.inspect")]() { return `URL { ${JSON.stringify(this.href)} }`; }
}

const formEncode = s => encodeURIComponent(s).replace(/%20/g, "+").replace(/[!'()~]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const formDecode = s => {
  try { return decodeURIComponent(s.replace(/\+/g, " ")); }
  catch { return s.replace(/\+/g, " "); }
};

export class URLSearchParams {
  #list = [];
  #onUpdate = null;
  constructor(init = "") {
    if (init instanceof URLSearchParams) this.#list = init.#list.map(([k, v]) => [k, v]);
    else if (typeof init === "object" && init !== null) {
      if (typeof init[Symbol.iterator] === "function") {
        for (const pair of init) {
          const [k, v, ...extra] = pair;
          if (extra.length || pair.length !== 2) throw new TypeError("URLSearchParams: each pair must have two items");
          this.#list.push([String(k), String(v)]);
        }
      } else {
        for (const k of Object.keys(init)) this.#list.push([k, String(init[k])]);
      }
    } else this._replace(String(init));
  }
  _replace(query) {
    this.#list = [];
    for (const part of query.replace(/^\?/, "").split("&")) {
      if (!part) continue;
      const eq = part.indexOf("=");
      this.#list.push(eq >= 0 ? [formDecode(part.slice(0, eq)), formDecode(part.slice(eq + 1))] : [formDecode(part), ""]);
    }
  }
  _attach(fn) { this.#onUpdate = fn; }
  #update() { this.#onUpdate?.(this.toString()); }
  get size() { return this.#list.length; }
  append(k, v) { this.#list.push([String(k), String(v)]); this.#update(); }
  delete(k, v) {
    k = String(k);
    this.#list = this.#list.filter(([a, b]) => a !== k || (v !== undefined && b !== String(v)));
    this.#update();
  }
  get(k) { const e = this.#list.find(([a]) => a === String(k)); return e ? e[1] : null; }
  getAll(k) { return this.#list.filter(([a]) => a === String(k)).map(([, b]) => b); }
  has(k, v) { return this.#list.some(([a, b]) => a === String(k) && (v === undefined || b === String(v))); }
  set(k, v) {
    k = String(k);
    const i = this.#list.findIndex(([a]) => a === k);
    if (i < 0) this.#list.push([k, String(v)]);
    else { this.#list[i][1] = String(v); this.#list = this.#list.filter(([a], j) => a !== k || j === i); }
    this.#update();
  }
  sort() { this.#list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)); this.#update(); }
  forEach(fn, thisArg) { for (const [k, v] of this.#list) fn.call(thisArg, v, k, this); }
  *keys() { for (const [k] of this.#list) yield k; }
  *values() { for (const [, v] of this.#list) yield v; }
  *entries() { for (const [k, v] of this.#list) yield [k, v]; }
  [Symbol.iterator]() { return this.entries(); }
  toString() { return this.#list.map(([k, v]) => `${formEncode(k)}=${formEncode(v)}`).join("&"); }
  [Symbol.for("cottontail.inspect")]() { return `URLSearchParams { ${this.#list.map(([k, v]) => `${JSON.stringify(k)} => ${JSON.stringify(v)}`).join(", ")} }`; }
}
