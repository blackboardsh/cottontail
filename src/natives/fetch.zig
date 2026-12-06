//! HTTP(S) client on top of `std.http.Client` (TLS from Zig's standard
//! library: no OpenSSL). Redirects are handled in JavaScript so `fetch`
//! semantics (redirect modes, method rewriting, header stripping) live in one
//! place; this layer performs exactly one request and streams the response body.
//!
//!   httpRequest(method, url, headers, body) → { id, promise }
//!   httpRead(bodyId)                        → Promise<Uint8Array | null>
//!   httpClose(id)                           — cancels/releases the exchange (idempotent)
const std = @import("std");
const build_options = @import("build_options");
const js = @import("../js.zig");
const c = js.c;
const Runtime = @import("../runtime.zig");

pub const functions = .{
    .{ "httpRequest", httpRequest, 4 },
    .{ "httpRead", httpRead, 1 },
    .{ "httpClose", httpClose, 1 },
};

pub const State = struct {
    client: ?*std.http.Client = null,
    exchanges: std.AutoHashMapUnmanaged(u32, *Exchange) = .empty,
    next_id: u32 = 1,
};

pub fn client(rt: *Runtime) !*std.http.Client {
    if (rt.handles.fetch.client) |cl| return cl;
    const cl = try rt.gpa.create(std.http.Client);
    cl.* = .{ .allocator = rt.gpa, .io = rt.io };
    cl.initDefaultProxies(rt.gpa, rt.environ) catch {};
    rt.handles.fetch.client = cl;
    return cl;
}

const Header = struct { name: []u8, value: []u8 };

/// One HTTP exchange. Heap-pinned: `response` points into `request`, and the
/// body reader points into `decompress` / `transfer_buffer`.
const Exchange = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    arena: std.heap.ArenaAllocator,
    client: *std.http.Client,
    id: u32 = 0,
    method: std.http.Method,
    url: []const u8,
    headers: []std.http.Header,
    standard: std.http.Client.Request.Headers = .{},
    body: ?[]const u8,

    request: std.http.Client.Request = undefined,
    request_live: bool = false,
    response: std.http.Client.Response = undefined,
    decompress: std.http.Decompress = undefined,
    transfer_buffer: [16 * 1024]u8 = undefined,
    reader: ?*std.Io.Reader = null,

    status: u16 = 0,
    reason: []const u8 = "",
    response_headers: std.ArrayList(Header) = .empty,
    err: ?anyerror = null,
    /// Main-thread ownership of the request or body read currently in flight.
    active_op: ?*Runtime.Op = null,
    close_requested: bool = false,

    fn run(op: *Runtime.Op, _: *Runtime) void {
        const self: *Exchange = @alignCast(@fieldParentPtr("op", op));
        self.perform() catch |err| {
            self.err = err;
        };
    }

    fn perform(self: *Exchange) !void {
        const a = self.arena.allocator();
        const uri = try std.Uri.parse(self.url);
        self.request = try self.client.request(self.method, uri, .{
            .redirect_behavior = .unhandled,
            .headers = self.standard,
            .extra_headers = self.headers,
            .keep_alive = true,
        });
        self.request_live = true;

        if (self.body) |body| {
            self.request.transfer_encoding = .{ .content_length = body.len };
            var bw = try self.request.sendBodyUnflushed(&.{});
            try bw.writer.writeAll(body);
            try bw.end();
            try self.request.connection.?.flush();
        } else {
            try self.request.sendBodiless();
        }

        self.response = try self.request.receiveHead(&.{});
        self.status = @backingInt(self.response.head.status);
        self.reason = try a.dupe(u8, self.response.head.reason);
        var it = self.response.head.iterateHeaders();
        while (it.next()) |h| {
            try self.response_headers.append(a, .{ .name = try a.dupe(u8, h.name), .value = try a.dupe(u8, h.value) });
        }
        if (self.method == .HEAD or self.status == 204 or self.status == 304) return;

        const decompress_buffer: []u8 = switch (self.response.head.content_encoding) {
            .identity => &.{},
            .zstd => try a.alloc(u8, std.compress.zstd.default_window_len),
            .deflate, .gzip => try a.alloc(u8, std.compress.flate.max_window_len),
            .compress => return error.UnsupportedCompressionMethod,
        };
        self.reader = self.response.readerDecompressing(&self.transfer_buffer, &self.decompress, decompress_buffer);
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *Exchange = @alignCast(@fieldParentPtr("op", op));
        const ctx = rt.ctx;
        self.active_op = null;
        if (self.close_requested) self.err = error.Canceled;
        if (self.err) |err| {
            const e = js.errorFromZig(ctx, err, self.url);
            js.set(ctx, e, "name", js.string(ctx, "TypeError"));
            rt.settle(op, false, e);
            self.destroy(rt);
            return;
        }
        const body_id: u32 = if (self.reader != null) self.id else 0;
        const obj = c.JS_NewObject(ctx);
        js.set(ctx, obj, "status", js.int(ctx, self.status));
        js.set(ctx, obj, "statusText", js.string(ctx, self.reason));
        const headers = c.JS_NewArray(ctx);
        for (self.response_headers.items, 0..) |h, i| {
            const pair = c.JS_NewArray(ctx);
            js.setIndex(ctx, pair, 0, js.string(ctx, h.name));
            js.setIndex(ctx, pair, 1, js.string(ctx, h.value));
            js.setIndex(ctx, headers, @intCast(i), pair);
        }
        js.set(ctx, obj, "headers", headers);
        js.set(ctx, obj, "bodyId", js.int(ctx, body_id));
        rt.settle(op, true, obj);
        if (body_id == 0) self.destroy(rt);
    }

    fn destroy(self: *Exchange, rt: *Runtime) void {
        if (self.id != 0) _ = rt.handles.fetch.exchanges.remove(self.id);
        if (self.request_live) {
            // Do not drain an unread body just to reuse the connection.
            if (self.request.connection) |conn| conn.closing = true;
            self.request.deinit();
        }
        self.arena.deinit();
        rt.gpa.destroy(self);
    }
};

