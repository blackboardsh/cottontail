// A small Intl: DateTimeFormat with full time zone support, en-US output only.
//
// Time zones come from the system tz database (TZif files under $TZDIR or
// /usr/share/zoneinfo), including the POSIX rule each file ends with for dates
// past its last transition. UTC and fixed offsets ("+05:30") always work.
// Windows needs a host-provided TZif database via TZDIR; without one only
// UTC and fixed offsets are available, and the default zone is UTC.
// Other locales resolve to en-US; other Intl services are not provided.
import { native } from "cottontail:internal";

const info = native.info();
const env = info.env;
const zoneDir = (env.TZDIR || "/usr/share/zoneinfo").replace(/\/$/, "");

// ---------------------------------------------------------------- tz database

function parseTzif(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b[0] !== 0x54 || b[1] !== 0x5a || b[2] !== 0x69 || b[3] !== 0x66) throw new Error("not a TZif file");
  const version = b[4];
  const header = o => ({
    isutcnt: dv.getUint32(o + 20), isstdcnt: dv.getUint32(o + 24), leapcnt: dv.getUint32(o + 28),
    timecnt: dv.getUint32(o + 32), typecnt: dv.getUint32(o + 36), charcnt: dv.getUint32(o + 40),
  });
  let h = header(0), o = 44, size = 4;
  if (version >= 0x32) {
    o += h.timecnt * 5 + h.typecnt * 6 + h.charcnt + h.leapcnt * 8 + h.isstdcnt + h.isutcnt;
    h = header(o);
    o += 44;
    size = 8;
  }
  const times = [];
  for (let i = 0; i < h.timecnt; i++, o += size) times.push(size === 8 ? Number(dv.getBigInt64(o)) : dv.getInt32(o));
  const indices = b.slice(o, o + h.timecnt);
  o += h.timecnt;
  const raw = [];
  for (let i = 0; i < h.typecnt; i++, o += 6) raw.push([dv.getInt32(o), b[o + 4], b[o + 5]]);
  const chars = b.subarray(o, o + h.charcnt);
  o += h.charcnt + h.leapcnt * (size + 4) + h.isstdcnt + h.isutcnt;
  const abbr = i => { let e = i; while (e < chars.length && chars[e]) e++; return String.fromCharCode(...chars.subarray(i, e)); };
  const types = raw.map(([offset, dst, ai]) => ({ offset, dst: !!dst, abbr: abbr(ai) }));
  let rule = null;
  if (version >= 0x32 && b[o] === 0x0a) {
    const end = b.indexOf(0x0a, o + 1);
    const tz = String.fromCharCode(...b.subarray(o + 1, end < 0 ? b.length : end));
    if (tz) rule = parsePosixTz(tz);
  }
  return { times, indices, types, rule };
}

/** POSIX TZ string, e.g. "EST5EDT,M3.2.0,M11.1.0" or "<+0530>-5:30". */
function parsePosixTz(s) {
  let i = 0;
  const name = () => {
    if (s[i] === "<") { const j = s.indexOf(">", i); const n = s.slice(i + 1, j); i = j + 1; return n; }
    const m = /^[A-Za-z]+/.exec(s.slice(i));
    if (!m) throw new Error(`bad TZ string ${s}`);
    i += m[0].length;
    return m[0];
  };
  const time = () => {
    const m = /^([+-]?)(\d{1,3})(?::(\d{1,2}))?(?::(\d{1,2}))?/.exec(s.slice(i));
    if (!m) throw new Error(`bad TZ string ${s}`);
    i += m[0].length;
    const v = Number(m[2]) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
    return m[1] === "-" ? -v : v;
  };
  const date = () => {
    let m;
    if ((m = /^M(\d+)\.(\d)\.(\d)/.exec(s.slice(i)))) { i += m[0].length; return { kind: "M", month: +m[1], week: +m[2], day: +m[3] }; }
    if ((m = /^J(\d+)/.exec(s.slice(i)))) { i += m[0].length; return { kind: "J", n: +m[1] }; }
    m = /^(\d+)/.exec(s.slice(i));
    i += m[0].length;
    return { kind: "N", n: +m[1] };
  };
  const rule = {};
  rule.std = name();
  rule.stdOffset = -time(); // POSIX offsets are positive west of UTC
  if (i >= s.length) return rule;
  rule.dst = name();
  rule.dstOffset = i < s.length && s[i] !== "," ? -time() : rule.stdOffset + 3600;
  const transition = () => {
    i++; // ","
    const d = date();
    let t = 7200;
    if (s[i] === "/") { i++; t = time(); }
    return { ...d, time: t };
  };
  rule.start = transition();
  rule.end = transition();
  return rule;
}

