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
  const { privateKey, publicKey } = await s.generateKey(alg, true, ["sign", "verify"]);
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
