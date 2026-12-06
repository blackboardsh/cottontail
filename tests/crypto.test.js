import { test, assert } from "./harness.js";
import { readFile } from "cottontail:fs";

// tests/fixtures/keys: throwaway keys, signatures, ciphertexts and shared
// secrets made with OpenSSL 4.1, checked here against cottontail.
const fixture = name => readFile(new URL(`./fixtures/keys/${name}`, import.meta.url).pathname);
const s = crypto.subtle;
const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
const text = new TextEncoder().encode("hello cottontail");

/** ECDSA DER signature → IEEE P1363 r || s, as Web Crypto uses. */
function derToRaw(der, size) {
  const read = offset => {
    const len = der[offset + 1];
    let int = der.subarray(offset + 2, offset + 2 + len);
    while (int.length > size) int = int.subarray(1);
    const out = new Uint8Array(size);
    out.set(int, size - int.length);
    return [out, offset + 2 + len];
  };
  const [r, next] = read(2);
  const [sv] = read(next);
  return new Uint8Array([...r, ...sv]);
}

test("OpenSSL signatures verify (RSA, ECDSA, Ed25519, ML-DSA)", async () => {
  const msg = await fixture("msg.bin");
  const cases = [
    ["rsa", { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, {}, await fixture("rsa-pkcs1-sha256.sig")],
    ["rsa", { name: "RSA-PSS", hash: "SHA-256" }, { saltLength: 32 }, await fixture("rsa-pss-sha256.sig")],
    ["p256", { name: "ECDSA", namedCurve: "P-256" }, { hash: "SHA-256" }, derToRaw(await fixture("p256-sha256.der.sig"), 32)],
    ["p384", { name: "ECDSA", namedCurve: "P-384" }, { hash: "SHA-384" }, derToRaw(await fixture("p384-sha384.der.sig"), 48)],
    ["ed25519", { name: "Ed25519" }, {}, await fixture("ed25519.sig")],
    ["mldsa65", { name: "ML-DSA-65" }, {}, await fixture("mldsa65.sig")],
  ];
  for (const [file, alg, params, sig] of cases) {
    const pub = await s.importKey("spki", await fixture(`${file}.spki.der`), alg, true, ["verify"]);
    assert.ok(await s.verify({ ...alg, ...params }, pub, sig, msg), `${alg.name} OpenSSL signature`);
    assert.ok(!(await s.verify({ ...alg, ...params }, pub, sig, new TextEncoder().encode("other data"))), `${alg.name} rejects other data`);

    // Sign with the imported OpenSSL private key; re-export matches the public key.
    const priv = await s.importKey("pkcs8", await fixture(`${file}.pkcs8.der`), alg, true, ["sign"]);
    const mine = await s.sign({ ...alg, ...params }, priv, msg);
    assert.ok(await s.verify({ ...alg, ...params }, pub, mine, msg), `${alg.name} sign/verify`);
    const derived = await s.getPublicKey(priv, ["verify"]);
    assert.equal(hex(await s.exportKey("spki", derived)), hex(await fixture(`${file}.spki.der`)), `${alg.name} public key`);
  }
});

test("OpenSSL pkcs8 re-exports byte-for-byte (EC, OKP, ML-DSA, ML-KEM)", async () => {
  for (const [file, alg] of [
    ["ed25519", { name: "Ed25519" }],
    ["x25519", { name: "X25519" }],
    ["mldsa65", { name: "ML-DSA-65" }],
    ["mlkem768", { name: "ML-KEM-768" }],
  ]) {
    const bytes = await fixture(`${file}.pkcs8.der`);
    const usages = alg.name === "X25519" ? ["deriveBits"] : alg.name.startsWith("ML-KEM") ? ["decapsulateBits"] : ["sign"];
    const key = await s.importKey("pkcs8", bytes, alg, true, usages);
    assert.equal(hex(await s.exportKey("pkcs8", key)), hex(bytes), alg.name);
  }
});

test("RSA-OAEP decrypts OpenSSL ciphertext", async () => {
  const alg = { name: "RSA-OAEP", hash: "SHA-256" };
  const priv = await s.importKey("pkcs8", await fixture("rsa.pkcs8.der"), alg, false, ["decrypt"]);
  const plain = await s.decrypt(alg, priv, await fixture("rsa-oaep-sha256.bin"));
  assert.equal(new TextDecoder().decode(plain), "hello cottontail");

  const pub = await s.importKey("spki", await fixture("rsa.spki.der"), alg, false, ["encrypt"]);
  const ct = await s.encrypt({ ...alg, label: text }, pub, text);
  await assert.rejects(s.decrypt(alg, priv, ct), { name: "OperationError" });
  assert.equal(new TextDecoder().decode(await s.decrypt({ ...alg, label: text }, priv, ct)), "hello cottontail");
});

test("ML-KEM decapsulates OpenSSL ciphertext", async () => {
  const alg = { name: "ML-KEM-768" };
  const priv = await s.importKey("pkcs8", await fixture("mlkem768.pkcs8.der"), alg, false, ["decapsulateBits"]);
  const secret = await s.decapsulateBits(alg, priv, await fixture("mlkem768.ct"));
  assert.equal(hex(secret), hex(await fixture("mlkem768.secret")));

  const pub = await s.importKey("spki", await fixture("mlkem768.spki.der"), alg, true, ["encapsulateBits", "encapsulateKey"]);
  const { sharedKey, ciphertext } = await s.encapsulateBits(alg, pub);
  assert.equal(hex(await s.decapsulateBits(alg, priv, ciphertext)), hex(sharedKey));
});

test("ECDH and X25519 match OpenSSL", async () => {
  for (const [file, alg] of [["x25519", { name: "X25519" }], ["p256", { name: "ECDH", namedCurve: "P-256" }]]) {
    const priv = await s.importKey("pkcs8", await fixture(`${file}.pkcs8.der`), alg, false, ["deriveBits"]);
    const peer = await s.importKey("spki", await fixture(`${file}-peer.spki.der`), alg, false, []);
    const bits = await s.deriveBits({ ...alg, public: peer }, priv, 256);
    assert.equal(hex(bits), hex(await fixture(`${file}.shared`)), alg.name);
  }
});

test("generateKey, JWK and raw formats", async () => {
  const ec = await s.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  assert.equal(ec.privateKey.type, "private");
  assert.deepEqual(ec.privateKey.usages, ["sign"]);
  assert.deepEqual(ec.publicKey.usages, ["verify"]);
  const jwk = await s.exportKey("jwk", ec.privateKey);
  assert.equal(jwk.kty, "EC");
  assert.equal(jwk.crv, "P-256");
  const raw = await s.exportKey("raw", ec.publicKey);
  assert.equal(raw.byteLength, 65);
  const back = await s.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await s.sign({ name: "ECDSA", hash: "SHA-256" }, back, text);
  const pubRaw = await s.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await s.verify({ name: "ECDSA", hash: "SHA-256" }, pubRaw, sig, text));

  const pq = await s.generateKey({ name: "ML-DSA-44" }, true, ["sign", "verify"]);
  const akp = await s.exportKey("jwk", pq.privateKey);
  assert.equal(akp.kty, "AKP");
  assert.equal(akp.alg, "ML-DSA-44");
  const seed = await s.exportKey("raw-seed", pq.privateKey);
  assert.equal(seed.byteLength, 32);
  const ctx = { name: "ML-DSA-44", context: new TextEncoder().encode("ctx") };
  const pqSig = await s.sign(ctx, pq.privateKey, text);
  assert.ok(await s.verify(ctx, pq.publicKey, pqSig, text));
  assert.ok(!(await s.verify({ name: "ML-DSA-44" }, pq.publicKey, pqSig, text)), "context is bound");

  const ed = await s.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  await assert.rejects(s.exportKey("pkcs8", ed.privateKey), { name: "InvalidAccessError" });
  assert.equal((await s.exportKey("raw", ed.publicKey)).byteLength, 32);

  await assert.rejects(s.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["encrypt"]), { name: "SyntaxError" });
  await assert.rejects(s.generateKey({ name: "ECDSA", namedCurve: "P-521" }, true, ["sign"]), { name: "NotSupportedError" });
});