const isLeap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/** Seconds since the epoch of local midnight + `time` on a rule's day, for `offset`. */
function ruleInstant(r, year, offset) {
  let day; // 0-based day of year
  if (r.kind === "J") day = r.n - 1 + (isLeap(year) && r.n >= 60 ? 1 : 0);
  else if (r.kind === "N") day = r.n;
  else {
    const first = Date.UTC(year, r.month - 1, 1);
    const dow = new Date(first).getUTCDay();
    let d = 1 + ((r.day - dow + 7) % 7) + (r.week - 1) * 7;
    const days = new Date(Date.UTC(year, r.month, 0)).getUTCDate();
    while (d > days) d -= 7;
    return (Date.UTC(year, r.month - 1, d) / 1000) + r.time - offset;
  }
  return Date.UTC(year, 0, 1) / 1000 + day * 86400 + r.time - offset;
}

function ruleAt(rule, t) {
  const std = { offset: rule.stdOffset, dst: false, abbr: rule.std };
  if (!rule.dst) return std;
  const dst = { offset: rule.dstOffset, dst: true, abbr: rule.dst };
  const year = new Date((t + rule.stdOffset) * 1000).getUTCFullYear();
  const start = ruleInstant(rule.start, year, rule.stdOffset);
  const end = ruleInstant(rule.end, year, rule.dstOffset);
  const inDst = start < end ? t >= start && t < end : !(t >= end && t < start);
  return inDst ? dst : std;
}

const zones = new Map();

/** A zone: { id, at(seconds) → { offset, dst, abbr } }. Throws RangeError if unknown. */
function zone(name) {
  const key = String(name);
  const cached = zones.get(key.toLowerCase());
  if (cached) return cached;
  let z;
  const upper = key.toUpperCase();
  const fixed = /^([+-])(\d{2}):?(\d{2})$/.exec(key);
  if (["UTC", "ETC/UTC", "GMT", "ETC/GMT", "Z", "ZULU", "UNIVERSAL", "ETC/UNIVERSAL", "ETC/ZULU"].includes(upper)) {
    z = { id: "UTC", at: () => ({ offset: 0, dst: false, abbr: "UTC" }) };
  } else if (fixed) {
    const offset = (fixed[1] === "-" ? -1 : 1) * (Number(fixed[2]) * 3600 + Number(fixed[3]) * 60);
    if (Number(fixed[2]) > 23 || Number(fixed[3]) > 59) throw invalidZone(key);
    const id = `${fixed[1]}${fixed[2]}:${fixed[3]}`;
    z = { id, at: () => ({ offset, dst: false, abbr: null }) };
  } else {
    if (!/^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(key)) throw invalidZone(key);
    const canonical = canonicalName(key);
    let data;
    try { data = parseTzif(native.fsSync("readFile", `${zoneDir}/${canonical}`)); }
    catch { throw invalidZone(key); }
    const { times, indices, types, rule } = data;
    const first = types.find(t => !t.dst) ?? types[0];
    z = {
      id: canonical,
      at(t) {
        if (times.length === 0 || t < times[0]) return times.length === 0 && rule ? ruleAt(rule, t) : first;
        let lo = 0, hi = times.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (times[mid] <= t) lo = mid; else hi = mid - 1;
        }
        if (lo === times.length - 1 && rule) return ruleAt(rule, t);
        return types[indices[lo]];
      },
    };
  }
  zones.set(key.toLowerCase(), z);
  return z;
}

const invalidZone = name => new RangeError(`Invalid time zone specified: ${name}`);

/** Restores the canonical capitalization of a zone name ("america/new_york"). */
function canonicalName(name) {
  const parts = name.split("/");
  let dir = zoneDir;
  const out = [];
  for (const part of parts) {
    let entries = [];
    try { entries = native.fsSync("readDir", dir).map(e => e.name); } catch {}
    const match = entries.find(e => e === part) ?? entries.find(e => e.toLowerCase() === part.toLowerCase()) ?? part;
    out.push(match);
    dir += `/${match}`;
  }
  return out.join("/");
}