const ReadOp = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    exchange: *Exchange,
    buffer: [64 * 1024]u8 = undefined,
    len: usize = 0,
    eof: bool = false,
    err: ?anyerror = null,

    fn run(op: *Runtime.Op, _: *Runtime) void {
        const self: *ReadOp = @alignCast(@fieldParentPtr("op", op));
        const reader = self.exchange.reader.?;
        const data = reader.peekGreedy(1) catch |err| switch (err) {
            error.EndOfStream => {
                self.eof = true;
                return;
            },
            error.ReadFailed => {
                self.err = self.exchange.response.bodyErr() orelse error.ReadFailed;
                return;
            },
        };
        self.len = @min(data.len, self.buffer.len);
        @memcpy(self.buffer[0..self.len], data[0..self.len]);
        reader.toss(self.len);
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *ReadOp = @alignCast(@fieldParentPtr("op", op));
        defer rt.gpa.destroy(self);
        const ex = self.exchange;
        ex.active_op = null;
        if (ex.close_requested) self.err = error.Canceled;
        if (self.err) |err| {
            rt.settle(op, false, js.errorFromZig(rt.ctx, err, ex.url));
            ex.destroy(rt);
            return;
        }
        if (self.eof) {
            rt.settle(op, true, js.null_value);
            ex.destroy(rt);
            return;
        }
        rt.settle(op, true, js.bytes(rt.ctx, self.buffer[0..self.len]));
    }
};

fn lookup(ctx: *js.Context, v: js.Value) ?*Exchange {
    const id = js.toInt(ctx, v, 0);
    if (id <= 0 or id > std.math.maxInt(u32)) return null;
    return Runtime.from(ctx).handles.fetch.exchanges.get(@intCast(id));
}

fn httpRead(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const ex = lookup(ctx, js.arg(argc, argv, 0)) orelse return c.JS_NewSettledPromise(ctx, false, js.null_value);
    if (ex.active_op != null) return js.throwType(ctx, "a read is already in progress", .{});
    if (ex.close_requested) return c.JS_NewSettledPromise(ctx, false, js.null_value);
    const op = rt.gpa.create(ReadOp) catch return js.exception;
    op.* = .{ .exchange = ex };
    ex.active_op = &op.op;
    const promise = rt.promiseFor(&op.op);
    rt.submit(&op.op);
    return promise;
}

