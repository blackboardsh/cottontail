//! Public-key primitives behind `crypto.subtle`, all from Zig's standard
//! library: ECDSA/ECDH (P-256, P-384), Ed25519, X25519, ML-DSA (FIPS 204),
//! ML-KEM (FIPS 203) and constant-time modular exponentiation for RSA.
//!
//! Natives take and return raw key material (scalars, SEC1 points, seeds,
//! big-endian integers). Key formats (DER, JWK) and RSA paddings live in
//! `src/js/crypto.js`. Errors are thrown as plain errors; the JS layer turns
//! them into `OperationError` / `DataError` DOMExceptions.
const std = @import("std");
const js = @import("../js.zig");
const c = js.c;
const Runtime = @import("../runtime.zig");
const crypto = std.crypto;
const ecdsa = crypto.sign.ecdsa;
const Ed25519 = crypto.sign.Ed25519;
const X25519 = crypto.dh.X25519;
const mldsa = crypto.sign.mldsa;
const mlkem = crypto.kem.ml_kem;

pub const functions = .{
    .{ "ecPublic", ecPublic, 2 },
    .{ "ecCheckPublic", ecCheckPublic, 2 },
    .{ "ecdsaSign", ecdsaSign, 4 },
    .{ "ecdsaVerify", ecdsaVerify, 5 },
    .{ "ecdh", ecdh, 3 },
    .{ "ed25519Public", ed25519Public, 1 },
    .{ "ed25519Sign", ed25519Sign, 2 },
    .{ "ed25519Verify", ed25519Verify, 3 },
    .{ "x25519Public", x25519Public, 1 },
    .{ "x25519", x25519, 2 },
    .{ "modPowAsync", modPowAsync, 4 },
    .{ "mldsaPublic", mldsaPublic, 2 },
    .{ "mldsaSign", mldsaSign, 4 },
    .{ "mldsaVerify", mldsaVerify, 5 },
    .{ "mlkemPublic", mlkemPublic, 2 },
    .{ "mlkemEncapsulate", mlkemEncapsulate, 2 },
    .{ "mlkemDecapsulate", mlkemDecapsulate, 3 },
};

// ---------------------------------------------------------------- helpers

fn bytesArg(ctx: *js.Context, argc: c_int, argv: [*c]js.Value, i: usize) ?[]u8 {
    const v = js.arg(argc, argv, i);
    if (js.isNullish(v)) return &[_]u8{};
    return js.byteView(ctx, v);
}

fn fixed(comptime n: usize, bytes: []const u8) ?[n]u8 {
    if (bytes.len != n) return null;
    return bytes[0..n].*;
}

fn fail(ctx: *js.Context, comptime what: []const u8) js.Value {
    return js.throwError(ctx, "OperationError", what, .{});
}

fn pair(ctx: *js.Context, a: []const u8, b: []const u8) js.Value {
    const arr = c.JS_NewArray(ctx);
    js.setIndex(ctx, arr, 0, js.bytes(ctx, a));
    js.setIndex(ctx, arr, 1, js.bytes(ctx, b));
    return arr;
}

fn random(ctx: *js.Context, buf: []u8) !void {
    try Runtime.from(ctx).io.randomSecure(buf);
}

fn nameArg(ctx: *js.Context, argc: c_int, argv: [*c]js.Value, i: usize, buf: []u8) []const u8 {
    const s = js.toStr(ctx, js.arg(argc, argv, i)) orelse return "";
    defer s.deinit();
    const n = @min(buf.len, s.len);
    @memcpy(buf[0..n], s.slice()[0..n]);
    return buf[0..n];
}

// ---------------------------------------------------------------- EC (P-256, P-384)

const Curve = enum { @"P-256", @"P-384" };
const HashName = enum { @"SHA-256", @"SHA-384", @"SHA-512" };

fn curveArg(ctx: *js.Context, argc: c_int, argv: [*c]js.Value, i: usize) ?Curve {
    var buf: [16]u8 = undefined;
    return std.meta.stringToEnum(Curve, nameArg(ctx, argc, argv, i, &buf));
}

fn hashArg(ctx: *js.Context, argc: c_int, argv: [*c]js.Value, i: usize) ?HashName {
    var buf: [16]u8 = undefined;
    return std.meta.stringToEnum(HashName, nameArg(ctx, argc, argv, i, &buf));
}

