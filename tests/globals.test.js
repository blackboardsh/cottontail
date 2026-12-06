import { test, assert } from "./harness.js";

test("timers run in order", async () => {
  const seen = [];
  await new Promise(resolve => {
    setTimeout(() => seen.push(2), 20);
    setTimeout(() => seen.push(1), 5);
    const id = setTimeout(() => seen.push("never"), 10);
    clearTimeout(id);
    setTimeout(resolve, 40);
  });
  assert.deepEqual(seen, [1, 2]);
});

test("setInterval repeats until cleared", async () => {
  let n = 0;
  await new Promise(resolve => {
    const id = setInterval(() => { if (++n === 3) { clearInterval(id); resolve(); } }, 2);
  });
  assert.equal(n, 3);
});

test("TextEncoder / TextDecoder", () => {
  const bytes = new TextEncoder().encode("héllo 🌍");
  assert.equal(bytes.length, 11);
  assert.equal(new TextDecoder().decode(bytes), "héllo 🌍");
  const d = new TextDecoder();
  assert.equal(d.decode(bytes.subarray(0, 2), { stream: true }) + d.decode(bytes.subarray(2)), "héllo 🌍");
  assert.equal(new TextDecoder().decode(new Uint8Array([0xff, 0x41])), "�A");
  assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([0xff])), TypeError);
  const out = new Uint8Array(4);
  assert.deepEqual(new TextEncoder().encodeInto("aé🌍", out), { read: 2, written: 3 });
});

test("UTF-8 encoding replaces lone surrogates", () => {
  const encoder = new TextEncoder();
  assert.deepEqual([...encoder.encode("\ud800")], [239, 191, 189]);
  assert.deepEqual([...encoder.encode("\udc00")], [239, 191, 189]);
  const destination = new Uint8Array(3);
  assert.deepEqual(encoder.encodeInto("\ud800a", destination), { read: 1, written: 3 });
  assert.deepEqual([...destination], [239, 191, 189]);
});

test("streaming TextDecoder strips only the initial BOM", () => {
  const decoder = new TextDecoder();
  const bom = new Uint8Array([239, 187, 191]);
  assert.equal(decoder.decode(bom, { stream: true }), "");
  assert.equal(decoder.decode(bom, { stream: true }), "\ufeff");
  assert.equal(decoder.decode(), "");
  assert.equal(decoder.decode(bom), "", "a new decoding session strips its own BOM");
  assert.equal(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bom), "\ufeff");
});

test("AbortSignal.timeout does not keep a completed process alive", async () => {
  const { execPath, run } = await import("cottontail:process");
  const result = await run([execPath, "-e", `
    const response = await fetch("data:,done", { signal: AbortSignal.timeout(60000) });
    console.log(await response.text());
  `], { timeout: 1000 });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "done\n");
  const signal = AbortSignal.timeout(5);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(signal.aborted, true, "unreferenced timers still fire while other work keeps the loop alive");
  assert.equal(signal.reason.name, "TimeoutError");
});

test("atob / btoa", () => {
  assert.equal(btoa("hello"), "aGVsbG8=");
  assert.equal(atob("aGVsbG8="), "hello");
  assert.equal(atob("aGVsbG8"), "hello");
  assert.throws(() => btoa("é🌍"));
});

test("URL", () => {
  const u = new URL("https://user:pw@Example.com:443/a/./b/../c?x=1&y=two words#frag");
  assert.equal(u.href, "https://user:pw@example.com/a/c?x=1&y=two%20words#frag");
  assert.equal(u.origin, "https://example.com");
  assert.equal(u.searchParams.get("y"), "two words");
  u.searchParams.set("z", "3");
  assert.equal(u.search, "?x=1&y=two+words&z=3");
  assert.equal(new URL("../d", "http://h.com/a/b/c").href, "http://h.com/a/d");
  assert.equal(new URL("//other.com/p", "https://h.com").href, "https://other.com/p");
  assert.equal(new URL("mailto:someone@example.com").pathname, "someone@example.com");
  assert.equal(new URL("http://localhost:8080").port, "8080");
  assert.equal(URL.canParse("not a url"), false);
  assert.equal(new URLSearchParams({ a: "1", b: "x y" }).toString(), "a=1&b=x+y");
});

test("structuredClone", () => {
  const src = { a: [1, { b: new Date(0) }], m: new Map([["k", new Set([1])]]) };
  src.self = src;
  const copy = structuredClone(src);
  assert.notEqual(copy, src);
  assert.equal(copy.self, copy);
  assert.deepEqual(copy.a[1].b.getTime(), 0);
  assert.throws(() => structuredClone(() => 1));
});

test("AbortController and events", () => {
  const c = new AbortController();
  let fired = 0;
  c.signal.addEventListener("abort", () => fired++);
  c.abort();
  c.abort();
  assert.equal(fired, 1);
  assert.equal(c.signal.reason.name, "AbortError");
  assert.throws(() => c.signal.throwIfAborted(), { name: "AbortError" });
});

test("crypto basics", async () => {
  assert.match(crypto.randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const a = crypto.getRandomValues(new Uint8Array(32));
  assert.ok(a.some(x => x !== 0));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc"));
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  assert.equal(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("crypto HMAC, AES-GCM, HKDF", async () => {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode("key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("The quick brown fox jumps over the lazy dog"));
  const hex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
  assert.equal(hex, "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  assert.ok(await crypto.subtle.verify("HMAC", key, sig, enc.encode("The quick brown fox jumps over the lazy dog")));

  const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode("aad") }, aes, enc.encode("secret"));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode("aad") }, aes, ct);
  assert.equal(new TextDecoder().decode(pt), "secret");
  await assert.rejects(crypto.subtle.decrypt({ name: "AES-GCM", iv }, aes, ct));

  // RFC 5869 test case 1
  const ikm = new Uint8Array(22).fill(0x0b);
  const salt = Uint8Array.from({ length: 13 }, (_, i) => i);
  const info = Uint8Array.from({ length: 10 }, (_, i) => 0xf0 + i);
  const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const okm = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, base, 42 * 8));
  assert.equal([...okm.slice(0, 8)].map(b => b.toString(16).padStart(2, "0")).join(""), "3cb25f25faacd57a");
});

test("console formatting does not throw", () => {
  const cyc = { a: 1 }; cyc.cyc = cyc;
  console.log("%s=%d %j", "n", 5, { a: 1 }, cyc, new Error("shown"), [1n, Symbol("s"), undefined, null], class Foo {}, new Uint8Array(3));
});
