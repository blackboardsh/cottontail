//! Thin helpers over the QuickJS-ng C API. QuickJS value constructors are C
//! macros that translate-c cannot express, so they are rebuilt here.
const std = @import("std");
pub const c = @import("qjs");

pub const Value = c.JSValue;
pub const Context = c.JSContext;
pub const NativeFn = fn (?*Context, Value, c_int, [*c]Value) callconv(.c) Value;

fn mk(t: i64, n: i32) Value {
    return .{ .u = .{ .int32 = n }, .tag = t };
}

pub const undefined_value = mk(c.JS_TAG_UNDEFINED, 0);
pub const null_value = mk(c.JS_TAG_NULL, 0);
pub const exception = mk(c.JS_TAG_EXCEPTION, 0);
pub const true_value = mk(c.JS_TAG_BOOL, 1);
pub const false_value = mk(c.JS_TAG_BOOL, 0);

pub inline fn tag(v: Value) i64 {
    return v.tag;
}
pub inline fn isException(v: Value) bool {
    return v.tag == c.JS_TAG_EXCEPTION;
}
pub inline fn isUndefined(v: Value) bool {
    return v.tag == c.JS_TAG_UNDEFINED;
}
pub inline fn isNullish(v: Value) bool {
    return v.tag == c.JS_TAG_UNDEFINED or v.tag == c.JS_TAG_NULL;
}
pub inline fn isString(v: Value) bool {
    return v.tag == c.JS_TAG_STRING or v.tag == c.JS_TAG_STRING_ROPE;
}
pub inline fn isObject(v: Value) bool {
    return v.tag == c.JS_TAG_OBJECT;
}
pub inline fn isBool(v: Value) bool {
    return v.tag == c.JS_TAG_BOOL;
}
pub inline fn isNumber(v: Value) bool {
    return v.tag == c.JS_TAG_INT or v.tag == c.JS_TAG_FLOAT64;
}
pub inline fn isBigInt(v: Value) bool {
    return v.tag == c.JS_TAG_BIG_INT or v.tag == c.JS_TAG_SHORT_BIG_INT;
}
pub inline fn modulePtr(v: Value) *c.JSModuleDef {
    return @ptrCast(@alignCast(v.u.ptr));
}

pub fn boolean(v: bool) Value {
    return if (v) true_value else false_value;
}
pub fn int(ctx: *Context, v: i64) Value {
    return c.JS_NewInt64(ctx, v);
}
pub fn float(ctx: *Context, v: f64) Value {
    return c.JS_NewFloat64(ctx, v);
}
pub fn string(ctx: *Context, s: []const u8) Value {
    return c.JS_NewStringLen(ctx, s.ptr, s.len);
}
pub fn bytes(ctx: *Context, b: []const u8) Value {
    return c.JS_NewUint8ArrayCopy(ctx, b.ptr, b.len);
}
pub fn free(ctx: *Context, v: Value) void {
    c.JS_FreeValue(ctx, v);
}
pub fn dup(ctx: *Context, v: Value) Value {
    return c.JS_DupValue(ctx, v);
}

pub fn get(ctx: *Context, obj: Value, name: [*:0]const u8) Value {
    return c.JS_GetPropertyStr(ctx, obj, name);
}
/// Takes ownership of `v`.
pub fn set(ctx: *Context, obj: Value, name: [*:0]const u8, v: Value) void {
    _ = c.JS_SetPropertyStr(ctx, obj, name, v);
}
/// Takes ownership of `v`.
pub fn setIndex(ctx: *Context, obj: Value, index: u32, v: Value) void {
    _ = c.JS_SetPropertyUint32(ctx, obj, index, v);
}
pub fn getIndex(ctx: *Context, obj: Value, index: u32) Value {
    return c.JS_GetPropertyUint32(ctx, obj, index);
}
pub fn length(ctx: *Context, obj: Value) usize {
    var n: i64 = 0;
    if (c.JS_GetLength(ctx, obj, &n) < 0) return 0;
    return @intCast(@max(n, 0));
}

pub fn throwType(ctx: *Context, comptime fmt: []const u8, args: anytype) Value {
    var buf: [512]u8 = undefined;
    const msg = std.fmt.bufPrintSentinel(&buf, fmt, args, 0) catch "error";
    return c.JS_ThrowTypeError(ctx, "%s", msg.ptr);
}