fn CurveType(comptime curve: Curve) type {
    return switch (curve) {
        .@"P-256" => crypto.ecc.P256,
        .@"P-384" => crypto.ecc.P384,
    };
}

fn HashType(comptime h: HashName) type {
    return switch (h) {
        .@"SHA-256" => crypto.hash.sha2.Sha256,
        .@"SHA-384" => crypto.hash.sha2.Sha384,
        .@"SHA-512" => crypto.hash.sha2.Sha512,
    };
}

/// ecPublic(curve, d) → uncompressed SEC1 public key. Validates `d`.
fn ecPublic(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const curve = curveArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "unsupported curve", .{});
    const d = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    switch (curve) {
        inline else => |cv| {
            const E = ecdsa.Ecdsa(CurveType(cv), crypto.hash.sha2.Sha256);
            const sk_bytes = fixed(E.SecretKey.encoded_length, d) orelse return fail(ctx, "invalid EC private key");
            const sk = E.SecretKey.fromBytes(sk_bytes) catch return fail(ctx, "invalid EC private key");
            const kp = E.KeyPair.fromSecretKey(sk) catch return fail(ctx, "invalid EC private key");
            return js.bytes(ctx, &kp.public_key.toUncompressedSec1());
        },
    }
}

/// ecCheckPublic(curve, sec1) → uncompressed SEC1 (accepts compressed input).
fn ecCheckPublic(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const curve = curveArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "unsupported curve", .{});
    const sec1 = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    switch (curve) {
        inline else => |cv| {
            const point = CurveType(cv).fromSec1(sec1) catch return fail(ctx, "invalid EC public key");
            point.rejectIdentity() catch return fail(ctx, "invalid EC public key");
            return js.bytes(ctx, &point.toUncompressedSec1());
        },
    }
}

/// ecdsaSign(curve, hash, d, data) → r || s (IEEE P1363, as Web Crypto uses).
fn ecdsaSign(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const curve = curveArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "unsupported curve", .{});
    const hash = hashArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "unsupported hash", .{});
    const d = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected bytes", .{});
    const data = bytesArg(ctx, argc, argv, 3) orelse return js.throwType(ctx, "expected bytes", .{});
    switch (curve) {
        inline else => |cv| switch (hash) {
            inline else => |h| {
                const E = ecdsa.Ecdsa(CurveType(cv), HashType(h));
                const sk_bytes = fixed(E.SecretKey.encoded_length, d) orelse return fail(ctx, "invalid EC private key");
                const sk = E.SecretKey.fromBytes(sk_bytes) catch return fail(ctx, "invalid EC private key");
                const kp = E.KeyPair.fromSecretKey(sk) catch return fail(ctx, "invalid EC private key");
                var noise: [E.noise_length]u8 = undefined;
                random(ctx, &noise) catch return fail(ctx, "secure entropy unavailable");
                const sig = kp.sign(data, noise) catch return fail(ctx, "ECDSA signing failed");
                return js.bytes(ctx, &sig.toBytes());
            },
        },
    }
}

/// ecdsaVerify(curve, hash, sec1, signature, data) → boolean
fn ecdsaVerify(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const curve = curveArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "unsupported curve", .{});
    const hash = hashArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "unsupported hash", .{});
    const sec1 = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected bytes", .{});
    const sig_bytes = bytesArg(ctx, argc, argv, 3) orelse return js.throwType(ctx, "expected bytes", .{});
    const data = bytesArg(ctx, argc, argv, 4) orelse return js.throwType(ctx, "expected bytes", .{});
    switch (curve) {
        inline else => |cv| switch (hash) {
            inline else => |h| {
                const E = ecdsa.Ecdsa(CurveType(cv), HashType(h));
                const pk = E.PublicKey.fromSec1(sec1) catch return js.false_value;
                const raw = fixed(E.Signature.encoded_length, sig_bytes) orelse return js.false_value;
                const sig = E.Signature.fromBytes(raw);
                sig.verify(data, pk) catch return js.false_value;
                return js.true_value;
            },
        },
    }
}

