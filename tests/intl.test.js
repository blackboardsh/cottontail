import { test, assert } from "./harness.js";
import { run, execPath } from "cottontail:process";

// Expected strings were produced by Node 24 (ICU), en-US.
const d = new Date(Date.UTC(2026, 6, 4, 15, 5, 9, 123));

test("formats in IANA time zones", () => {
  const cases = [
    ["America/New_York", { dateStyle: "full", timeStyle: "long" }, "Saturday, July 4, 2026 at 11:05:09 AM EDT"],
    ["America/Los_Angeles", {}, "7/4/2026"],
    ["Europe/London", { timeStyle: "full" }, "4:05:09 PM British Summer Time"],
    ["Europe/Berlin", { dateStyle: "medium", timeStyle: "short" }, "Jul 4, 2026, 5:05 PM"],
    ["Asia/Kolkata", { hour: "numeric", minute: "2-digit", timeZoneName: "short" }, "8:35 PM GMT+5:30"],
    ["Asia/Tokyo", { hour: "numeric", minute: "2-digit", hour12: false }, "00:05"],
    ["Australia/Sydney", { weekday: "short", month: "short", day: "numeric" }, "Sun, Jul 5"],
    ["America/St_Johns", { timeZoneName: "longOffset" }, "7/4/2026, GMT-02:30"],
    ["UTC", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }, "07/04/2026, 03:05 PM"],
    ["+05:30", { timeStyle: "short" }, "8:35 PM"],
  ];
  for (const [timeZone, options, expected] of cases) {
    assert.equal(new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(d), expected, `${timeZone} ${JSON.stringify(options)}`);
  }
  assert.equal(d.toLocaleString("en-US", { timeZone: "America/Chicago" }), "7/4/2026, 10:05:09 AM");
  assert.equal(d.toLocaleDateString("en-US", { timeZone: "Pacific/Kiritimati" }), "7/5/2026");
  assert.equal(d.toLocaleTimeString("en-US", { timeZone: "Asia/Kathmandu" }), "8:50:09 PM");
});

test("DST transitions and dates past the last tz transition", () => {
  const ny = t => new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", timeZoneName: "short" });
  assert.equal(ny("2026-03-08T06:59:59Z"), "3/8/2026, 1:59:59 AM EST");
  assert.equal(ny("2026-03-08T07:00:00Z"), "3/8/2026, 3:00:00 AM EDT");
  assert.equal(ny("2026-11-01T05:59:59Z"), "11/1/2026, 1:59:59 AM EDT");
  assert.equal(ny("2026-11-01T06:00:00Z"), "11/1/2026, 1:00:00 AM EST");
  // Far future: evaluated from the zone's POSIX rule.
  assert.equal(ny("2090-07-01T12:00:00Z"), "7/1/2090, 8:00:00 AM EDT");
  assert.equal(ny("2090-01-01T12:00:00Z"), "1/1/2090, 7:00:00 AM EST");
  // Southern hemisphere.
  const syd = t => new Date(t).toLocaleString("en-US", { timeZone: "Australia/Sydney", timeZoneName: "shortOffset" });
  assert.equal(syd("2026-01-15T00:00:00Z"), "1/15/2026, 11:00:00 AM GMT+11");
  assert.equal(syd("2026-07-15T00:00:00Z"), "7/15/2026, 10:00:00 AM GMT+10");
});

test("formatToParts, resolvedOptions and errors", () => {
  const f = Intl.DateTimeFormat("en-US", { timeZone: "america/new_york", hour: "numeric", minute: "2-digit" });
  assert.ok(f instanceof Intl.DateTimeFormat);
  assert.deepEqual(f.formatToParts(d), [
    { type: "hour", value: "11" }, { type: "literal", value: ":" }, { type: "minute", value: "05" },
    { type: "literal", value: " " }, { type: "dayPeriod", value: "AM" },
  ]);
  const r = f.resolvedOptions();
  assert.equal(r.timeZone, "America/New_York");
  assert.equal(r.locale, "en-US");
  assert.equal(r.hour12, true);
  assert.throws(() => new Intl.DateTimeFormat("en-US", { timeZone: "Mars/Olympus" }), /Invalid time zone/);
  assert.throws(() => new Intl.DateTimeFormat("en-US", { timeZone: "../../etc/passwd" }), /Invalid time zone/);
  assert.throws(() => new Intl.DateTimeFormat("en-US", { dateStyle: "short", hour: "numeric" }), TypeError);
  assert.equal(new Date(NaN).toLocaleString(), "Invalid Date");
  const zones = Intl.supportedValuesOf("timeZone");
  assert.ok(zones.includes("America/New_York") && zones.includes("UTC") && zones.length > 300);
});

test("the default time zone follows TZ", async () => {
  const code = 'console.log(Intl.DateTimeFormat().resolvedOptions().timeZone + "|" + new Date(Date.UTC(2026, 6, 4, 15)).toLocaleString())';
  const tokyo = await run([execPath, "-e", code], { env: { TZ: "Asia/Tokyo" } });
  assert.equal(tokyo.stdout.trim(), "Asia/Tokyo|7/5/2026, 12:00:00 AM");
  const utc = await run([execPath, "-e", code], { env: { TZ: "UTC" } });
  assert.equal(utc.stdout.trim(), "UTC|7/4/2026, 3:00:00 PM");
});


test("time zone case is canonicalized on a fresh process lookup", async () => {
  const code = 'console.log(Intl.DateTimeFormat("en-US", { timeZone: "america/new_york" }).resolvedOptions().timeZone)';
  const result = await run([execPath, "-e", code], { check: true });
  assert.equal(result.stdout.trim(), "America/New_York");
});

test("UTC and fixed offsets work without a system time zone database", async () => {
  const code = `
    console.log(Intl.DateTimeFormat().resolvedOptions().timeZone);
    console.log(new Date(0).toLocaleString("en-US", { timeZone: "+05:30" }));
    try { Intl.DateTimeFormat("en-US", { timeZone: "America/New_York" }); }
    catch (e) { console.log(e.name); }
  `;
  const result = await run([execPath, "-e", code], { env: { TZDIR: "/nonexistent-cottontail-timezones", TZ: "America/New_York" }, check: true });
  assert.deepEqual(result.stdout.trim().split("\n"), ["UTC", "1/1/1970, 5:30:00 AM", "RangeError"]);
});

test("DateTimeFormat.format remains bound when used as a callback", () => {
  const f = Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
  assert.equal(f.format, f.format);
  assert.deepEqual([0, 86400000].map(f.format), ["1/1/1970", "1/2/1970"]);
});
