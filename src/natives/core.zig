//! Console output, timers, text encoding, randomness and process info.
const std = @import("std");
const builtin = @import("builtin");
const build_options = @import("build_options");
const js = @import("../js.zig");
const c = js.c;
const Runtime = @import("../runtime.zig");
const modules = @import("../modules.zig");

pub const functions = .{
    .{ "print", print, 2 },
    .{ "timerStart", timerStart, 3 },
    .{ "timerClear", timerClear, 1 },
    .{ "timerUnref", timerUnref, 1 },
    .{ "now", now, 0 },
    .{ "utf8Encode", utf8Encode, 1 },
    .{ "utf8Decode", utf8Decode, 2 },
    .{ "base64Encode", base64Encode, 2 },
    .{ "base64Decode", base64Decode, 2 },
    .{ "randomFill", randomFill, 1 },
    .{ "info", info, 0 },
    .{ "exit", exit, 1 },
    .{ "ref", ref, 1 },
    .{ "isatty", isatty, 1 },
    .{ "gc", gc, 0 },
    .{ "moduleEvaluate", moduleEvaluate, 2 },
    .{ "pathToFileURL", pathToFileURL, 1 },
    .{ "pathFromFileURL", pathFromFileURL, 1 },
};

fn print(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const fd = js.toInt(ctx, js.arg(argc, argv, 0), 1);
    const value = js.arg(argc, argv, 1);
    const file = if (fd == 2) std.Io.File.stderr() else std.Io.File.stdout();
    if (js.byteView(ctx, value)) |view| {
        file.writeStreamingAll(rt.io, view) catch {};
        return js.undefined_value;
    }
    if (!js.isString(value)) return js.throwType(ctx, "Expected a string or BufferSource", .{});
    const s = js.toStr(ctx, value) orelse return js.exception;
    defer s.deinit();
    file.writeStreamingAll(rt.io, s.slice()) catch {};
    return js.undefined_value;
}

fn timerStart(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const callback = js.arg(argc, argv, 0);
    if (!c.JS_IsFunction(ctx, callback)) return js.throwType(ctx, "timer callback must be a function", .{});
    const ms = js.toFloat(ctx, js.arg(argc, argv, 1), 0);
    const repeat = js.toBool(ctx, js.arg(argc, argv, 2));
    const id = Runtime.from(ctx).addTimer(callback, ms, repeat) catch return js.throwType(ctx, "out of memory", .{});
    return js.int(ctx, id);
}

fn timerClear(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const id = js.toInt(ctx, js.arg(argc, argv, 0), 0);
    if (id > 0 and id <= std.math.maxInt(u32)) Runtime.from(ctx).clearTimer(@intCast(id));
    return js.undefined_value;
}

fn timerUnref(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const id = js.toInt(ctx, js.arg(argc, argv, 0), 0);
    if (id > 0 and id <= std.math.maxInt(u32)) Runtime.from(ctx).unrefTimer(@intCast(id));
    return js.undefined_value;
}

var start_ns: ?i96 = null;

fn now(ctx_: ?*js.Context, _: js.Value, _: c_int, _: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const t = Runtime.from(ctx).now();
    if (start_ns == null) start_ns = t;
    const elapsed: f64 = @floatFromInt(t - start_ns.?);
    return js.float(ctx, elapsed / std.time.ns_per_ms);
}

pub fn markStart(rt: *Runtime) void {
    start_ns = rt.now();
}

fn utf8Encode(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const s = js.toStr(ctx, js.arg(argc, argv, 0)) orelse return js.exception;
    defer s.deinit();
    // TextEncoder replaces lone UTF-16 surrogates with U+FFFD.
    const rt = Runtime.from(ctx);
    const bytes = rt.gpa.dupe(u8, s.slice()) catch return c.JS_ThrowOutOfMemory(ctx);
    defer rt.gpa.free(bytes);
    var i: usize = 0;
    while (i + 2 < bytes.len) : (i += 1) {
        if (bytes[i] == 0xed and bytes[i + 1] >= 0xa0 and bytes[i + 1] <= 0xbf and bytes[i + 2] & 0xc0 == 0x80) {
            @memcpy(bytes[i..][0..3], "\u{FFFD}");
            i += 2;
        }
    }
    return js.bytes(ctx, bytes);
}