/// ecdh(curve, d, peerSec1) → shared x coordinate
fn ecdh(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const curve = curveArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "unsupported curve", .{});
    const d = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    const sec1 = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected bytes", .{});
    switch (curve) {
        inline else => |cv| {
            const C = CurveType(cv);
            const scalar = fixed(C.scalar.encoded_length, d) orelse return fail(ctx, "invalid EC private key");
            const point = C.fromSec1(sec1) catch return fail(ctx, "invalid EC public key");
            const shared = point.mul(scalar, .big) catch return fail(ctx, "ECDH failed");
            return js.bytes(ctx, &shared.affineCoordinates().x.toBytes(.big));
        },
    }
}

// ---------------------------------------------------------------- Ed25519 / X25519

fn ed25519Pair(seed_bytes: []const u8) ?Ed25519.KeyPair {
    const seed = fixed(Ed25519.KeyPair.seed_length, seed_bytes) orelse return null;
    return Ed25519.KeyPair.generateDeterministic(seed) catch null;
}

/// ed25519Public(seed) → public key
fn ed25519Public(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const seed = bytesArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "expected bytes", .{});
    const kp = ed25519Pair(seed) orelse return fail(ctx, "invalid Ed25519 private key");
    return js.bytes(ctx, &kp.public_key.toBytes());
}

/// ed25519Sign(seed, data) → signature
fn ed25519Sign(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const seed = bytesArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "expected bytes", .{});
    const data = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    const kp = ed25519Pair(seed) orelse return fail(ctx, "invalid Ed25519 private key");
    // Deterministic (RFC 8032), as Web Crypto specifies.
    const sig = kp.sign(data, null) catch return fail(ctx, "Ed25519 signing failed");
    return js.bytes(ctx, &sig.toBytes());
}

/// ed25519Verify(public, signature, data) → boolean
fn ed25519Verify(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const pub_bytes = bytesArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "expected bytes", .{});
    const sig_bytes = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    const data = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected bytes", .{});
    const pk = Ed25519.PublicKey.fromBytes(fixed(32, pub_bytes) orelse return js.false_value) catch return js.false_value;
    const sig = Ed25519.Signature.fromBytes(fixed(64, sig_bytes) orelse return js.false_value);
    sig.verify(data, pk) catch return js.false_value;
    return js.true_value;
}

/// x25519Public(private) → public
fn x25519Public(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const sk_bytes = bytesArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "expected bytes", .{});
    const sk = fixed(32, sk_bytes) orelse return fail(ctx, "invalid X25519 private key");
    const pk = X25519.recoverPublicKey(sk);
    return js.bytes(ctx, &pk);
}

/// x25519(private, peerPublic) → shared secret (rejects all-zero results)
fn x25519(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const sk_bytes = bytesArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "expected bytes", .{});
    const pk_bytes = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    const sk = fixed(32, sk_bytes) orelse return fail(ctx, "invalid X25519 private key");
    const pk = fixed(32, pk_bytes) orelse return fail(ctx, "invalid X25519 public key");
    const shared = X25519.scalarmult(sk, pk) catch return fail(ctx, "X25519 failed");
    return js.bytes(ctx, &shared);
}

// ---------------------------------------------------------------- RSA arithmetic

const Modulus = crypto.ff.Modulus(8192);

// RSA operations await each modular exponentiation so the JS thread can
// keep handling workflow messages and timers. No borrowed JS memory crosses
// the worker boundary.
const PowRequest = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    n: []u8,
    e: []u8,
    x: []u8,
    out: []u8,
    secret: bool,
    err: ?anyerror = null,

    fn destroy(self: *PowRequest, a: std.mem.Allocator) void {
        for ([_][]u8{ self.n, self.e, self.x, self.out }) |bytes| {
            std.crypto.secureZero(u8, bytes);
            a.free(bytes);
        }
        a.destroy(self);
    }

    fn execute(self: *PowRequest) !void {
        const m = try Modulus.fromBytes(self.n, .big);
        const base = try Modulus.Fe.fromBytes(m, self.x, .big);
        const result = if (self.secret)
            try m.powWithEncodedExponent(base, self.e, .big)
        else
            try m.powWithEncodedPublicExponent(base, self.e, .big);
        try result.toBytes(self.out, .big);
    }

    fn run(op: *Runtime.Op, _: *Runtime) void {
        const self: *PowRequest = @alignCast(@fieldParentPtr("op", op));
        self.execute() catch |err| {
            self.err = err;
        };
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *PowRequest = @alignCast(@fieldParentPtr("op", op));
        defer self.destroy(rt.gpa);
        if (self.err) |err| {
            rt.settle(op, false, js.makeError(rt.ctx, "OperationError", @errorName(err)));
        } else {
            const value = js.bytes(rt.ctx, self.out);
            if (js.isException(value)) rt.settle(op, false, c.JS_GetException(rt.ctx)) else rt.settle(op, true, value);
        }
    }
};

