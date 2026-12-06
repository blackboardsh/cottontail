//! Primitives behind `crypto.subtle`: digests, HMAC, HKDF, PBKDF2 and
//! AES-GCM, all from Zig's standard library. PBKDF2 runs on an I/O worker;
//! the other primitives are synchronous and wrapped in promises by JS.
const std = @import("std");
const js = @import("../js.zig");
const c = js.c;
const Runtime = @import("../runtime.zig");
const crypto = std.crypto;

pub const functions = .{
    .{ "digest", digest, 2 },
    .{ "hmac", hmac, 3 },
    .{ "hkdf", hkdf, 5 },
    .{ "pbkdf2", pbkdf2, 5 },
    .{ "aesGcm", aesGcm, 6 },
    .{ "timingSafeEqual", timingSafeEqual, 2 },
};

const Alg = enum { @"SHA-1", @"SHA-256", @"SHA-384", @"SHA-512" };

fn parseAlg(ctx: *js.Context, v: js.Value) ?Alg {
    const s = js.toStr(ctx, v) orelse return null;
    defer s.deinit();
    var upper: [16]u8 = undefined;
    if (s.len > upper.len) return null;
    const name = std.ascii.upperString(&upper, s.slice());
    return std.meta.stringToEnum(Alg, name);
}

fn Hash(comptime alg: Alg) type {
    return switch (alg) {
        .@"SHA-1" => crypto.hash.Sha1,
        .@"SHA-256" => crypto.hash.sha2.Sha256,
        .@"SHA-384" => crypto.hash.sha2.Sha384,
        .@"SHA-512" => crypto.hash.sha2.Sha512,
    };
}

fn bytesArg(ctx: *js.Context, argc: c_int, argv: [*c]js.Value, i: usize) ?[]u8 {
    const v = js.arg(argc, argv, i);
    if (js.isNullish(v)) return &[_]u8{};
    return js.byteView(ctx, v);
}

fn digest(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const alg = parseAlg(ctx, js.arg(argc, argv, 0)) orelse return js.throwError(ctx, "NotSupportedError", "unsupported digest algorithm", .{});
    const data = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected a BufferSource", .{});
    switch (alg) {
        inline else => |a| {
            const H = Hash(a);
            var out: [H.digest_length]u8 = undefined;
            H.hash(data, &out, .{});
            return js.bytes(ctx, &out);
        },
    }
}

fn hmac(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const alg = parseAlg(ctx, js.arg(argc, argv, 0)) orelse return js.throwError(ctx, "NotSupportedError", "unsupported HMAC hash", .{});
    const key = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected key bytes", .{});
    const data = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected a BufferSource", .{});
    switch (alg) {
        inline else => |a| {
            const M = crypto.auth.hmac.Hmac(Hash(a));
            var out: [M.mac_length]u8 = undefined;
            M.create(&out, data, key);
            return js.bytes(ctx, &out);
        },
    }
}

/// hkdf(hash, ikm, salt, info, lengthBytes)
fn hkdf(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const alg = parseAlg(ctx, js.arg(argc, argv, 0)) orelse return js.throwError(ctx, "NotSupportedError", "unsupported HKDF hash", .{});
    const ikm = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected key bytes", .{});
    const salt = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected salt bytes", .{});
    const info = bytesArg(ctx, argc, argv, 3) orelse return js.throwType(ctx, "expected info bytes", .{});
    const len: usize = @intCast(@max(js.toInt(ctx, js.arg(argc, argv, 4), 32), 0));
    const out = rt.gpa.alloc(u8, len) catch return js.exception;
    defer rt.gpa.free(out);
    switch (alg) {
        inline else => |a| {
            const K = crypto.kdf.hkdf.Hkdf(crypto.auth.hmac.Hmac(Hash(a)));
            if (len > 255 * K.prk_length) return js.throwError(ctx, "OperationError", "HKDF length too large", .{});
            const prk = K.extract(salt, ikm);
            K.expand(out, info, prk);
        },
    }
    return js.bytes(ctx, out);
}

const Pbkdf2Request = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    algorithm: Alg,
    password: []u8,
    salt: []u8,
    rounds: u32,
    output: []u8,
    err: ?anyerror = null,

    fn create(gpa: std.mem.Allocator, algorithm: Alg, password: []const u8, salt: []const u8, rounds: u32, length: usize) !*Pbkdf2Request {
        const self = try gpa.create(Pbkdf2Request);
        errdefer gpa.destroy(self);
        const owned_password = try gpa.dupe(u8, password);
        errdefer {
            crypto.secureZero(u8, owned_password);
            gpa.free(owned_password);
        }
        const owned_salt = try gpa.dupe(u8, salt);
        errdefer gpa.free(owned_salt);
        const output = try gpa.alloc(u8, length);
        self.* = .{
            .algorithm = algorithm,
            .password = owned_password,
            .salt = owned_salt,
            .rounds = rounds,
            .output = output,
        };
        return self;
    }

    fn destroy(self: *Pbkdf2Request, gpa: std.mem.Allocator) void {
        crypto.secureZero(u8, self.password);
        crypto.secureZero(u8, self.output);
        gpa.free(self.password);
        gpa.free(self.salt);
        gpa.free(self.output);
        gpa.destroy(self);
    }

    fn run(op: *Runtime.Op, _: *Runtime) void {
        const self: *Pbkdf2Request = @alignCast(@fieldParentPtr("op", op));
        switch (self.algorithm) {
            inline else => |a| crypto.pwhash.pbkdf2(self.output, self.password, self.salt, self.rounds, crypto.auth.hmac.Hmac(Hash(a))) catch |err| {
                self.err = err;
            },
        }
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *Pbkdf2Request = @alignCast(@fieldParentPtr("op", op));
        defer self.destroy(rt.gpa);
        if (self.err != null) {
            rt.settle(op, false, js.makeError(rt.ctx, "OperationError", "PBKDF2 failed"));
            return;
        }
        const value = js.bytes(rt.ctx, self.output);
        if (js.isException(value)) {
            rt.settle(op, false, c.JS_GetException(rt.ctx));
        } else {
            rt.settle(op, true, value);
        }
    }
};