/// utf8Decode(bytes, fatal) — invalid sequences become U+FFFD unless fatal.
fn utf8Decode(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const view = js.byteView(ctx, js.arg(argc, argv, 0)) orelse return js.throwType(ctx, "expected a BufferSource", .{});
    const fatal = js.toBool(ctx, js.arg(argc, argv, 1));
    if (std.unicode.utf8ValidateSlice(view)) return js.string(ctx, view);
    if (fatal) return js.throwType(ctx, "The encoded data was not valid utf-8", .{});
    const rt = Runtime.from(ctx);
    var out: std.ArrayList(u8) = .empty;
    defer out.deinit(rt.gpa);
    var i: usize = 0;
    while (i < view.len) {
        const len = std.unicode.utf8ByteSequenceLength(view[i]) catch {
            out.appendSlice(rt.gpa, "\u{FFFD}") catch return js.exception;
            i += 1;
            continue;
        };
        if (i + len <= view.len and (std.unicode.utf8Decode(view[i .. i + len]) catch null) != null) {
            out.appendSlice(rt.gpa, view[i .. i + len]) catch return js.exception;
            i += len;
        } else {
            out.appendSlice(rt.gpa, "\u{FFFD}") catch return js.exception;
            i += 1;
        }
    }
    return js.string(ctx, out.items);
}

/// base64Encode(bytes, urlSafe)
fn base64Encode(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const input = js.toBytesOwned(ctx, rt.gpa, js.arg(argc, argv, 0)) catch return js.exception;
    defer rt.gpa.free(input);
    const url = js.toBool(ctx, js.arg(argc, argv, 1));
    const enc = if (url) std.base64.url_safe_no_pad.Encoder else std.base64.standard.Encoder;
    const out = rt.gpa.alloc(u8, enc.calcSize(input.len)) catch return js.exception;
    defer rt.gpa.free(out);
    return js.string(ctx, enc.encode(out, input));
}

/// base64Decode(string, urlSafe) — accepts padded or unpadded input.
fn base64Decode(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const s = js.toStr(ctx, js.arg(argc, argv, 0)) orelse return js.exception;
    defer s.deinit();
    const url = js.toBool(ctx, js.arg(argc, argv, 1));
    // Strip ASCII whitespace and padding, then decode without padding.
    var clean: std.ArrayList(u8) = .empty;
    defer clean.deinit(rt.gpa);
    for (s.slice()) |ch| switch (ch) {
        ' ', '\t', '\n', '\r', '\x0c', '=' => {},
        else => clean.append(rt.gpa, ch) catch return js.exception,
    };
    const dec = if (url) std.base64.url_safe_no_pad.Decoder else std.base64.standard_no_pad.Decoder;
    const size = dec.calcSizeForSlice(clean.items) catch return js.throwError(ctx, "InvalidCharacterError", "Invalid base64 input", .{});
    const out = rt.gpa.alloc(u8, size) catch return js.exception;
    defer rt.gpa.free(out);
    dec.decode(out, clean.items) catch return js.throwError(ctx, "InvalidCharacterError", "Invalid base64 input", .{});
    return js.bytes(ctx, out);
}

fn randomFill(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const target = js.arg(argc, argv, 0);
    const view = js.byteView(ctx, target) orelse return js.throwType(ctx, "expected an integer TypedArray", .{});
    if (view.len > 65536) return js.throwError(ctx, "QuotaExceededError", "getRandomValues length exceeds 65536 bytes", .{});
    Runtime.from(ctx).io.randomSecure(view) catch |err| return js.throwZig(ctx, err, "random source unavailable");
    return js.dup(ctx, target);
}