fn preparePow(ctx: *js.Context, argc: c_int, argv: [*c]js.Value) !*PowRequest {
    const a = Runtime.from(ctx).gpa;
    const n = try js.toBytesOwned(ctx, a, js.arg(argc, argv, 0));
    errdefer {
        std.crypto.secureZero(u8, n);
        a.free(n);
    }
    const e = try js.toBytesOwned(ctx, a, js.arg(argc, argv, 1));
    errdefer {
        std.crypto.secureZero(u8, e);
        a.free(e);
    }
    const x = try js.toBytesOwned(ctx, a, js.arg(argc, argv, 2));
    errdefer {
        std.crypto.secureZero(u8, x);
        a.free(x);
    }
    const out = try a.alloc(u8, n.len);
    errdefer a.free(out);
    const req = try a.create(PowRequest);
    req.* = .{ .n = n, .e = e, .x = x, .out = out, .secret = js.toBool(ctx, js.arg(argc, argv, 3)) };
    return req;
}

fn modPowAsync(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const req = preparePow(ctx, argc, argv) catch |err| return js.throwZig(ctx, err, "modPow");
    const promise = rt.promiseFor(&req.op);
    if (js.isException(promise)) {
        req.destroy(rt.gpa);
        return promise;
    }
    rt.submit(&req.op);
    return promise;
}

// ---------------------------------------------------------------- ML-DSA

fn MlDsa(comptime level: u16) type {
    return switch (level) {
        44 => mldsa.MLDSA44,
        65 => mldsa.MLDSA65,
        87 => mldsa.MLDSA87,
        else => unreachable,
    };
}

fn levelArg(ctx: *js.Context, argc: c_int, argv: [*c]js.Value, allowed: []const u16) ?u16 {
    const v = js.toInt(ctx, js.arg(argc, argv, 0), 0);
    for (allowed) |a| if (v == a) return a;
    return null;
}

/// mldsaPublic(level, seed) → public key
fn mldsaPublic(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const level = levelArg(ctx, argc, argv, &.{ 44, 65, 87 }) orelse return js.throwType(ctx, "unsupported ML-DSA level", .{});
    const seed_bytes = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    const seed = fixed(32, seed_bytes) orelse return fail(ctx, "ML-DSA seed must be 32 bytes");
    switch (level) {
        inline 44, 65, 87 => |l| {
            const kp = MlDsa(l).KeyPair.generateDeterministic(seed) catch return fail(ctx, "invalid ML-DSA seed");
            return js.bytes(ctx, &kp.public_key.toBytes());
        },
        else => unreachable,
    }
}

/// mldsaSign(level, seed, data, context) → signature (hedged)
fn mldsaSign(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const level = levelArg(ctx, argc, argv, &.{ 44, 65, 87 }) orelse return js.throwType(ctx, "unsupported ML-DSA level", .{});
    const seed_bytes = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    const data = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected bytes", .{});
    const context = bytesArg(ctx, argc, argv, 3) orelse return js.throwType(ctx, "expected bytes", .{});
    const seed = fixed(32, seed_bytes) orelse return fail(ctx, "ML-DSA seed must be 32 bytes");
    switch (level) {
        inline 44, 65, 87 => |l| {
            const D = MlDsa(l);
            const kp = D.KeyPair.generateDeterministic(seed) catch return fail(ctx, "invalid ML-DSA seed");
            var noise: [D.noise_length]u8 = undefined;
            random(ctx, &noise) catch return fail(ctx, "secure entropy unavailable");
            const sig = kp.signWithContext(data, noise, context) catch return fail(ctx, "ML-DSA context must be at most 255 bytes");
            return js.bytes(ctx, &sig.toBytes());
        },
        else => unreachable,
    }
}