/// pbkdf2(hash, password, salt, iterations, lengthBytes) -> Promise<Uint8Array>
fn pbkdf2(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const alg = parseAlg(ctx, js.arg(argc, argv, 0)) orelse return js.throwError(ctx, "NotSupportedError", "unsupported PBKDF2 hash", .{});
    const password = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected key bytes", .{});
    const salt = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected salt bytes", .{});
    const rounds = js.toFloat(ctx, js.arg(argc, argv, 3), 0);
    if (!std.math.isFinite(rounds) or rounds <= 0 or rounds > std.math.maxInt(u32) or @floor(rounds) != rounds)
        return js.throwError(ctx, "OperationError", "invalid PBKDF2 iterations", .{});
    const length = js.toFloat(ctx, js.arg(argc, argv, 4), 0);
    if (!std.math.isFinite(length) or length <= 0 or length > std.math.maxInt(u32) or @floor(length) != length)
        return js.throwError(ctx, "OperationError", "invalid PBKDF2 length", .{});
    // A worker must own its inputs: JS callers can mutate or detach the source
    // buffers as soon as this native returns.
    const request = Pbkdf2Request.create(rt.gpa, alg, password, salt, @intFromFloat(rounds), @intFromFloat(length)) catch
        return js.throwError(ctx, "OperationError", "could not allocate PBKDF2 operation", .{});
    const promise = rt.promiseFor(&request.op);
    if (js.isException(promise)) {
        request.destroy(rt.gpa);
        return promise;
    }
    rt.submit(&request.op);
    return promise;
}

/// aesGcm(encrypt, key, iv(12), data, aad) → ciphertext ‖ tag(16) / plaintext
fn aesGcm(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const encrypt = js.toBool(ctx, js.arg(argc, argv, 0));
    const key = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected key bytes", .{});
    const iv = bytesArg(ctx, argc, argv, 2) orelse return js.throwType(ctx, "expected iv bytes", .{});
    const data = bytesArg(ctx, argc, argv, 3) orelse return js.throwType(ctx, "expected a BufferSource", .{});
    const aad = bytesArg(ctx, argc, argv, 4) orelse return js.throwType(ctx, "expected additionalData bytes", .{});
    if (iv.len != 12) return js.throwError(ctx, "OperationError", "AES-GCM requires a 12-byte iv", .{});
    switch (key.len) {
        16 => return aesGcmWith(crypto.aead.aes_gcm.Aes128Gcm, ctx, rt, encrypt, key, iv, data, aad),
        32 => return aesGcmWith(crypto.aead.aes_gcm.Aes256Gcm, ctx, rt, encrypt, key, iv, data, aad),
        else => return js.throwError(ctx, "OperationError", "AES-GCM key must be 128 or 256 bits", .{}),
    }
}

fn aesGcmWith(comptime A: type, ctx: *js.Context, rt: *Runtime, encrypt: bool, key: []const u8, iv: []const u8, data: []const u8, aad: []const u8) js.Value {
    const k: [A.key_length]u8 = key[0..A.key_length].*;
    const n: [A.nonce_length]u8 = iv[0..A.nonce_length].*;
    if (encrypt) {
        const out = rt.gpa.alloc(u8, data.len + A.tag_length) catch return js.exception;
        defer rt.gpa.free(out);
        var tag: [A.tag_length]u8 = undefined;
        A.encrypt(out[0..data.len], &tag, data, aad, n, k);
        @memcpy(out[data.len..], &tag);
        return js.bytes(ctx, out);
    }
    if (data.len < A.tag_length) return js.throwError(ctx, "OperationError", "ciphertext too short", .{});
    const body = data[0 .. data.len - A.tag_length];
    const tag: [A.tag_length]u8 = data[body.len..][0..A.tag_length].*;
    const out = rt.gpa.alloc(u8, body.len) catch return js.exception;
    defer rt.gpa.free(out);
    A.decrypt(out, body, tag, aad, n, k) catch return js.throwError(ctx, "OperationError", "AES-GCM authentication failed", .{});
    return js.bytes(ctx, out);
}

fn timingSafeEqual(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const a = bytesArg(ctx, argc, argv, 0) orelse return js.throwType(ctx, "expected a BufferSource", .{});
    const b = bytesArg(ctx, argc, argv, 1) orelse return js.throwType(ctx, "expected a BufferSource", .{});
    if (a.len != b.len) return js.false_value;
    var diff: u8 = 0;
    for (a, b) |x, y| diff |= x ^ y;
    return js.boolean(diff == 0);
}