fn info(ctx_: ?*js.Context, _: js.Value, _: c_int, _: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const obj = c.JS_NewObject(ctx);
    js.set(ctx, obj, "platform", js.string(ctx, switch (builtin.os.tag) {
        .macos => "darwin",
        .windows => "win32",
        else => @tagName(builtin.os.tag),
    }));
    js.set(ctx, obj, "arch", js.string(ctx, switch (builtin.cpu.arch) {
        .aarch64 => "arm64",
        .x86_64 => "x64",
        else => @tagName(builtin.cpu.arch),
    }));
    js.set(ctx, obj, "version", js.string(ctx, build_options.version));
    js.set(ctx, obj, "revision", js.string(ctx, build_options.revision));
    js.set(ctx, obj, "engine", js.string(ctx, std.mem.span(c.JS_GetVersion())));
    js.set(ctx, obj, "execPath", js.string(ctx, rt.exec_path));
    js.set(ctx, obj, "cwd", js.string(ctx, rt.cwd));
    js.set(ctx, obj, "main", if (rt.main_path) |p| js.string(ctx, p) else js.undefined_value);
    const pid: i64 = if (builtin.os.tag == .windows) @intCast(std.os.windows.GetCurrentProcessId()) else @intCast(std.c.getpid());
    js.set(ctx, obj, "pid", js.int(ctx, pid));

    const args = c.JS_NewArray(ctx);
    for (rt.args, 0..) |a, i| js.setIndex(ctx, args, @intCast(i), js.string(ctx, a));
    js.set(ctx, obj, "args", args);

    const env = c.JS_NewObject(ctx);
    var it = rt.environ.iterator();
    while (it.next()) |entry| {
        const key = rt.gpa.dupeSentinel(u8, entry.key_ptr.*, 0) catch continue;
        defer rt.gpa.free(key);
        js.set(ctx, env, key, js.string(ctx, entry.value_ptr.*));
    }
    js.set(ctx, obj, "env", env);
    return obj;
}

fn exit(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const code = js.toInt(ctx, js.arg(argc, argv, 0), 0);
    std.process.exit(@intCast(code & 0xff));
}

/// ref(delta) — adjusts the count of handles keeping the loop alive.
fn ref(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const delta = js.toInt(ctx, js.arg(argc, argv, 0), 1);
    if (delta > 0) rt.refs += 1 else if (rt.refs > 0) rt.refs -= 1;
    return js.undefined_value;
}

fn isatty(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const fd = js.toInt(ctx, js.arg(argc, argv, 0), 1);
    const file = switch (fd) {
        0 => std.Io.File.stdin(),
        2 => std.Io.File.stderr(),
        else => std.Io.File.stdout(),
    };
    return js.boolean(file.isTty(Runtime.from(ctx).io) catch false);
}

fn gc(ctx_: ?*js.Context, _: js.Value, _: c_int, _: [*c]js.Value) callconv(.c) js.Value {
    c.JS_RunGC(Runtime.from(ctx_.?).rt);
    return js.undefined_value;
}

fn pathToFileURL(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const path = js.toStr(ctx, js.arg(argc, argv, 0)) orelse return js.exception;
    defer path.deinit();
    const absolute = std.fs.path.resolveAlloc(rt.gpa, &.{ rt.cwd, path.slice() }) catch return c.JS_ThrowOutOfMemory(ctx);
    defer rt.gpa.free(absolute);
    const url = modules.fileURL(rt.gpa, absolute) catch return c.JS_ThrowOutOfMemory(ctx);
    defer rt.gpa.free(url);
    return js.string(ctx, url);
}

fn pathFromFileURL(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const url = js.toStr(ctx, js.arg(argc, argv, 0)) orelse return js.exception;
    defer url.deinit();
    const path = modules.fileURLPath(rt.gpa, url.slice()) catch return js.throwType(ctx, "Expected a valid file URL", .{});
    defer rt.gpa.free(path);
    return js.string(ctx, path);
}

/// moduleEvaluate(source, name) → { promise, namespace }
fn moduleEvaluate(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const source = js.toOwnedZ(ctx, rt.gpa, js.arg(argc, argv, 0)) catch return js.exception;
    defer rt.gpa.free(source);
    const name = js.toOwnedZ(ctx, rt.gpa, js.arg(argc, argv, 1)) catch return js.exception;
    defer rt.gpa.free(name);
    if (std.fs.path.isAbsolute(name) or std.mem.startsWith(u8, name, "cottontail:")) {
        return js.throwType(ctx, "module name must be a virtual name such as 'workflow:id'", .{});
    }
    const result = modules.evalVirtual(rt, name, source) catch return js.exception;
    const obj = c.JS_NewObject(ctx);
    js.set(ctx, obj, "promise", result.promise);
    js.set(ctx, obj, "namespace", result.namespace);
    return obj;
}