let systemZone;
/** The process's time zone: $TZ, then /etc/localtime, then /etc/timezone, else UTC. */
function defaultZone() {
  if (systemZone) return systemZone;
  const candidates = [];
  if (env.TZ) candidates.push(env.TZ.replace(/^:/, "").replace(new RegExp(`^${zoneDir}/`), ""));
  try {
    const target = native.fsSync("realPath", "/etc/localtime");
    const m = /zoneinfo\/(.+)$/.exec(target);
    if (m) candidates.push(m[1]);
  } catch {}
  try { candidates.push(native.fsSync("readText", "/etc/timezone").trim()); } catch {}
  for (const c of candidates) {
    try { return (systemZone = zone(c).id); } catch {}
  }
  return (systemZone = "UTC");
}

/** IANA zone names ("Area/Location") found in the tz database, plus "UTC". */
function listZones() {
  const out = [];
  const walk = (dir, prefix, depth) => {
    let entries;
    try { entries = native.fsSync("readDir", dir); } catch { return; }
    for (const { name, type } of entries) {
      if (!/^[A-Z][A-Za-z0-9_+-]*$/.test(name)) continue;
      if (depth === 0 && ["Etc", "SystemV", "US", "Mideast", "Brazil", "Canada", "Chile", "Mexico"].includes(name)) continue;
      const path = `${dir}/${name}`;
      let kind = type;
      if (kind === "symlink") { try { kind = native.fsSync("stat", path).type; } catch { continue; } }
      if (kind === "directory") { if (depth < 2) walk(path, `${prefix}${name}/`, depth + 1); }
      else if (depth > 0) out.push(prefix + name);
    }
  };
  walk(zoneDir, "", 0);
  return out.concat("UTC").sort();
}

// ---------------------------------------------------------------- DateTimeFormat (en-US)

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
// en-US uses these short names; other zones get GMT offsets, as ICU does.
const US_NAMES = {
  EST: "Eastern Standard Time", EDT: "Eastern Daylight Time",
  CST: "Central Standard Time", CDT: "Central Daylight Time",
  MST: "Mountain Standard Time", MDT: "Mountain Daylight Time",
  PST: "Pacific Standard Time", PDT: "Pacific Daylight Time",
  AKST: "Alaska Standard Time", AKDT: "Alaska Daylight Time",
  HST: "Hawaii-Aleutian Standard Time", HDT: "Hawaii-Aleutian Daylight Time",
  UTC: "Coordinated Universal Time",
};

// Long names for common non-US zones, by tz abbreviation. Ambiguous
// abbreviations are resolved by zone; anything else falls back to GMT±hh:mm.
const LONG_NAMES = {
  GMT: "Greenwich Mean Time", BST: "British Summer Time",
  WET: "Western European Standard Time", WEST: "Western European Summer Time",
  CET: "Central European Standard Time", CEST: "Central European Summer Time",
  EET: "Eastern European Standard Time", EEST: "Eastern European Summer Time",
  MSK: "Moscow Standard Time",
  JST: "Japan Standard Time", KST: "Korean Standard Time", HKT: "Hong Kong Standard Time",
  PKT: "Pakistan Standard Time", WIB: "Western Indonesia Time", SGT: "Singapore Standard Time",
  AEST: "Australian Eastern Standard Time", AEDT: "Australian Eastern Daylight Time",
  ACST: "Australian Central Standard Time", ACDT: "Australian Central Daylight Time",
  AWST: "Australian Western Standard Time",
  NZST: "New Zealand Standard Time", NZDT: "New Zealand Daylight Time",
  NST: "Newfoundland Standard Time", NDT: "Newfoundland Daylight Time",
  AST: "Atlantic Standard Time", ADT: "Atlantic Daylight Time",
  SAST: "South Africa Standard Time", CAT: "Central Africa Time", EAT: "East Africa Time", WAT: "West Africa Standard Time",
};
function longName(zoneId, abbr) {
  if (!abbr) return null;
  if (abbr === "IST") return zoneId === "Europe/Dublin" ? "Irish Standard Time" : zoneId === "Asia/Jerusalem" ? "Israel Standard Time" : "India Standard Time";
  if (abbr === "IDT") return "Israel Daylight Time";
  if (abbr === "CST" && zoneId.startsWith("Asia/")) return "China Standard Time";
  if (abbr === "PST" && zoneId === "Asia/Manila") return "Philippine Standard Time";
  if (abbr in US_NAMES) return US_NAMES[abbr];
  return LONG_NAMES[abbr] ?? null;
}