/// Throws `new Error(message)` with an optional `code` property.
pub fn throwError(ctx: *Context, code: ?[]const u8, comptime fmt: []const u8, args: anytype) Value {
    var buf: [1024]u8 = undefined;
    const msg = std.fmt.bufPrint(&buf, fmt, args) catch "error";
    const err = makeError(ctx, code, msg);
    return c.JS_Throw(ctx, err);
}

pub fn makeError(ctx: *Context, code: ?[]const u8, msg: []const u8) Value {
    const err = c.JS_NewError(ctx);
    set(ctx, err, "message", string(ctx, msg));
    if (code) |code_str| set(ctx, err, "code", string(ctx, code_str));
    return err;
}

pub fn errorFromZig(ctx: *Context, err: anyerror, context_msg: []const u8) Value {
    var buf: [1024]u8 = undefined;
    const name = @errorName(err);
    const msg = if (context_msg.len > 0)
        std.fmt.bufPrint(&buf, "{s}: {s}", .{ name, context_msg }) catch name
    else
        name;
    return makeError(ctx, name, msg);
}

pub fn throwZig(ctx: *Context, err: anyerror, context_msg: []const u8) Value {
    return c.JS_Throw(ctx, errorFromZig(ctx, err, context_msg));
}

/// A UTF-8 view of a JS value converted with ToString. Call `deinit`.
pub const Str = struct {
    ptr: [*c]const u8,
    len: usize,
    ctx: *Context,

    pub fn slice(self: Str) []const u8 {
        return self.ptr[0..self.len];
    }
    pub fn deinit(self: Str) void {
        c.JS_FreeCString(self.ctx, self.ptr);
    }
};

pub fn toStr(ctx: *Context, v: Value) ?Str {
    var len: usize = 0;
    const ptr = c.JS_ToCStringLen2(ctx, &len, v, false);
    if (ptr == null) return null;
    return .{ .ptr = ptr, .len = len, .ctx = ctx };
}

/// Copies a JS string into `allocator`-owned memory.
pub fn toOwned(ctx: *Context, allocator: std.mem.Allocator, v: Value) ![]u8 {
    const s = toStr(ctx, v) orelse return error.JSException;
    defer s.deinit();
    return allocator.dupe(u8, s.slice());
}

pub fn toOwnedZ(ctx: *Context, allocator: std.mem.Allocator, v: Value) ![:0]u8 {
    const s = toStr(ctx, v) orelse return error.JSException;
    defer s.deinit();
    return allocator.dupeSentinel(u8, s.slice(), 0);
}

pub fn toInt(ctx: *Context, v: Value, default: i64) i64 {
    if (isNullish(v)) return default;
    var n: i64 = default;
    if (c.JS_ToInt64(ctx, &n, v) < 0) return default;
    return n;
}

pub fn toFloat(ctx: *Context, v: Value, default: f64) f64 {
    if (isNullish(v)) return default;
    var n: f64 = default;
    if (c.JS_ToFloat64(ctx, &n, v) < 0) return default;
    return n;
}

pub fn toBool(ctx: *Context, v: Value) bool {
    return c.JS_ToBool(ctx, v) > 0;
}

pub const DataViewAccessors = struct {
    buffer: Value = undefined_value,
    offset: Value = undefined_value,
    size: Value = undefined_value,

    pub fn capture(ctx: *Context) !DataViewAccessors {
        const global = c.JS_GetGlobalObject(ctx);
        defer free(ctx, global);
        const ctor = get(ctx, global, "DataView");
        defer free(ctx, ctor);
        const proto = get(ctx, ctor, "prototype");
        defer free(ctx, proto);
        const buffer = try getter(ctx, proto, "buffer");
        errdefer free(ctx, buffer);
        const offset = try getter(ctx, proto, "byteOffset");
        errdefer free(ctx, offset);
        return .{ .buffer = buffer, .offset = offset, .size = try getter(ctx, proto, "byteLength") };
    }

    fn getter(ctx: *Context, proto: Value, name: [*:0]const u8) !Value {
        const atom = c.JS_NewAtom(ctx, name);
        defer c.JS_FreeAtom(ctx, atom);
        var descriptor: c.JSPropertyDescriptor = undefined;
        if (c.JS_GetOwnProperty(ctx, &descriptor, proto, atom) != 1) return error.JSException;
        free(ctx, descriptor.value);
        free(ctx, descriptor.setter);
        return descriptor.getter;
    }
};