/// mldsaVerify(level, public, signature, data, context) → boolean
fn mldsaVerify(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const level = levelArg(ctx, argc, argv, &.{ 44, 65, 87 }) orelse return js.throwType(ctx, "unsupported ML-DSA level", .{});
    const pub_bytes = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    const sig_bytes = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected bytes", .{});
    const data = bytesArg(ctx, argc, argv, 3) orelse return js.throwType(ctx, "expected bytes", .{});
    const context = bytesArg(ctx, argc, argv, 4) orelse return js.throwType(ctx, "expected bytes", .{});
    switch (level) {
        inline 44, 65, 87 => |l| {
            const D = MlDsa(l);
            const pk = D.PublicKey.fromBytes(fixed(D.PublicKey.encoded_length, pub_bytes) orelse return js.false_value) catch return js.false_value;
            const sig = D.Signature.fromBytes(fixed(D.Signature.encoded_length, sig_bytes) orelse return js.false_value) catch return js.false_value;
            sig.verifyWithContext(data, pk, context) catch return js.false_value;
            return js.true_value;
        },
        else => unreachable,
    }
}

// ---------------------------------------------------------------- ML-KEM

fn MlKem(comptime level: u16) type {
    return switch (level) {
        512 => mlkem.MLKem512,
        768 => mlkem.MLKem768,
        1024 => mlkem.MLKem1024,
        else => unreachable,
    };
}

/// mlkemPublic(level, seed d||z) → encapsulation key
fn mlkemPublic(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const level = levelArg(ctx, argc, argv, &.{ 512, 768, 1024 }) orelse return js.throwType(ctx, "unsupported ML-KEM level", .{});
    const seed_bytes = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    switch (level) {
        inline 512, 768, 1024 => |l| {
            const K = MlKem(l);
            const seed = fixed(K.seed_length, seed_bytes) orelse return fail(ctx, "ML-KEM seed must be 64 bytes");
            const kp = K.KeyPair.generateDeterministic(seed) catch return fail(ctx, "invalid ML-KEM seed");
            return js.bytes(ctx, &kp.public_key.toBytes());
        },
        else => unreachable,
    }
}

/// mlkemEncapsulate(level, public) → [ciphertext, sharedSecret]
fn mlkemEncapsulate(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const level = levelArg(ctx, argc, argv, &.{ 512, 768, 1024 }) orelse return js.throwType(ctx, "unsupported ML-KEM level", .{});
    const pub_bytes = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    switch (level) {
        inline 512, 768, 1024 => |l| {
            const K = MlKem(l);
            const raw = fixed(K.PublicKey.encoded_length, pub_bytes) orelse return fail(ctx, "invalid ML-KEM public key");
            const pk = K.PublicKey.fromBytes(&raw) catch return fail(ctx, "invalid ML-KEM public key");
            var seed: [K.encaps_seed_length]u8 = undefined;
            random(ctx, &seed) catch return fail(ctx, "secure entropy unavailable");
            const es = pk.encapsDeterministic(&seed);
            return pair(ctx, &es.ciphertext, &es.shared_secret);
        },
        else => unreachable,
    }
}

/// mlkemDecapsulate(level, seed, ciphertext) → sharedSecret
fn mlkemDecapsulate(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const level = levelArg(ctx, argc, argv, &.{ 512, 768, 1024 }) orelse return js.throwType(ctx, "unsupported ML-KEM level", .{});
    const seed_bytes = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected bytes", .{});
    const ct_bytes = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected bytes", .{});
    switch (level) {
        inline 512, 768, 1024 => |l| {
            const K = MlKem(l);
            const seed = fixed(K.seed_length, seed_bytes) orelse return fail(ctx, "ML-KEM seed must be 64 bytes");
            const ct = fixed(K.ciphertext_length, ct_bytes) orelse return fail(ctx, "invalid ML-KEM ciphertext length");
            const kp = K.KeyPair.generateDeterministic(seed) catch return fail(ctx, "invalid ML-KEM seed");
            const shared = kp.secret_key.decaps(&ct) catch return fail(ctx, "ML-KEM decapsulation failed");
            return js.bytes(ctx, &shared);
        },
        else => unreachable,
    }
}