fn httpClose(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const ex = lookup(ctx, js.arg(argc, argv, 0)) orelse return js.undefined_value;
    const rt = Runtime.from(ctx);
    ex.close_requested = true;
    if (ex.active_op) |op| {
        // Cancellation wakes the pending I/O. Its queued completion still owns
        // the exchange and releases it after the worker has returned.
        rt.cancel(op);
    } else {
        ex.destroy(rt);
    }
    return js.undefined_value;
}

/// httpRequest(method, url, headers: [name, value][], body: Uint8Array | null)
fn httpRequest(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const cl = client(rt) catch return js.exception;

    const ex = rt.gpa.create(Exchange) catch return js.exception;
    ex.* = .{ .arena = .init(rt.gpa), .client = cl, .method = .GET, .url = "", .headers = &.{}, .body = null };
    const a = ex.arena.allocator();
    const fail = struct {
        fn f(e: *Exchange, runtime: *Runtime) js.Value {
            e.destroy(runtime);
            return js.exception;
        }
    }.f;

    const method = js.toOwned(ctx, a, js.arg(argc, argv, 0)) catch return fail(ex, rt);
    ex.method = std.meta.stringToEnum(std.http.Method, method) orelse {
        _ = js.throwType(ctx, "unsupported HTTP method {s}", .{method});
        return fail(ex, rt);
    };
    ex.url = js.toOwned(ctx, a, js.arg(argc, argv, 1)) catch return fail(ex, rt);

    const list = js.arg(argc, argv, 2);
    var extra: std.ArrayList(std.http.Header) = .empty;
    const n = js.length(ctx, list);
    for (0..n) |i| {
        const pair = js.getIndex(ctx, list, @intCast(i));
        defer js.free(ctx, pair);
        const name_v = js.getIndex(ctx, pair, 0);
        defer js.free(ctx, name_v);
        const value_v = js.getIndex(ctx, pair, 1);
        defer js.free(ctx, value_v);
        const name = js.toOwned(ctx, a, name_v) catch return fail(ex, rt);
        const value = js.toOwned(ctx, a, value_v) catch return fail(ex, rt);
        if (std.mem.indexOfAny(u8, name, "\r\n:") != null or std.mem.indexOfAny(u8, value, "\r\n") != null or name.len == 0) {
            _ = js.throwType(ctx, "invalid header {s}", .{name});
            return fail(ex, rt);
        }
        const eq = std.ascii.eqlIgnoreCase;
        if (eq(name, "host")) {
            ex.standard.host = .{ .override = value };
        } else if (eq(name, "authorization")) {
            ex.standard.authorization = .{ .override = value };
        } else if (eq(name, "user-agent")) {
            ex.standard.user_agent = .{ .override = value };
        } else if (eq(name, "connection")) {
            ex.standard.connection = .{ .override = value };
        } else if (eq(name, "accept-encoding")) {
            ex.standard.accept_encoding = .{ .override = value };
        } else if (eq(name, "content-type")) {
            ex.standard.content_type = .{ .override = value };
        } else if (eq(name, "content-length") or eq(name, "transfer-encoding")) {
            // Computed from the body.
        } else {
            extra.append(a, .{ .name = name, .value = value }) catch return fail(ex, rt);
        }
    }
    if (ex.standard.user_agent == .default) ex.standard.user_agent = .{ .override = "cottontail/" ++ build_options.version };
    ex.headers = extra.items;

    const body = js.arg(argc, argv, 3);
    if (!js.isNullish(body)) ex.body = js.toBytesOwned(ctx, a, body) catch return fail(ex, rt);

    const st = &rt.handles.fetch;
    while (st.next_id == 0 or st.exchanges.contains(st.next_id)) st.next_id +%= 1;
    ex.id = st.next_id;
    st.next_id +%= 1;
    st.exchanges.put(rt.gpa, ex.id, ex) catch {
        ex.id = 0;
        _ = c.JS_ThrowOutOfMemory(ctx);
        return fail(ex, rt);
    };
    const promise = rt.promiseFor(&ex.op);
    const obj = c.JS_NewObject(ctx);
    js.set(ctx, obj, "id", js.int(ctx, ex.id));
    js.set(ctx, obj, "promise", promise);
    ex.active_op = &ex.op;
    rt.submit(&ex.op);
    return obj;
}