fn clearPendingException(ctx: *Context) void {
    free(ctx, c.JS_GetException(ctx));
}

/// Borrowed view; callers must consume it before making any further JS calls.
pub fn byteView(ctx: *Context, v: Value) ?[]u8 {
    if (!isObject(v)) return null;
    var size: usize = 0;
    if (c.JS_IsArrayBuffer(v)) {
        const ptr = c.JS_GetArrayBuffer(ctx, &size, v);
        if (ptr == null) {
            clearPendingException(ctx);
            return null;
        }
        return ptr[0..size];
    }
    var offset: usize = 0;
    var per: usize = 0;
    const buffer = if (c.JS_IsDataView(v)) blk: {
        const accessors = @import("runtime.zig").from(ctx).data_view_accessors;
        const off = c.JS_Call(ctx, accessors.offset, v, 0, null);
        defer free(ctx, off);
        if (isException(off)) {
            clearPendingException(ctx);
            return null;
        }
        const len = c.JS_Call(ctx, accessors.size, v, 0, null);
        defer free(ctx, len);
        if (isException(len)) {
            clearPendingException(ctx);
            return null;
        }
        offset = @intCast(toInt(ctx, off, 0));
        size = @intCast(toInt(ctx, len, 0));
        break :blk c.JS_Call(ctx, accessors.buffer, v, 0, null);
    } else if (c.JS_GetTypedArrayType(v) >= 0)
        c.JS_GetTypedArrayBuffer(ctx, v, &offset, &size, &per)
    else
        return null;
    if (isException(buffer)) {
        clearPendingException(ctx);
        return null;
    }
    defer free(ctx, buffer);
    var total: usize = 0;
    const base = c.JS_GetArrayBuffer(ctx, &total, buffer);
    if (base == null) {
        clearPendingException(ctx);
        return null;
    }
    if (offset > total or size > total - offset) return null;
    return base[offset .. offset + size];
}

/// Copies string or byte input into allocator-owned bytes.
pub fn toBytesOwned(ctx: *Context, allocator: std.mem.Allocator, v: Value) ![]u8 {
    if (isString(v)) return toOwned(ctx, allocator, v);
    if (byteView(ctx, v)) |view| return allocator.dupe(u8, view);
    if (isNullish(v)) return allocator.alloc(u8, 0);
    _ = throwType(ctx, "Expected a string or BufferSource", .{});
    return error.JSException;
}

pub fn arg(argc: c_int, argv: [*c]Value, index: usize) Value {
    return if (index < @as(usize, @intCast(argc))) argv[index] else undefined_value;
}

pub fn newFunction(ctx: *Context, comptime f: NativeFn, name: [*:0]const u8, len: c_int) Value {
    return c.JS_NewCFunction2(ctx, f, name, len, c.JS_CFUNC_generic, 0);
}

/// Formats the pending exception (message + stack) into `out`.
pub fn describeException(ctx: *Context, allocator: std.mem.Allocator, err: Value) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(allocator);
    if (c.JS_IsError(err)) {
        const stack = get(ctx, err, "stack");
        defer free(ctx, stack);
        const header = toStr(ctx, err);
        if (header) |h| {
            defer h.deinit();
            try out.appendSlice(allocator, h.slice());
        }
        if (isString(stack)) {
            if (toStr(ctx, stack)) |s| {
                defer s.deinit();
                if (s.len > 0) {
                    try out.append(allocator, '\n');
                    try out.appendSlice(allocator, std.mem.trimEnd(u8, s.slice(), "\n"));
                }
            }
        }
    } else {
        // Non-error throw: JSON-ish best effort.
        if (toStr(ctx, err)) |s| {
            defer s.deinit();
            try out.appendSlice(allocator, "Uncaught ");
            try out.appendSlice(allocator, s.slice());
        }
    }
    return out.toOwnedSlice(allocator);
}