const COMPONENTS = ["weekday", "era", "year", "month", "day", "dayPeriod", "hour", "minute", "second", "fractionalSecondDigits", "timeZoneName"];
const pick = (options, key, allowed, fallback) => {
  const v = options[key];
  if (v === undefined) return fallback;
  if (!allowed.includes(String(v))) throw new RangeError(`Value ${v} out of range for Intl.DateTimeFormat options property ${key}`);
  return String(v);
};

function gmt(offset, long) {
  if (offset === 0) return "GMT";
  const sign = offset < 0 ? "-" : "+";
  const a = Math.abs(offset);
  const h = Math.floor(a / 3600), m = Math.floor((a % 3600) / 60);
  if (long) return `GMT${sign}${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  return `GMT${sign}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

class DateTimeFormatImpl {
  #o;
  #format;
  constructor(locales, options = {}) {
    if (options === null || typeof options !== "object") options = {};
    const o = {};
    o.timeZone = options.timeZone === undefined ? defaultZone() : zone(options.timeZone).id;
    o.weekday = pick(options, "weekday", ["long", "short", "narrow"]);
    o.era = pick(options, "era", ["long", "short", "narrow"]);
    o.year = pick(options, "year", ["numeric", "2-digit"]);
    o.month = pick(options, "month", ["numeric", "2-digit", "long", "short", "narrow"]);
    o.day = pick(options, "day", ["numeric", "2-digit"]);
    o.hour = pick(options, "hour", ["numeric", "2-digit"]);
    o.minute = pick(options, "minute", ["numeric", "2-digit"]);
    o.second = pick(options, "second", ["numeric", "2-digit"]);
    o.fractionalSecondDigits = options.fractionalSecondDigits === undefined ? undefined : Number(options.fractionalSecondDigits);
    if (o.fractionalSecondDigits !== undefined && ![1, 2, 3].includes(o.fractionalSecondDigits)) throw new RangeError("fractionalSecondDigits must be 1, 2 or 3");
    o.timeZoneName = pick(options, "timeZoneName", ["long", "short", "shortOffset", "longOffset", "shortGeneric", "longGeneric"]);
    o.dateStyle = pick(options, "dateStyle", ["full", "long", "medium", "short"]);
    o.timeStyle = pick(options, "timeStyle", ["full", "long", "medium", "short"]);
    const hasComponent = COMPONENTS.some(k => o[k] !== undefined);
    if ((o.dateStyle || o.timeStyle) && hasComponent) throw new TypeError("dateStyle and timeStyle cannot be combined with other date/time options");
    const hc = pick(options, "hourCycle", ["h11", "h12", "h23", "h24"]);
    o.hourCycle = options.hour12 !== undefined ? (options.hour12 ? "h12" : "h23") : hc ?? "h12";
    // The `defaults` argument is internal (toLocaleString etc.).
    const defaults = options[defaultsKey] ?? "date";
    // As in the spec, era and timeZoneName alone do not suppress the defaults.
    const hasField = ["weekday", "year", "month", "day", "dayPeriod", "hour", "minute", "second", "fractionalSecondDigits"].some(k => o[k] !== undefined);
    if (!hasField && !o.dateStyle && !o.timeStyle) {
      if (defaults === "date" || defaults === "all") o.year = o.month = o.day = "numeric";
      if (defaults === "time" || defaults === "all") o.hour = o.minute = o.second = "numeric";
    }
    if (o.dateStyle) Object.assign(o, DATE_STYLES[o.dateStyle]);
    if (o.timeStyle) Object.assign(o, TIME_STYLES[o.timeStyle]);
    this.#o = o;
  }

  get format() { return this.#format ??= date => this.formatToParts(date).map(p => p.value).join(""); }

  formatToParts(date = Date.now()) {
    const t = typeof date === "number" ? date : +date;
    if (!Number.isFinite(t)) throw new RangeError("Invalid time value");
    const o = this.#o;
    const z = zone(o.timeZone).at(Math.floor(t / 1000));
    const d = new Date(t + z.offset * 1000);
    const f = {
      year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate(), weekday: d.getUTCDay(),
      hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), ms: d.getUTCMilliseconds(),
    };
    const pad2 = n => String(n).padStart(2, "0");
    const parts = [];
    const lit = value => { if (value) parts.push({ type: "literal", value }); };
    const part = (type, value) => parts.push({ type, value: String(value) });

    const yearValue = () => {
      const y = f.year <= 0 && o.era ? 1 - f.year : f.year;
      return o.year === "2-digit" ? pad2(Math.abs(y) % 100) : String(y);
    };
    const textMonth = o.month === "long" || o.month === "short" || o.month === "narrow";
    const monthValue = () => {
      if (o.month === "long") return MONTHS[f.month];
      if (o.month === "short") return MONTHS[f.month].slice(0, 3);
      if (o.month === "narrow") return MONTHS[f.month][0];
      return o.month === "2-digit" ? pad2(f.month + 1) : String(f.month + 1);
    };
    const weekdayValue = () => (o.weekday === "long" ? DAYS[f.weekday] : o.weekday === "short" ? DAYS[f.weekday].slice(0, 3) : DAYS[f.weekday][0]);
    const dayValue = () => (o.day === "2-digit" ? pad2(f.day) : String(f.day));
    const eraValue = () => {
      const ad = f.year > 0;
      return o.era === "long" ? (ad ? "Anno Domini" : "Before Christ") : o.era === "narrow" ? (ad ? "A" : "B") : ad ? "AD" : "BC";
    };

    // ---- date
    const hasDate = o.weekday || o.year || o.month || o.day || o.era;
    if (hasDate) {
      if (textMonth) {
        if (o.weekday) { part("weekday", weekdayValue()); lit(", "); }
        part("month", monthValue());
        if (o.day) { lit(" "); part("day", dayValue()); }
        if (o.year) { lit(o.day ? ", " : " "); part("year", yearValue()); }
        if (o.era) { lit(" "); part("era", eraValue()); }
      } else {
        if (o.weekday) { part("weekday", weekdayValue()); if (o.month || o.day || o.year) lit(", "); }
        const fields = [];
        if (o.month) fields.push(["month", monthValue()]);
        if (o.day) fields.push(["day", dayValue()]);
        if (o.year) fields.push(["year", yearValue()]);
        fields.forEach(([type, value], i) => { if (i) lit("/"); part(type, value); });
        if (o.era) { lit(" "); part("era", eraValue()); }
      }
    }

    // ---- time
    const hasTime = o.hour || o.minute || o.second || o.fractionalSecondDigits;
    if (hasTime) {
      if (hasDate) lit(o.month === "long" || o.dateStyle === "full" || o.dateStyle === "long" ? " at " : ", ");
      const twelve = o.hourCycle === "h12" || o.hourCycle === "h11";
      if (o.hour) {
        let h = f.hour;
        if (o.hourCycle === "h12") h = h % 12 || 12;
        else if (o.hourCycle === "h11") h = h % 12;
        else if (o.hourCycle === "h24") h = h || 24;
        const padded = o.hour === "2-digit" || (!twelve && (o.minute || o.second));
        part("hour", padded ? pad2(h) : h);
      }
      if (o.minute) { if (o.hour) lit(":"); part("minute", o.hour || o.second || o.minute === "2-digit" ? pad2(f.minute) : f.minute); }
      if (o.second) { if (o.hour || o.minute) lit(":"); part("second", o.hour || o.minute || o.second === "2-digit" ? pad2(f.second) : f.second); }
      if (o.fractionalSecondDigits) {
        if (o.second) lit(".");
        part("fractionalSecond", String(f.ms).padStart(3, "0").slice(0, o.fractionalSecondDigits));
      }
      if (o.hour && twelve) { lit(" "); part("dayPeriod", f.hour < 12 ? "AM" : "PM"); }
    }

    // ---- time zone name
    if (o.timeZoneName) {
      lit(hasTime ? " " : ", ");
      // en-US only abbreviates US zones; other zones use GMT offsets.
      const usShort = z.abbr && z.abbr in US_NAMES && !(z.abbr === "CST" && o.timeZone.startsWith("Asia/")) && !(z.abbr === "PST" && o.timeZone === "Asia/Manila");
      const long = longName(o.timeZone, z.abbr);
      let value;
      switch (o.timeZoneName) {
        case "short": value = usShort ? z.abbr : gmt(z.offset, false); break;
        case "long": value = long ?? gmt(z.offset, true); break;
        case "shortGeneric": value = usShort ? z.abbr.replace(/[SD]T$/, "T") : gmt(z.offset, false); break;
        case "longGeneric": value = long ? long.replace(/ (Standard|Daylight|Summer) /, " ") : gmt(z.offset, true); break;
        case "shortOffset": value = gmt(z.offset, false); break;
        case "longOffset": value = gmt(z.offset, true); break;
      }
      part("timeZoneName", value);
    }
    return parts;
  }

  formatRange(start, end) { return `${this.format(start)} – ${this.format(end)}`; }

  resolvedOptions() {
    const o = this.#o;
    const out = { locale: "en-US", calendar: "gregory", numberingSystem: "latn", timeZone: o.timeZone };
    if (o.hour) { out.hourCycle = o.hourCycle; out.hour12 = o.hourCycle === "h12" || o.hourCycle === "h11"; }
    for (const k of COMPONENTS) if (o[k] !== undefined && !o.dateStyle && !o.timeStyle) out[k] = o[k];
    if (o.dateStyle) out.dateStyle = o.dateStyle;
    if (o.timeStyle) out.timeStyle = o.timeStyle;
    return out;
  }

  get [Symbol.toStringTag]() { return "Intl.DateTimeFormat"; }
}

/** Callable with or without `new`, like the built-in. */
export function DateTimeFormat(locales, options) { return new DateTimeFormatImpl(locales, options); }
DateTimeFormat.prototype = DateTimeFormatImpl.prototype;
Object.defineProperty(DateTimeFormatImpl.prototype, "constructor", { value: DateTimeFormat, writable: true, configurable: true });
DateTimeFormat.supportedLocalesOf = locales => [].concat(locales ?? []).filter(l => /^en(-US)?$/i.test(l)).map(() => "en-US");

const defaultsKey = Symbol("defaults");
const DATE_STYLES = {
  full: { weekday: "long", month: "long", day: "numeric", year: "numeric" },
  long: { month: "long", day: "numeric", year: "numeric" },
  medium: { month: "short", day: "numeric", year: "numeric" },
  short: { month: "numeric", day: "numeric", year: "2-digit" },
};
const TIME_STYLES = {
  full: { hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "long" },
  long: { hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short" },
  medium: { hour: "numeric", minute: "2-digit", second: "2-digit" },
  short: { hour: "numeric", minute: "2-digit" },
};

export const Intl = {
  DateTimeFormat,
  supportedValuesOf(key) {
    if (key === "timeZone") return listZones();
    if (key === "calendar") return ["gregory"];
    if (key === "numberingSystem") return ["latn"];
    throw new RangeError(`Invalid key: ${key}`);
  },
  getCanonicalLocales(locales) { return [].concat(locales ?? []).map(String); },
};
Object.defineProperty(Intl, Symbol.toStringTag, { value: "Intl" });

/** Installs Date.prototype.toLocale{,Date,Time}String on top of DateTimeFormat. */
export function installDateMethods() {
  const method = (name, defaults) => {
    Object.defineProperty(Date.prototype, name, {
      value: function (locales, options) {
        if (Number.isNaN(this.getTime())) return "Invalid Date";
        const opts = { ...(options ?? {}), [defaultsKey]: defaults };
        if (defaults === "date" && opts.timeStyle) throw new TypeError("toLocaleDateString does not accept timeStyle");
        if (defaults === "time" && opts.dateStyle) throw new TypeError("toLocaleTimeString does not accept dateStyle");
        return new DateTimeFormatImpl(locales, opts).format(this);
      },
      writable: true, configurable: true, enumerable: false,
    });
  };
  method("toLocaleString", "all");
  method("toLocaleDateString", "date");
  method("toLocaleTimeString", "time");
}
