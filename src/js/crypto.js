// Web Crypto: getRandomValues, randomUUID and crypto.subtle.
//
//   Secret keys     HMAC, AES-GCM, HKDF, PBKDF2
//   Signatures      ECDSA (P-256, P-384), Ed25519, RSASSA-PKCS1-v1_5, RSA-PSS,
//                   ML-DSA-44/65/87
//   Key agreement   ECDH (P-256, P-384), X25519
//   Encryption      AES-GCM, RSA-OAEP
//   KEM             ML-KEM-512/768/1024 (encapsulateBits/Key, decapsulateBits/Key)
//
// ML-DSA and ML-KEM follow the WICG "Modern Algorithms in WebCrypto" draft:
// "raw-public" / "raw-seed" formats, AKP JWKs, subtle.getPublicKey().
// The math is native (src/natives/crypto.zig, src/natives/pk.zig); key
// formats and RSA paddings are here.
import { native } from "cottontail:internal";
import { DOMException } from "cottontail:_events";
import { TextEncoder, TextDecoder } from "cottontail:_encoding";

const bytesOf = data => {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError("Expected a BufferSource");
};
const buffer = bytes => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const normAlg = alg => (typeof alg === "string" ? { name: alg } : { ...alg });
const hashName = h => (typeof h === "string" ? h : h?.name ?? "").toUpperCase();
const notSupported = what => new DOMException(`${what} is not supported`, "NotSupportedError");
const dataError = what => new DOMException(what, "DataError");
const b64u = bytes => native.base64Encode(bytes, true);
const unb64u = (s, what) => {
  if (typeof s !== "string") throw dataError(`JWK is missing "${what}"`);
  try { return native.base64Decode(s, true); } catch { throw dataError(`JWK "${what}" is not base64url`); }
};
const random = n => native.randomFill(new Uint8Array(n));

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const equalBytes = (a, b) => a.length === b.length && native.timingSafeEqual(a, b);

/** Runs a native primitive, reporting failures as OperationError. */
function op(fn) {
  try { return fn(); }
  catch (e) {
    if (e instanceof DOMException || e instanceof TypeError) throw e;
    throw new DOMException(e?.message ?? String(e), "OperationError");
  }
}

// ---------------------------------------------------------------- DER

const TAG = { INT: 0x02, BIT: 0x03, OCT: 0x04, NULL: 0x05, OID: 0x06, SEQ: 0x30 };

function derParse(bytes) {
  const [node, end] = derNode(bytes, 0);
  if (end !== bytes.length) throw dataError("Trailing data after DER structure");
  return node;
}
function derNode(bytes, offset) {
  if (offset + 2 > bytes.length) throw dataError("Truncated DER");
  const tag = bytes[offset];
  let len = bytes[offset + 1];
  let pos = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || pos + n > bytes.length) throw dataError("Invalid DER length");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + bytes[pos++];
  }
  if (pos + len > bytes.length) throw dataError("Truncated DER");
  const content = bytes.subarray(pos, pos + len);
  const node = { tag, content };
  if (tag & 0x20) {
    node.children = [];
    for (let o = 0; o < content.length;) {
      const [child, next] = derNode(content, o);
      node.children.push(child);
      o = next;
    }
  }
  return [node, pos + len];
}
function derEncode(tag, ...parts) {
  const content = concat(...parts);
  const n = content.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
  return concat(new Uint8Array([tag, ...len]), content);
}
const derSeq = (...parts) => derEncode(TAG.SEQ, ...parts);
const derOct = bytes => derEncode(TAG.OCT, bytes);
const derBit = bytes => derEncode(TAG.BIT, new Uint8Array([0]), bytes);
const derNull = () => derEncode(TAG.NULL);
function derInt(bytes) {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  bytes = bytes.subarray(i);
  return derEncode(TAG.INT, bytes[0] & 0x80 ? concat(new Uint8Array([0]), bytes) : bytes);
}
function derOid(oid) {
  const parts = oid.split(".").map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128)) stack.unshift((v & 0x7f) | 0x80);
    out.push(...stack);
  }
  return derEncode(TAG.OID, new Uint8Array(out));
}
function oidString(node) {
  if (node?.tag !== TAG.OID) throw dataError("Expected an OBJECT IDENTIFIER");
  const b = node.content;
  const parts = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) { parts.push(v); v = 0; }
  }
  return parts.join(".");
}
/** Unsigned big-endian integer from a DER INTEGER (leading zeros removed). */
function intBytes(node) {
  if (node?.tag !== TAG.INT) throw dataError("Expected an INTEGER");
  let b = node.content;
  while (b.length > 1 && b[0] === 0) b = b.subarray(1);
  return b.slice();
}
function bitString(node) {
  if (node?.tag !== TAG.BIT || node.content[0] !== 0) throw dataError("Expected a BIT STRING");
  return node.content.slice(1);
}
const octets = node => {
  if (node?.tag !== TAG.OCT) throw dataError("Expected an OCTET STRING");
  return node.content.slice();
};

const OID = {
  rsa: "1.2.840.113549.1.1.1",
  rsaPss: "1.2.840.113549.1.1.10",
  ec: "1.2.840.10045.2.1",
  "P-256": "1.2.840.10045.3.1.7",
  "P-384": "1.3.132.0.34",
  Ed25519: "1.3.101.112",
  X25519: "1.3.101.110",
  "ML-DSA-44": "2.16.840.1.101.3.4.3.17",
  "ML-DSA-65": "2.16.840.1.101.3.4.3.18",
  "ML-DSA-87": "2.16.840.1.101.3.4.3.19",
  "ML-KEM-512": "2.16.840.1.101.3.4.4.1",
  "ML-KEM-768": "2.16.840.1.101.3.4.4.2",
  "ML-KEM-1024": "2.16.840.1.101.3.4.4.3",
};

/** Parses SubjectPublicKeyInfo → { oid, params, key }. */
function parseSpki(bytes) {
  const root = derParse(bytes);
  const [alg, key] = root.children ?? [];
  if (root.tag !== TAG.SEQ || alg?.tag !== TAG.SEQ) throw dataError("Invalid SubjectPublicKeyInfo");
  return { oid: oidString(alg.children[0]), params: alg.children[1], key: bitString(key) };
}
const encodeSpki = (algId, key) => derSeq(algId, derBit(key));

/** Parses PKCS #8 PrivateKeyInfo → { oid, params, key, publicKey? }. */
function parsePkcs8(bytes) {
  const root = derParse(bytes);
  const [version, alg, key, ...rest] = root.children ?? [];
  if (root.tag !== TAG.SEQ || version?.tag !== TAG.INT || alg?.tag !== TAG.SEQ) throw dataError("Invalid PKCS #8 PrivateKeyInfo");
  const publicKey = rest.find(n => n.tag === 0x81)?.content.slice(1);
  return { oid: oidString(alg.children[0]), params: alg.children[1], key: octets(key), publicKey };
}
const encodePkcs8 = (algId, key) => derSeq(derInt(new Uint8Array([0])), algId, derOct(key));