test("RSA key generation and JWT-style RS256", async () => {
  const alg = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  let pair;
  try {
    const usages = ["sign", "verify"];
    const pending = s.generateKey(alg, true, usages);
    usages[0] = "encrypt";
    pair = await pending;
  }
  finally { clearInterval(timer); }
  assert.ok(ticks > 0, "RSA prime search lets the event loop progress");
  const { privateKey, publicKey } = pair;
  assert.equal(publicKey.algorithm.modulusLength, 2048);
  const jwk = await s.exportKey("jwk", privateKey);
  assert.equal(jwk.alg, "RS256");
  for (const f of ["n", "e", "d", "p", "q", "dp", "dq", "qi"]) assert.ok(jwk[f], f);
  const b64u = obj => btoa(JSON.stringify(obj)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const input = new TextEncoder().encode(`${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ iss: "cottontail" })}`);
  const sig = await s.sign("RSASSA-PKCS1-v1_5", privateKey, input);
  assert.equal(sig.byteLength, 256);
  assert.ok(await s.verify("RSASSA-PKCS1-v1_5", publicKey, sig, input));
  const reimported = await s.importKey("pkcs8", await s.exportKey("pkcs8", privateKey), alg, false, ["sign"]);
  assert.ok(await s.verify("RSASSA-PKCS1-v1_5", publicKey, await s.sign("RSASSA-PKCS1-v1_5", reimported, input), input));
});

test("ML-KEM and X25519 key exchange", async () => {
  const kem = await s.generateKey({ name: "ML-KEM-1024" }, true, ["encapsulateKey", "decapsulateKey"]);
  const aes = { name: "AES-GCM", length: 256 };
  const { sharedKey, ciphertext } = await s.encapsulateKey({ name: "ML-KEM-1024" }, kem.publicKey, aes, false, ["encrypt"]);
  const theirs = await s.decapsulateKey({ name: "ML-KEM-1024" }, kem.privateKey, ciphertext, aes, false, ["decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await s.encrypt({ name: "AES-GCM", iv }, sharedKey, text);
  assert.equal(new TextDecoder().decode(await s.decrypt({ name: "AES-GCM", iv }, theirs, sealed)), "hello cottontail");

  const a = await s.generateKey({ name: "X25519" }, false, ["deriveKey"]);
  const b = await s.generateKey({ name: "X25519" }, false, ["deriveKey"]);
  const ka = await s.deriveKey({ name: "X25519", public: b.publicKey }, a.privateKey, { name: "HMAC", hash: "SHA-256", length: 256 }, true, ["sign"]);
  const kb = await s.deriveKey({ name: "X25519", public: a.publicKey }, b.privateKey, { name: "HMAC", hash: "SHA-256", length: 256 }, true, ["sign"]);
  assert.equal(hex(await s.exportKey("raw", ka)), hex(await s.exportKey("raw", kb)));
});


test("CryptoKey metadata cannot change its algorithm", async () => {
  const key = await s.importKey("raw", text, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const original = await s.sign("HMAC", key, text);
  assert.throws(() => { key.algorithm.hash.name = "SHA-1"; }, TypeError);
  assert.equal(key.algorithm.hash.name, "SHA-256");
  assert.equal(hex(await s.sign("HMAC", key, text)), hex(original));
  const rsa = await s.importKey("spki", await fixture("rsa.spki.der"), { name: "RSA-PSS", hash: "SHA-256" }, true, ["verify"]);
  rsa.algorithm.publicExponent.fill(0);
  assert.deepEqual(rsa.algorithm.publicExponent, new Uint8Array([1, 0, 1]));
});

test("crypto operations reject algorithms that do not match their keys", async () => {
  const aes = await s.generateKey({ name: "AES-GCM", length: 128 }, true, ["encrypt", "decrypt", "wrapKey", "unwrapKey"]);
  const iv = new Uint8Array(12);
  const valid = { name: "AES-GCM", iv };
  const wrong = { name: "RSA-OAEP", iv };
  const ciphertext = await s.encrypt(valid, aes, text);
  for (const operation of [
    () => s.encrypt(wrong, aes, text),
    () => s.decrypt(wrong, aes, ciphertext),
    () => s.wrapKey("raw", aes, aes, wrong),
    () => s.unwrapKey("raw", ciphertext, aes, wrong, "AES-GCM", true, ["encrypt"]),
  ]) await assert.rejects(operation, { name: "InvalidAccessError" });
  await assert.rejects(s.decrypt({ ...valid, tagLength: 64 }, aes, ciphertext), { name: "NotSupportedError" });
  const base = await s.importKey("raw", text, "HKDF", false, ["deriveBits", "deriveKey"]);
  const deriveWrong = { name: "PBKDF2", hash: "SHA-256", salt: text, info: text, iterations: 1 };
  await assert.rejects(s.deriveBits(deriveWrong, base, 128), { name: "InvalidAccessError" });
  await assert.rejects(s.deriveKey(deriveWrong, base, { name: "AES-GCM", length: 128 }, true, ["encrypt"]), { name: "InvalidAccessError" });
  const wrapped = await s.wrapKey("raw", aes, aes, valid);
  const target = { name: "AES-GCM" }, usages = ["encrypt"];
  const pending = s.unwrapKey("raw", wrapped, aes, valid, target, true, usages);
  target.name = "HMAC"; usages[0] = "sign";
  const unwrapped = await pending;
  assert.equal(hex(await s.exportKey("raw", unwrapped)), hex(await s.exportKey("raw", aes)));
});

test("JWK import enforces alg, use, key_ops and extractability", async () => {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const jwk = { kty: "oct", k: "AA", alg: "HS256", key_ops: ["sign"], use: "sig", ext: false };
  const key = await s.importKey("jwk", jwk, algorithm, false, ["sign"]);
  assert.equal((await s.sign("HMAC", key, text)).byteLength, 32);
  for (const patch of [
    { alg: "HS512" }, { use: "enc" }, { key_ops: ["verify"] },
    { key_ops: ["sign", "sign"] }, { key_ops: "sign" }, { ext: "false" },
  ]) await assert.rejects(s.importKey("jwk", { ...jwk, ...patch }, algorithm, false, ["sign"]), { name: "DataError" });
  await assert.rejects(s.importKey("jwk", jwk, algorithm, true, ["sign"]), { name: "DataError" });
  const pub = await s.importKey("spki", await fixture("ed25519.spki.der"), "Ed25519", false, ["verify"]);
  assert.equal(pub.extractable, false);
  await assert.rejects(s.exportKey("spki", pub), { name: "InvalidAccessError" });
});

test("PBKDF2 vectors, input snapshots and event loop progress", async () => {
  const enc = new TextEncoder();
  const key = await s.importKey("raw", enc.encode("password"), "PBKDF2", false, ["deriveBits", "deriveKey"]);
  const options = { name: "PBKDF2", hash: "SHA-1", salt: enc.encode("salt"), iterations: 1 };
  const result = s.deriveBits(options, key, 160);
  options.salt.fill(0); // Native work must own its inputs before returning.
  assert.equal(hex(await result), "0c60c80f961f0e71f3a9b524af6012062fe037a6");
  for (const iterations of [0, -1, 1.5, Infinity, 0x100000000]) {
    await assert.rejects(s.deriveBits({ ...options, iterations }, key, 160), { name: "OperationError" });
  }
  await assert.rejects(s.deriveBits({ ...options, hash: "SHA-999" }, key, 160), { name: "NotSupportedError" });
  await assert.rejects(s.deriveBits({ ...options, salt: "salt" }, key, 160), TypeError);
  for (const length of [-8, 1.5, Infinity]) {
    await assert.rejects(s.deriveBits(options, key, length), { name: "OperationError" });
  }
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 0);
  try {
    const target = { name: "AES-GCM", length: 128 }, usages = ["encrypt"];
    const pending = s.deriveKey({ ...options, hash: "SHA-256", iterations: 100000 }, key, target, false, usages);
    target.name = "HMAC"; usages[0] = "sign";
    const output = await pending;
    assert.equal(output.algorithm.length, 128);
    assert.ok(ticked, "PBKDF2 lets timers progress while work is in flight");
  } finally { clearTimeout(timer); }
});


test("RSA operations keep timers live and snapshot verification inputs", async () => {
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const privateKey = await s.importKey("pkcs8", await fixture("rsa.pkcs8.der"), algorithm, false, ["sign"]);
  const publicKey = await s.importKey("spki", await fixture("rsa.spki.der"), algorithm, false, ["verify"]);
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 0);
  let signature;
  try {
    signature = await s.sign(algorithm, privateKey, text);
    assert.ok(ticked, "RSA signing lets timers progress");
  } finally { clearTimeout(timer); }
  const message = text.slice();
  const verification = s.verify(algorithm, publicKey, signature, message);
  message.fill(0);
  assert.ok(await verification, "verify snapshots the message before worker dispatch");
});