// ---------------------------------------------------------------- keys

const internal = Symbol("internal");
let keyData;

// Never expose metadata used by operations: typed arrays cannot be frozen,
// and even a frozen outer object does not protect a nested hash descriptor.
function algorithmCopy(algorithm) {
  const copy = { ...algorithm };
  if (copy.hash) copy.hash = Object.freeze({ ...copy.hash });
  if (copy.publicExponent) copy.publicExponent = copy.publicExponent.slice();
  return Object.freeze(copy);
}

export class CryptoKey {
  #data;
  #algorithm;
  constructor(key, data, type, algorithm, extractable, usages) {
    if (key !== internal) throw new TypeError("Illegal constructor");
    this.#data = data;
    this.#algorithm = algorithmCopy(algorithm);
    Object.defineProperties(this, {
      type: { value: type, enumerable: true },
      algorithm: { get: () => algorithmCopy(this.#algorithm), enumerable: true },
      extractable: { value: !!extractable, enumerable: true },
      usages: { value: Object.freeze([...usages]), enumerable: true },
    });
  }
  static { keyData = key => key.#data; }
  [Symbol.for("cottontail.inspect")]() {
    return `CryptoKey { type: ${JSON.stringify(this.type)}, algorithm: ${JSON.stringify(this.algorithm)}, extractable: ${this.extractable}, usages: ${JSON.stringify(this.usages)} }`;
  }
}

function requireKey(key, usage, names) {
  if (!(key instanceof CryptoKey)) throw new TypeError("Expected a CryptoKey");
  if (usage && !key.usages.includes(usage)) throw new DOMException(`Key does not support '${usage}'`, "InvalidAccessError");
  if (names && !names.includes(key.algorithm.name)) throw new DOMException(`Key algorithm ${key.algorithm.name} cannot be used here`, "InvalidAccessError");
}

function checkUsages(usages, allowed, type) {
  for (const u of usages) {
    if (!allowed.includes(u)) throw new DOMException(`Usage '${u}' is not valid for a ${type} key`, "SyntaxError");
  }
}

// ---------------------------------------------------------------- algorithms

const HASHES = ["SHA-1", "SHA-256", "SHA-384", "SHA-512"];
const HASH_LEN = { "SHA-1": 20, "SHA-256": 32, "SHA-384": 48, "SHA-512": 64 };
const digest = (hash, data) => native.digest(hash, data);
function hashOf(alg, required = true) {
  const h = hashName(alg.hash);
  if (!HASHES.includes(h)) {
    if (!required && !alg.hash) return undefined;
    throw notSupported(`Hash ${alg.hash?.name ?? alg.hash}`);
  }
  return h;
}

const CURVE_SIZE = { "P-256": 32, "P-384": 48 };
const ML_DSA = { "ML-DSA-44": 44, "ML-DSA-65": 65, "ML-DSA-87": 87 };
const ML_KEM = { "ML-KEM-512": 512, "ML-KEM-768": 768, "ML-KEM-1024": 1024 };

const NAMES = [
  "HMAC", "AES-GCM", "HKDF", "PBKDF2", "ECDSA", "ECDH", "Ed25519", "X25519",
  "RSASSA-PKCS1-v1_5", "RSA-PSS", "RSA-OAEP", ...Object.keys(ML_DSA), ...Object.keys(ML_KEM),
];
const canonical = name => {
  const upper = String(name).toUpperCase();
  const found = NAMES.find(n => n.toUpperCase() === upper);
  if (!found) throw notSupported(`Algorithm ${name}`);
  return found;
};

// Usages per algorithm: [private/secret, public].
const USAGES = {
  HMAC: [["sign", "verify"]],
  "AES-GCM": [["encrypt", "decrypt", "wrapKey", "unwrapKey"]],
  HKDF: [["deriveBits", "deriveKey"]],
  PBKDF2: [["deriveBits", "deriveKey"]],
  ECDSA: [["sign"], ["verify"]],
  Ed25519: [["sign"], ["verify"]],
  "RSASSA-PKCS1-v1_5": [["sign"], ["verify"]],
  "RSA-PSS": [["sign"], ["verify"]],
  "RSA-OAEP": [["decrypt", "unwrapKey"], ["encrypt", "wrapKey"]],
  ECDH: [["deriveBits", "deriveKey"], []],
  X25519: [["deriveBits", "deriveKey"], []],
};
for (const n of Object.keys(ML_DSA)) USAGES[n] = [["sign"], ["verify"]];
for (const n of Object.keys(ML_KEM)) USAGES[n] = [["decapsulateBits", "decapsulateKey"], ["encapsulateBits", "encapsulateKey"]];

const isSecretAlg = name => ["HMAC", "AES-GCM", "HKDF", "PBKDF2"].includes(name);

function makeKey(data, type, algorithm, extractable, usages) {
  const [priv, pub] = USAGES[algorithm.name];
  checkUsages(usages, type === "public" ? pub : priv, type);
  if (type !== "public" && usages.length === 0) throw new DOMException("Usages cannot be empty", "SyntaxError");
  return new CryptoKey(internal, data, type, algorithm, extractable, usages);
}

// ---- RSA helpers (BigInt for key generation; native modPow for the math)

const toBig = bytes => bytes.length ? BigInt("0x" + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")) : 0n;
function fromBig(n, length) {
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const out = new Uint8Array(length ?? hex.length / 2);
  const bytes = hex.length / 2;
  for (let i = 0; i < bytes; i++) out[out.length - bytes + i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}
const bitLength = bytes => {
  let i = 0;
  while (i < bytes.length && bytes[i] === 0) i++;
  if (i === bytes.length) return 0;
  return (bytes.length - i - 1) * 8 + (32 - Math.clz32(bytes[i]));
};
function modInverse(a, m) {
  let [r0, r1, s0, s1] = [a % m, m, 1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  if (r0 !== 1n) return null;
  return ((s0 % m) + m) % m;
}
const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };

const SMALL_PRIMES = (() => {
  const out = [];
  for (let n = 3; out.length < 300; n += 2) if (out.every(p => n % p !== 0)) out.push(n);
  return out.map(BigInt);
})();

async function isProbablePrime(n, rounds) {
  for (const p of SMALL_PRIMES) if (n % p === 0n) return n === p;
  const nBytes = fromBig(n);
  const n1 = n - 1n;
  let d = n1, s = 0;
  while ((d & 1n) === 0n) { d >>= 1n; s++; }
  const dBytes = fromBig(d);
  const two = new Uint8Array([2]);
  outer: for (let i = 0; i < rounds; i++) {
    const a = 2n + toBig(random(nBytes.length)) % (n - 3n);
    let x = toBig(await native.modPowAsync(nBytes, dBytes, fromBig(a, nBytes.length), true));
    if (x === 1n || x === n1) continue;
    for (let r = 1; r < s; r++) {
      x = toBig(await native.modPowAsync(nBytes, two, fromBig(x, nBytes.length), true));
      if (x === n1) continue outer;
    }
    return false;
  }
  return true;
}

async function randomPrime(bits) {
  const length = Math.ceil(bits / 8);
  const excess = length * 8 - bits;
  for (;;) {
    const b = random(length);
    b[0] &= 0xff >> excess;
    b[0] |= 0xc0 >> excess; // top two bits set: p * q has exactly 2 * bits bits
    if (excess > 6) b[1] |= 0x80;
    b[length - 1] |= 1;
    const n = toBig(b);
    if (await isProbablePrime(n, bits >= 1024 ? 5 : 8)) return n;
  }
}

async function rsaGenerate(modulusLength, publicExponent) {
  if (!Number.isInteger(modulusLength) || modulusLength < 1024 || modulusLength > 8192 || modulusLength % 8) {
    throw new DOMException("modulusLength must be a multiple of 8 between 1024 and 8192", "OperationError");
  }
  const e = toBig(publicExponent);
  if (e < 3n || (e & 1n) === 0n) throw new DOMException("Invalid public exponent", "OperationError");
  for (;;) {
    const p = await randomPrime(modulusLength >> 1);
    const q = await randomPrime(modulusLength - (modulusLength >> 1));
    if (p === q) continue;
    const p1 = p - 1n, q1 = q - 1n;
    const lambda = p1 / gcd(p1, q1) * q1;
    const d = modInverse(e, lambda);
    if (d === null) continue;
    const n = p * q;
    return {
      n: fromBig(n), e: fromBig(e), d: fromBig(d), p: fromBig(p), q: fromBig(q),
      dp: fromBig(d % p1), dq: fromBig(d % q1), qi: fromBig(modInverse(q, p)),
    };
  }
}

async function rsaPower(k, x, secret) {
  try { return await native.modPowAsync(k.n, secret ? k.d : k.e, x, secret); }
  catch (e) { throw new DOMException(e?.message ?? String(e), "OperationError"); }
}
const rsaPublic = (k, x) => rsaPower(k, x, false);
const rsaPrivate = (k, x) => rsaPower(k, x, true);
const rsaLength = k => k.n.length;

const DIGEST_INFO = {
  "SHA-1": "3021300906052b0e03021a05000414",
  "SHA-256": "3031300d060960864801650304020105000420",
  "SHA-384": "3041300d060960864801650304020205000430",
  "SHA-512": "3051300d060960864801650304020305000440",
};
const hexBytes = hex => new Uint8Array(hex.match(/../g).map(h => parseInt(h, 16)));

function pkcs1Encode(hash, data, k) {
  const t = concat(hexBytes(DIGEST_INFO[hash]), digest(hash, data));
  if (k < t.length + 11) throw new DOMException("RSA key is too short for this hash", "OperationError");
  const em = new Uint8Array(k).fill(0xff);
  em[0] = 0; em[1] = 1;
  em[k - t.length - 1] = 0;
  em.set(t, k - t.length);
  return em;
}

function mgf1(hash, seed, length) {
  const out = new Uint8Array(length);
  const h = HASH_LEN[hash];
  for (let counter = 0, o = 0; o < length; counter++, o += h) {
    const c = new Uint8Array([counter >>> 24, (counter >>> 16) & 0xff, (counter >>> 8) & 0xff, counter & 0xff]);
    const block = digest(hash, concat(seed, c));
    out.set(block.subarray(0, Math.min(h, length - o)), o);
  }
  return out;
}

function pssEncode(hash, data, emBits, saltLength) {
  const hLen = HASH_LEN[hash];
  const emLen = Math.ceil(emBits / 8);
  if (emLen < hLen + saltLength + 2) throw new DOMException("RSA key is too short for this salt length", "OperationError");
  const mHash = digest(hash, data);
  const salt = random(saltLength);
  const h = digest(hash, concat(new Uint8Array(8), mHash, salt));
  const db = new Uint8Array(emLen - hLen - 1);
  db[emLen - saltLength - hLen - 2] = 1;
  db.set(salt, db.length - saltLength);
  const mask = mgf1(hash, h, db.length);
  for (let i = 0; i < db.length; i++) db[i] ^= mask[i];
  db[0] &= 0xff >> (8 * emLen - emBits);
  return concat(db, h, new Uint8Array([0xbc]));
}

function pssVerify(hash, data, em, emBits, saltLength) {
  const hLen = HASH_LEN[hash];
  const emLen = Math.ceil(emBits / 8);
  if (em.length > emLen) {
    if (em.subarray(0, em.length - emLen).some(b => b !== 0)) return false;
    em = em.subarray(em.length - emLen);
  }
  if (emLen < hLen + saltLength + 2 || em[emLen - 1] !== 0xbc) return false;
  const db = em.slice(0, emLen - hLen - 1);
  const h = em.subarray(emLen - hLen - 1, emLen - 1);
  const topMask = 0xff >> (8 * emLen - emBits);
  if (db[0] & ~topMask) return false;
  const mask = mgf1(hash, h, db.length);
  for (let i = 0; i < db.length; i++) db[i] ^= mask[i];
  db[0] &= topMask;
  const psLen = emLen - hLen - saltLength - 2;
  for (let i = 0; i < psLen; i++) if (db[i] !== 0) return false;
  if (db[psLen] !== 1) return false;
  const salt = db.subarray(db.length - saltLength);
  const expected = digest(hash, concat(new Uint8Array(8), digest(hash, data), salt));
  return equalBytes(expected, h);
}

function oaepEncrypt(key, hash, label, message) {
  const k = rsaLength(key);
  const hLen = HASH_LEN[hash];
  if (message.length > k - 2 * hLen - 2) throw new DOMException("Message is too long for RSA-OAEP", "OperationError");
  const db = concat(digest(hash, label), new Uint8Array(k - message.length - 2 * hLen - 2), new Uint8Array([1]), message);
  const seed = random(hLen);
  const dbMask = mgf1(hash, seed, db.length);
  for (let i = 0; i < db.length; i++) db[i] ^= dbMask[i];
  const seedMask = mgf1(hash, db, hLen);
  for (let i = 0; i < hLen; i++) seed[i] ^= seedMask[i];
  return rsaPublic(key, concat(new Uint8Array([0]), seed, db));
}

async function oaepDecrypt(key, hash, label, ciphertext) {
  label = label.slice();
  const k = rsaLength(key);
  const hLen = HASH_LEN[hash];
  const fail = () => new DOMException("RSA-OAEP decryption failed", "OperationError");
  if (ciphertext.length !== k || k < 2 * hLen + 2) throw fail();
  const em = await rsaPrivate(key, ciphertext);
  const seed = em.slice(1, 1 + hLen);
  const db = em.slice(1 + hLen);
  const seedMask = mgf1(hash, db, hLen);
  for (let i = 0; i < hLen; i++) seed[i] ^= seedMask[i];
  const dbMask = mgf1(hash, seed, db.length);
  for (let i = 0; i < db.length; i++) db[i] ^= dbMask[i];
  // Accumulate every check before deciding, to avoid an obvious padding oracle.
  let bad = em[0] !== 0 ? 1 : 0;
  bad |= equalBytes(db.subarray(0, hLen), digest(hash, label)) ? 0 : 1;
  let separator = -1;
  for (let i = hLen; i < db.length; i++) {
    const isOne = db[i] === 1 ? 1 : 0;
    const isZero = db[i] === 0 ? 1 : 0;
    if (separator < 0 && isOne) separator = i;
    else if (separator < 0 && !isZero) bad = 1;
  }
  if (bad || separator < 0) throw fail();
  return db.slice(separator + 1);
}

// ---- import

const rsaAlgorithm = (name, k, hash) => ({ name, modulusLength: bitLength(k.n), publicExponent: k.e.slice(), hash: { name: hash } });

function importRsa(format, data, alg, name) {
  const hash = hashOf(alg);
  let k, type;
  if (format === "spki") {
    const spki = parseSpki(bytesOf(data));
    if (spki.oid !== OID.rsa && spki.oid !== OID.rsaPss) throw dataError("Not an RSA key");
    const [n, e] = derParse(spki.key).children ?? [];
    k = { n: intBytes(n), e: intBytes(e) };
    type = "public";
  } else if (format === "pkcs8") {
    const p8 = parsePkcs8(bytesOf(data));
    if (p8.oid !== OID.rsa && p8.oid !== OID.rsaPss) throw dataError("Not an RSA key");
    const f = derParse(p8.key).children ?? [];
    if (f.length < 9) throw dataError("Invalid RSAPrivateKey");
    const [, n, e, d, p, q, dp, dq, qi] = f.map(intBytes);
    k = { n, e, d, p, q, dp, dq, qi };
    type = "private";
  } else if (format === "jwk") {
    if (data?.kty !== "RSA") throw dataError("JWK kty must be RSA");
    k = { n: unb64u(data.n, "n"), e: unb64u(data.e, "e") };
    type = "public";
    if (data.d !== undefined) {
      k.d = unb64u(data.d, "d");
      for (const f of ["p", "q", "dp", "dq", "qi"]) if (data[f] !== undefined) k[f] = unb64u(data[f], f);
      type = "private";
    }
  } else throw notSupported(`Key format ${format} for ${name}`);
  while (k.n.length > 1 && k.n[0] === 0) k.n = k.n.subarray(1);
  if (!(k.n[k.n.length - 1] & 1) || bitLength(k.n) < 512) throw dataError("Invalid RSA modulus");
  return { data: k, type, algorithm: rsaAlgorithm(name, k, hash) };
}

const JWK_RSA_ALG = {
  "RSASSA-PKCS1-v1_5": { "SHA-1": "RS1", "SHA-256": "RS256", "SHA-384": "RS384", "SHA-512": "RS512" },
  "RSA-PSS": { "SHA-1": "PS1", "SHA-256": "PS256", "SHA-384": "PS384", "SHA-512": "PS512" },
  "RSA-OAEP": { "SHA-1": "RSA-OAEP", "SHA-256": "RSA-OAEP-256", "SHA-384": "RSA-OAEP-384", "SHA-512": "RSA-OAEP-512" },
};

function exportRsa(format, key) {
  const k = keyData(key);
  const rsaId = derSeq(derOid(OID.rsa), derNull());
  if (format === "spki") {
    if (key.type !== "public") throw new DOMException("spki requires a public key", "InvalidAccessError");
    return buffer(encodeSpki(rsaId, derSeq(derInt(k.n), derInt(k.e))));
  }
  if (format === "pkcs8") {
    if (key.type !== "private") throw new DOMException("pkcs8 requires a private key", "InvalidAccessError");
    if (!k.p) throw new DOMException("Cannot export a private key without its primes as pkcs8", "OperationError");
    const body = derSeq(...[new Uint8Array([0]), k.n, k.e, k.d, k.p, k.q, k.dp, k.dq, k.qi].map(derInt));
    return buffer(encodePkcs8(rsaId, body));
  }
  if (format === "jwk") {
    const jwk = { kty: "RSA", alg: JWK_RSA_ALG[key.algorithm.name][key.algorithm.hash.name], n: b64u(k.n), e: b64u(k.e) };
    if (key.type === "private") {
      jwk.d = b64u(k.d);
      for (const f of ["p", "q", "dp", "dq", "qi"]) if (k[f]) jwk[f] = b64u(k[f]);
    }
    return jwk;
  }
  throw notSupported(`Key format ${format} for ${key.algorithm.name}`);
}

function curveOf(alg) {
  const curve = alg.namedCurve;
  if (!(curve in CURVE_SIZE)) throw notSupported(`Curve ${curve}`);
  return curve;
}

function importEc(format, data, alg, name) {
  const curve = curveOf(alg);
  const size = CURVE_SIZE[curve];
  let k, type;
  const checkCurve = params => {
    if (oidString(params) !== OID[curve]) throw dataError(`Key is not on curve ${curve}`);
  };
  if (format === "raw") {
    k = { curve, pub: op(() => native.ecCheckPublic(curve, bytesOf(data))) };
    type = "public";
  } else if (format === "spki") {
    const spki = parseSpki(bytesOf(data));
    if (spki.oid !== OID.ec) throw dataError("Not an EC key");
    checkCurve(spki.params);
    k = { curve, pub: op(() => native.ecCheckPublic(curve, spki.key)) };
    type = "public";
  } else if (format === "pkcs8") {
    const p8 = parsePkcs8(bytesOf(data));
    if (p8.oid !== OID.ec) throw dataError("Not an EC key");
    checkCurve(p8.params);
    const ecKey = derParse(p8.key).children ?? [];
    const d = octets(ecKey[1]);
    if (d.length !== size) throw dataError("Invalid EC private key length");
    k = { curve, d, pub: op(() => native.ecPublic(curve, d)) };
    type = "private";
  } else if (format === "jwk") {
    if (data?.kty !== "EC" || data.crv !== curve) throw dataError(`JWK must be an EC key on ${curve}`);
    const x = unb64u(data.x, "x"), y = unb64u(data.y, "y");
    if (x.length !== size || y.length !== size) throw dataError("Invalid EC coordinates");
    k = { curve, pub: op(() => native.ecCheckPublic(curve, concat(new Uint8Array([4]), x, y))) };
    type = "public";
    if (data.d !== undefined) {
      const d = unb64u(data.d, "d");
      if (d.length !== size) throw dataError("Invalid EC private key length");
      const pub = op(() => native.ecPublic(curve, d));
      if (!equalBytes(pub, k.pub)) throw dataError("EC private key does not match the public key");
      k.d = d;
      type = "private";
    }
  } else throw notSupported(`Key format ${format} for ${name}`);
  return { data: k, type, algorithm: { name, namedCurve: curve } };
}

function exportEc(format, key) {
  const k = keyData(key);
  const size = CURVE_SIZE[k.curve];
  const algId = derSeq(derOid(OID.ec), derOid(OID[k.curve]));
  if (format === "raw") {
    if (key.type !== "public") throw new DOMException("raw requires a public key", "InvalidAccessError");
    return buffer(k.pub.slice());
  }
  if (format === "spki") {
    if (key.type !== "public") throw new DOMException("spki requires a public key", "InvalidAccessError");
    return buffer(encodeSpki(algId, k.pub));
  }
  if (format === "pkcs8") {
    if (key.type !== "private") throw new DOMException("pkcs8 requires a private key", "InvalidAccessError");
    const ecKey = derSeq(derInt(new Uint8Array([1])), derOct(k.d), derEncode(0xa1, derBit(k.pub)));
    return buffer(encodePkcs8(algId, ecKey));
  }
  if (format === "jwk") {
    const jwk = { kty: "EC", crv: k.curve, x: b64u(k.pub.subarray(1, 1 + size)), y: b64u(k.pub.subarray(1 + size)) };
    if (key.type === "private") jwk.d = b64u(k.d);
    return jwk;
  }
  throw notSupported(`Key format ${format} for ${key.algorithm.name}`);
}

// Ed25519 / X25519 ("OKP")
const okpPublic = (name, priv) => op(() => (name === "Ed25519" ? native.ed25519Public(priv) : native.x25519Public(priv)));

function importOkp(format, data, alg, name) {
  let k, type;
  const check32 = b => { if (b.length !== 32) throw dataError(`${name} keys are 32 bytes`); return b; };
  if (format === "raw" || format === "raw-public") {
    k = { pub: check32(bytesOf(data).slice()) };
    type = "public";
  } else if (format === "spki") {
    const spki = parseSpki(bytesOf(data));
    if (spki.oid !== OID[name]) throw dataError(`Not an ${name} key`);
    k = { pub: check32(spki.key) };
    type = "public";
  } else if (format === "pkcs8") {
    const p8 = parsePkcs8(bytesOf(data));
    if (p8.oid !== OID[name]) throw dataError(`Not an ${name} key`);
    const priv = check32(octets(derParse(p8.key)));
    k = { priv, pub: okpPublic(name, priv) };
    type = "private";
  } else if (format === "jwk") {
    if (data?.kty !== "OKP" || data.crv !== name) throw dataError(`JWK must be an OKP key with crv ${name}`);
    k = { pub: check32(unb64u(data.x, "x")) };
    type = "public";
    if (data.d !== undefined) {
      const priv = check32(unb64u(data.d, "d"));
      if (!equalBytes(okpPublic(name, priv), k.pub)) throw dataError(`${name} private key does not match the public key`);
      k.priv = priv;
      type = "private";
    }
  } else throw notSupported(`Key format ${format} for ${name}`);
  return { data: k, type, algorithm: { name } };
}

function exportOkp(format, key) {
  const k = keyData(key);
  const name = key.algorithm.name;
  if (format === "raw" || format === "raw-public") {
    if (key.type !== "public") throw new DOMException(`${format} requires a public key`, "InvalidAccessError");
    return buffer(k.pub.slice());
  }
  if (format === "spki") {
    if (key.type !== "public") throw new DOMException("spki requires a public key", "InvalidAccessError");
    return buffer(encodeSpki(derSeq(derOid(OID[name])), k.pub));
  }
  if (format === "pkcs8") {
    if (key.type !== "private") throw new DOMException("pkcs8 requires a private key", "InvalidAccessError");
    return buffer(encodePkcs8(derSeq(derOid(OID[name])), derOct(k.priv)));
  }
  if (format === "jwk") {
    const jwk = { kty: "OKP", crv: name, x: b64u(k.pub) };
    if (key.type === "private") jwk.d = b64u(k.priv);
    return jwk;
  }
  throw notSupported(`Key format ${format} for ${name}`);
}

// ML-DSA / ML-KEM: private keys are stored as seeds (32 / 64 bytes).
const pqSeedLength = name => (name in ML_DSA ? 32 : 64);
const pqPublic = (name, seed) => op(() => (name in ML_DSA ? native.mldsaPublic(ML_DSA[name], seed) : native.mlkemPublic(ML_KEM[name], seed)));

function importPq(format, data, alg, name) {
  const seedLength = pqSeedLength(name);
  let k, type;
  const fromSeed = seed => {
    if (seed.length !== seedLength) throw dataError(`${name} seeds are ${seedLength} bytes`);
    return { seed, pub: pqPublic(name, seed) };
  };
  if (format === "raw-public") {
    k = { pub: bytesOf(data).slice() };
    type = "public";
  } else if (format === "raw-seed") {
    k = fromSeed(bytesOf(data).slice());
    type = "private";
  } else if (format === "spki") {
    const spki = parseSpki(bytesOf(data));
    if (spki.oid !== OID[name]) throw dataError(`Not an ${name} key`);
    k = { pub: spki.key };
    type = "public";
  } else if (format === "pkcs8") {
    const p8 = parsePkcs8(bytesOf(data));
    if (p8.oid !== OID[name]) throw dataError(`Not an ${name} key`);
    // The private key is a CHOICE: seed [0], expandedKey, or both { seed, expandedKey }.
    const choice = derParse(p8.key);
    let seed;
    if (choice.tag === 0x80) seed = choice.content.slice();
    else if (choice.tag === TAG.SEQ && choice.children?.[0]?.tag === TAG.OCT) seed = octets(choice.children[0]);
    else throw notSupported(`${name} private keys without a seed`);
    k = fromSeed(seed);
    type = "private";
  } else if (format === "jwk" && name in ML_DSA) {
    if (data?.kty !== "AKP" || data.alg !== name) throw dataError(`JWK must be an AKP key with alg ${name}`);
    k = { pub: unb64u(data.pub, "pub") };
    type = "public";
    if (data.priv !== undefined) {
      const derived = fromSeed(unb64u(data.priv, "priv"));
      if (!equalBytes(derived.pub, k.pub)) throw dataError(`${name} private key does not match the public key`);
      k = derived;
      type = "private";
    }
  } else throw notSupported(`Key format ${format} for ${name}`);
  return { data: k, type, algorithm: { name } };
}

function exportPq(format, key) {
  const k = keyData(key);
  const name = key.algorithm.name;
  const needPublic = () => { if (key.type !== "public") throw new DOMException(`${format} requires a public key`, "InvalidAccessError"); };
  const needPrivate = () => { if (key.type !== "private") throw new DOMException(`${format} requires a private key`, "InvalidAccessError"); };
  if (format === "raw-public") { needPublic(); return buffer(k.pub.slice()); }
  if (format === "raw-seed") { needPrivate(); return buffer(k.seed.slice()); }
  if (format === "spki") { needPublic(); return buffer(encodeSpki(derSeq(derOid(OID[name])), k.pub)); }
  if (format === "pkcs8") { needPrivate(); return buffer(encodePkcs8(derSeq(derOid(OID[name])), derEncode(0x80, k.seed))); }
  if (format === "jwk" && name in ML_DSA) {
    const jwk = { kty: "AKP", alg: name, pub: b64u(k.pub) };
    if (key.type === "private") jwk.priv = b64u(k.seed);
    return jwk;
  }
  throw notSupported(`Key format ${format} for ${name}`);
}

function importSecret(format, data, alg, name) {
  let raw;
  if (format === "raw" || format === "raw-secret") raw = bytesOf(data).slice();
  else if (format === "jwk") {
    if (data?.kty !== "oct") throw dataError("JWK kty must be oct");
    raw = unb64u(data.k, "k");
  } else throw notSupported(`Key format ${format} for ${name}`);
  const algorithm = { name };
  if (name === "AES-GCM") {
    if (raw.length !== 16 && raw.length !== 32) throw dataError("AES key must be 128 or 256 bits");
    algorithm.length = raw.length * 8;
  }
  if (name === "HMAC") {
    algorithm.hash = { name: hashOf(alg) };
    algorithm.length = raw.length * 8;
  }
  return { data: raw, type: "secret", algorithm };
}

function exportSecret(format, key) {
  const raw = keyData(key);
  if (format === "raw" || format === "raw-secret") return buffer(raw.slice());
  if (format === "jwk") return { kty: "oct", k: b64u(raw) };
  throw notSupported(`Key format ${format}`);
}

function family(name) {
  if (isSecretAlg(name)) return { import: importSecret, export: exportSecret };
  if (name.startsWith("RSA")) return { import: importRsa, export: exportRsa };
  if (name === "ECDSA" || name === "ECDH") return { import: importEc, export: exportEc };
  if (name === "Ed25519" || name === "X25519") return { import: importOkp, export: exportOkp };
  return { import: importPq, export: exportPq };
}

/** The public half of a private key's data. */
function publicData(name, d) {
  if (name.startsWith("RSA")) return { n: d.n, e: d.e };
  if (name === "ECDSA" || name === "ECDH") return { curve: d.curve, pub: d.pub };
  return { pub: d.pub };
}

// ---------------------------------------------------------------- derive / encapsulate helpers

function deriveShared(alg, key) {
  const name = key.algorithm.name;
  const peer = alg.public;
  if (!(peer instanceof CryptoKey) || peer.type !== "public" || peer.algorithm.name !== name) {
    throw new DOMException(`${name} requires a public key of the same algorithm in "public"`, "InvalidAccessError");
  }
  if (key.type !== "private") throw new DOMException(`${name} requires a private key`, "InvalidAccessError");
  const mine = keyData(key), theirs = keyData(peer);
  if (name === "ECDH") {
    if (mine.curve !== theirs.curve) throw new DOMException("Keys are on different curves", "InvalidAccessError");
    return op(() => native.ecdh(mine.curve, mine.d, theirs.pub));
  }
  return op(() => native.x25519(mine.priv, theirs.pub));
}

function truncateBits(bytes, length) {
  if (length === null || length === undefined) return bytes;
  if (length > bytes.length * 8) throw new DOMException("length is larger than the derived secret", "OperationError");
  const out = bytes.slice(0, Math.ceil(length / 8));
  if (length % 8) out[out.length - 1] &= 0xff << (8 - (length % 8));
  return out;
}

async function derive(alg, key, length) {
  const name = key.algorithm.name;
  requireAlgorithm(alg, key);
  if (length !== null && length !== undefined && (!Number.isSafeInteger(length) || length < 0)) {
    throw new DOMException("length must be a non-negative integer", "OperationError");
  }
  if (name === "ECDH" || name === "X25519") return truncateBits(deriveShared(alg, key), length);
  if (length === null || length === undefined || length % 8) throw new DOMException("length must be a multiple of 8", "OperationError");
  if (name === "HKDF") return native.hkdf(hashOf(alg), keyData(key), bytesOf(alg.salt), bytesOf(alg.info), length / 8);
  if (name === "PBKDF2") {
    if (!Number.isInteger(alg.iterations) || alg.iterations < 1 || alg.iterations > 0xffffffff) throw new DOMException("iterations must be a positive 32-bit integer", "OperationError");
    const hash = hashOf(alg), salt = bytesOf(alg.salt);
    try { return await native.pbkdf2(hash, keyData(key), salt, alg.iterations, length / 8); }
    catch (e) { throw new DOMException(e?.message ?? String(e), "OperationError"); }
  }
  throw notSupported(`deriveBits with ${name}`);
}

function derivedKeyLength(target) {
  const name = canonical(target.name);
  if (name === "AES-GCM") return target.length ?? 256;
  if (name === "HMAC") return target.length ?? (["SHA-384", "SHA-512"].includes(hashOf(target)) ? 1024 : 512);
  if (name === "HKDF" || name === "PBKDF2") return null;
  throw notSupported(`Deriving a ${name} key`);
}

function requireKem(alg, key, usage, type) {
  requireKey(key, usage, Object.keys(ML_KEM));
  if (canonical(normAlg(alg).name) !== key.algorithm.name) throw new DOMException("Algorithm does not match the key", "InvalidAccessError");
  if (key.type !== type) throw new DOMException(`${usage} requires a ${type} key`, "InvalidAccessError");
}

function requireAlgorithm(alg, key) {
  if (canonical(alg.name) !== key.algorithm.name) throw new DOMException("Algorithm does not match the key", "InvalidAccessError");
}

function checkJwk(jwk, imported, extractable, usages) {
  const { name, hash, length, namedCurve } = imported.algorithm;
  if (jwk.ext !== undefined && typeof jwk.ext !== "boolean") throw dataError("JWK ext must be boolean");
  if (jwk.ext === false && extractable) throw dataError("JWK is not extractable");
  if (jwk.key_ops !== undefined) {
    if (!Array.isArray(jwk.key_ops) || jwk.key_ops.some(u => typeof u !== "string") ||
        new Set(jwk.key_ops).size !== jwk.key_ops.length || usages.some(u => !jwk.key_ops.includes(u))) {
      throw dataError("JWK key_ops does not permit the requested usages");
    }
  }
  const expectedUse = ["HMAC", "ECDSA", "Ed25519", "RSASSA-PKCS1-v1_5", "RSA-PSS", ...Object.keys(ML_DSA)].includes(name) ? "sig" : "enc";
  if (usages.length && jwk.use !== undefined && jwk.use !== expectedUse) throw dataError("JWK use does not match the requested algorithm");
  let expectedAlg;
  if (name === "HMAC") expectedAlg = { "SHA-1": "HS1", "SHA-256": "HS256", "SHA-384": "HS384", "SHA-512": "HS512" }[hash.name];
  else if (name === "AES-GCM") expectedAlg = `A${length}GCM`;
  else if (name.startsWith("RSA")) expectedAlg = JWK_RSA_ALG[name][hash.name];
  else if (name === "ECDSA") expectedAlg = { "P-256": "ES256", "P-384": "ES384" }[namedCurve];
  else if (name === "Ed25519") expectedAlg = "EdDSA";
  else if (name in ML_DSA) expectedAlg = name;
  if (expectedAlg && jwk.alg !== undefined && jwk.alg !== expectedAlg) throw dataError("JWK alg does not match the requested algorithm");
}

// ---------------------------------------------------------------- subtle

async function importKey(format, data, algorithm, extractable, usages) {
  const alg = normAlg(algorithm);
  const name = canonical(alg.name);
  const imported = family(name).import(format, data, alg, name);
  if (name === "HKDF" || name === "PBKDF2") {
    if (extractable) throw new DOMException(`${name} keys cannot be extractable`, "SyntaxError");
    if (format !== "raw" && format !== "raw-secret") throw notSupported(`Key format ${format} for ${name}`);
  }
  if (format === "jwk") checkJwk(data, imported, extractable, usages);
  return makeKey(imported.data, imported.type, imported.algorithm, extractable, usages);
}

async function exportKey(format, key) {
  if (!(key instanceof CryptoKey)) throw new TypeError("Expected a CryptoKey");
  if (!key.extractable) throw new DOMException("Key is not extractable", "InvalidAccessError");
  const result = family(key.algorithm.name).export(format, key);
  if (format === "jwk") return { ...result, ext: true, key_ops: [...key.usages] };
  return result;
}

async function generateKey(algorithm, extractable, usages) {
  usages = [...usages];
  const alg = normAlg(algorithm);
  const name = canonical(alg.name);
  if (name === "AES-GCM") {
    const length = alg.length ?? 256;
    if (![128, 256].includes(length)) throw new DOMException("AES key length must be 128 or 256", "OperationError");
    return makeKey(random(length / 8), "secret", { name, length }, extractable, usages);
  }
  if (name === "HMAC") {
    const hash = hashOf(alg);
    const length = alg.length ?? (hash === "SHA-384" || hash === "SHA-512" ? 1024 : 512);
    return makeKey(random(Math.ceil(length / 8)), "secret", { name, hash: { name: hash }, length }, extractable, usages);
  }
  if (name === "HKDF" || name === "PBKDF2") throw notSupported(`generateKey for ${name}`);

  let priv, algo;
  if (name.startsWith("RSA")) {
    const hash = hashOf(alg);
    priv = await rsaGenerate(alg.modulusLength, bytesOf(alg.publicExponent ?? new Uint8Array([1, 0, 1])));
    algo = rsaAlgorithm(name, priv, hash);
  } else if (name === "ECDSA" || name === "ECDH") {
    const curve = curveOf(alg);
    for (;;) {
      const d = random(CURVE_SIZE[curve]);
      try { priv = { curve, d, pub: native.ecPublic(curve, d) }; break; } catch { /* out of range: retry */ }
    }
    algo = { name, namedCurve: curve };
  } else if (name === "Ed25519" || name === "X25519") {
    const p = random(32);
    priv = { priv: p, pub: okpPublic(name, p) };
    algo = { name };
  } else {
    const seed = random(pqSeedLength(name));
    priv = { seed, pub: pqPublic(name, seed) };
    algo = { name };
  }
  const [privUsages, pubUsages] = USAGES[name];
  checkUsages(usages, [...privUsages, ...pubUsages], "key pair");
  const privateKey = makeKey(priv, "private", algo, extractable, usages.filter(u => privUsages.includes(u)));
  const publicKey = makeKey(publicData(name, priv), "public", { ...algo }, true, usages.filter(u => pubUsages.includes(u)));
  return { publicKey, privateKey };
}

async function sign(algorithm, key, data) {
  requireKey(key, "sign");
  const alg = normAlg(algorithm);
  const name = key.algorithm.name;
  if (canonical(alg.name) !== name) throw new DOMException("Algorithm does not match the key", "InvalidAccessError");
  const msg = bytesOf(data);
  const k = keyData(key);
  if (name === "HMAC") return buffer(native.hmac(key.algorithm.hash.name, k, msg));
  if (name === "ECDSA") return buffer(op(() => native.ecdsaSign(k.curve, hashOf(alg), k.d, msg)));
  if (name === "Ed25519") return buffer(op(() => native.ed25519Sign(k.priv, msg)));
  if (name in ML_DSA) return buffer(op(() => native.mldsaSign(ML_DSA[name], k.seed, msg, alg.context ? bytesOf(alg.context) : null)));
  const hash = key.algorithm.hash.name;
  if (name === "RSASSA-PKCS1-v1_5") return buffer(await rsaPrivate(k, pkcs1Encode(hash, msg, rsaLength(k))));
  if (name === "RSA-PSS") {
    const saltLength = alg.saltLength ?? HASH_LEN[hash];
    return buffer(await rsaPrivate(k, pssEncode(hash, msg, bitLength(k.n) - 1, saltLength)));
  }
  throw notSupported(`sign with ${name}`);
}

async function verify(algorithm, key, signature, data) {
  requireKey(key, "verify");
  const alg = normAlg(algorithm);
  const name = key.algorithm.name;
  if (canonical(alg.name) !== name) throw new DOMException("Algorithm does not match the key", "InvalidAccessError");
  const sig = bytesOf(signature), msg = bytesOf(data).slice();
  const k = keyData(key);
  if (name === "HMAC") return equalBytes(native.hmac(key.algorithm.hash.name, k, msg), sig);
  if (name === "ECDSA") return native.ecdsaVerify(k.curve, hashOf(alg), k.pub, sig, msg);
  if (name === "Ed25519") return native.ed25519Verify(k.pub, sig, msg);
  if (name in ML_DSA) return native.mldsaVerify(ML_DSA[name], k.pub, sig, msg, alg.context ? bytesOf(alg.context) : null);
  const hash = key.algorithm.hash.name;
  if (sig.length !== rsaLength(k)) return false;
  let em;
  try { em = await rsaPublic(k, sig); } catch { return false; }
  if (name === "RSASSA-PKCS1-v1_5") return equalBytes(em, pkcs1Encode(hash, msg, rsaLength(k)));
  if (name === "RSA-PSS") return pssVerify(hash, msg, em, bitLength(k.n) - 1, alg.saltLength ?? HASH_LEN[hash]);
  throw notSupported(`verify with ${name}`);
}

async function encrypt(algorithm, key, data) {
  requireKey(key, "encrypt");
  return encryptWith(normAlg(algorithm), key, bytesOf(data));
}
async function encryptWith(alg, key, msg) {
  requireAlgorithm(alg, key);
  const name = key.algorithm.name;
  if (name === "AES-GCM") {
    if (alg.tagLength !== undefined && alg.tagLength !== 128) throw notSupported("AES-GCM tagLength other than 128");
    return buffer(native.aesGcm(true, keyData(key), bytesOf(alg.iv), msg, alg.additionalData ? bytesOf(alg.additionalData) : null));
  }
  if (name === "RSA-OAEP") return buffer(await oaepEncrypt(keyData(key), key.algorithm.hash.name, alg.label ? bytesOf(alg.label) : new Uint8Array(0), msg));
  throw notSupported(`encrypt with ${name}`);
}

async function decrypt(algorithm, key, data) {
  requireKey(key, "decrypt");
  return decryptWith(normAlg(algorithm), key, bytesOf(data));
}
async function decryptWith(alg, key, ct) {
  requireAlgorithm(alg, key);
  const name = key.algorithm.name;
  if (name === "AES-GCM") {
    if (alg.tagLength !== undefined && alg.tagLength !== 128) throw notSupported("AES-GCM tagLength other than 128");
    return buffer(op(() => native.aesGcm(false, keyData(key), bytesOf(alg.iv), ct, alg.additionalData ? bytesOf(alg.additionalData) : null)));
  }
  if (name === "RSA-OAEP") return buffer(await oaepDecrypt(keyData(key), key.algorithm.hash.name, alg.label ? bytesOf(alg.label) : new Uint8Array(0), ct));
  throw notSupported(`decrypt with ${name}`);
}

async function deriveBits(algorithm, key, length = null) {
  requireKey(key, "deriveBits");
  return buffer(await derive(normAlg(algorithm), key, length));
}

async function deriveKey(algorithm, key, derivedAlgorithm, extractable, usages) {
  usages = [...usages];
  requireKey(key, "deriveKey");
  const target = normAlg(derivedAlgorithm);
  if (target.hash && typeof target.hash === "object") target.hash = { ...target.hash };
  const bits = await derive(normAlg(algorithm), key, derivedKeyLength(target));
  return importKey("raw", bits, target, extractable, usages);
}

async function wrapKey(format, key, wrappingKey, wrapAlgorithm) {
  requireKey(wrappingKey, "wrapKey");
  const alg = normAlg(wrapAlgorithm);
  for (const field of ["iv", "additionalData", "label"]) if (alg[field] !== undefined) alg[field] = bytesOf(alg[field]).slice();
  let data = await exportKey(format, key);
  data = format === "jwk" ? new TextEncoder().encode(JSON.stringify(data)) : new Uint8Array(data);
  return encryptWith(alg, wrappingKey, data);
}

async function unwrapKey(format, wrapped, unwrappingKey, unwrapAlgorithm, unwrappedKeyAlgorithm, extractable, usages) {
  requireKey(unwrappingKey, "unwrapKey");
  usages = [...usages];
  const target = normAlg(unwrappedKeyAlgorithm);
  if (target.hash && typeof target.hash === "object") target.hash = { ...target.hash };
  let data = await decryptWith(normAlg(unwrapAlgorithm), unwrappingKey, bytesOf(wrapped));
  if (format === "jwk") data = JSON.parse(new TextDecoder().decode(data));
  return importKey(format, data, target, extractable, usages);
}

async function getPublicKey(key, usages) {
  if (!(key instanceof CryptoKey)) throw new TypeError("Expected a CryptoKey");
  if (key.type !== "private") throw new DOMException("getPublicKey requires a private key", "InvalidAccessError");
  const name = key.algorithm.name;
  return makeKey(publicData(name, keyData(key)), "public", { ...key.algorithm }, true, usages);
}

function encapsulate(alg, key) {
  const [ciphertext, shared] = op(() => native.mlkemEncapsulate(ML_KEM[key.algorithm.name], keyData(key).pub));
  return { ciphertext, shared };
}

async function encapsulateBits(algorithm, key) {
  requireKem(algorithm, key, "encapsulateBits", "public");
  const { ciphertext, shared } = encapsulate(algorithm, key);
  return { sharedKey: buffer(shared), ciphertext: buffer(ciphertext) };
}

async function encapsulateKey(algorithm, key, sharedKeyAlgorithm, extractable, usages) {
  requireKem(algorithm, key, "encapsulateKey", "public");
  const { ciphertext, shared } = encapsulate(algorithm, key);
  return { sharedKey: await importKey("raw-secret", shared, sharedKeyAlgorithm, extractable, usages), ciphertext: buffer(ciphertext) };
}

function decapsulate(key, ciphertext) {
  return op(() => native.mlkemDecapsulate(ML_KEM[key.algorithm.name], keyData(key).seed, bytesOf(ciphertext)));
}

async function decapsulateBits(algorithm, key, ciphertext) {
  requireKem(algorithm, key, "decapsulateBits", "private");
  return buffer(decapsulate(key, ciphertext));
}

async function decapsulateKey(algorithm, key, ciphertext, sharedKeyAlgorithm, extractable, usages) {
  requireKem(algorithm, key, "decapsulateKey", "private");
  return importKey("raw-secret", decapsulate(key, ciphertext), sharedKeyAlgorithm, extractable, usages);
}

export const subtle = Object.freeze({
  async digest(algorithm, data) {
    const hash = hashName(algorithm);
    if (!HASHES.includes(hash)) throw notSupported(`Digest ${hash}`);
    return buffer(native.digest(hash, bytesOf(data)));
  },
  importKey, exportKey, generateKey, sign, verify, encrypt, decrypt,
  deriveBits, deriveKey, wrapKey, unwrapKey, getPublicKey,
  encapsulateBits, encapsulateKey, decapsulateBits, decapsulateKey,
});

export const crypto = Object.freeze({
  subtle,
  getRandomValues(array) {
    if (!ArrayBuffer.isView(array) || array instanceof Float32Array || array instanceof Float64Array || array instanceof DataView) {
      throw new DOMException("getRandomValues requires an integer TypedArray", "TypeMismatchError");
    }
    native.randomFill(array);
    return array;
  },
  randomUUID() {
    const b = random(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  },
});
