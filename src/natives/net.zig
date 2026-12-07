//! Outbound TCP sockets, optionally TLS (Zig's TLS client with the system root
//! certificates; no proxies).
//!
//!   tcpConnect(host, port, tls) → { id, promise }
//!   tcpCancel(id)              — cancels a pending connection
//!   socketRead(id)              → Promise<Uint8Array | null>
//!   socketWrite(id, bytes)      → Promise<void>
//!   socketClose(id)             — shuts the socket down; frees it once idle
//!
//! A socket allows one read and one write in flight at once, on different
//! worker threads. For TLS that needs care: reading a TLS 1.3 KeyUpdate
//! rewrites the client's *write* keys. `Socket.tls_lock` guards the cipher
//! state, and is only held for CPU work: whole records are buffered before
//! decrypting, and records are encrypted into memory before they are sent.
const std = @import("std");
const js = @import("../js.zig");
const c = js.c;
const Runtime = @import("../runtime.zig");
const Io = std.Io;
const tls = std.crypto.tls;

pub const functions = .{
    .{ "tcpConnect", tcpConnect, 3 },
    .{ "tcpCancel", tcpCancel, 1 },
    .{ "socketRead", socketRead, 1 },
    .{ "socketWrite", socketWrite, 2 },
    .{ "socketClose", socketClose, 1 },
};

pub const State = struct {
    sockets: std.AutoHashMapUnmanaged(u32, *Socket) = .empty,
    connections: std.AutoHashMapUnmanaged(u32, *ConnectOp) = .empty,
    next_id: u32 = 1,
    /// Root certificates, loaded on the first TLS connection.
    ca_lock: Io.RwLock = .init,
    ca_bundle: std.crypto.Certificate.Bundle = .empty,
    ca_loaded_at: ?Io.Timestamp = null,
};

const record_buffer_len = tls.Client.min_buffer_len;

/// Heap-pinned: the stream reader/writer and the TLS client point into it.
const Socket = struct {
    id: u32 = 0,
    stream: Io.net.Stream,
    stream_reader: Io.net.Stream.Reader = undefined,
    stream_writer: Io.net.Stream.Writer = undefined,
    tls_client: ?tls.Client = null,
    tls_lock: Io.Mutex = .init,
    reading: bool = false,
    writing: bool = false,
    closed: bool = false,
    socket_read_buffer: [record_buffer_len]u8 = undefined,
    socket_write_buffer: [record_buffer_len]u8 = undefined,
    tls_read_buffer: [record_buffer_len]u8 = undefined,
    tls_write_buffer: [4096]u8 = undefined,

    fn create(gpa: std.mem.Allocator, io: Io, stream: Io.net.Stream) !*Socket {
        const self = try gpa.create(Socket);
        self.* = .{ .stream = stream };
        self.stream_reader = stream.reader(io, &self.socket_read_buffer);
        self.stream_writer = stream.writer(io, &self.socket_write_buffer);
        return self;
    }

    fn startTls(self: *Socket, io: Io, gpa: std.mem.Allocator, st: *State, host: []const u8) !void {
        const now = try loadCaBundle(gpa, io, st);
        var entropy: [tls.Client.Options.entropy_len]u8 = undefined;
        io.random(&entropy);
        self.tls_client = try tls.Client.init(&self.stream_reader.interface, &self.stream_writer.interface, .{
            .host = .{ .explicit = host },
            .ca = .{ .bundle = .{ .gpa = gpa, .io = io, .lock = &st.ca_lock, .bundle = &st.ca_bundle } },
            .read_buffer = &self.tls_read_buffer,
            .write_buffer = &self.tls_write_buffer,
            .entropy = &entropy,
            .realtime_now = now,
            // Many servers close without close_notify; framing above TLS
            // (HTTP, WebSocket, the application) detects truncation.
            .allow_truncation_attacks = true,
        });
        // The handshake's last flight may still be buffered.
        try self.stream_writer.interface.flush();
    }

    fn readError(self: *Socket) anyerror {
        if (self.tls_client) |*t| if (t.read_err) |e| return e;
        return self.stream_reader.err orelse error.ReadFailed;
    }

    /// Reads at least one byte into `out`. Returns 0 at end of stream.
    fn read(self: *Socket, io: Io, out: []u8) !usize {
        const t = if (self.tls_client) |*t| t else {
            const r = &self.stream_reader.interface;
            const data = r.peekGreedy(1) catch |err| switch (err) {
                error.EndOfStream => return 0,
                error.ReadFailed => return self.readError(),
            };
            const n = @min(data.len, out.len);
            @memcpy(out[0..n], data[0..n]);
            r.toss(n);
            return n;
        };
        const input = &self.stream_reader.interface;
        while (t.reader.bufferedLen() == 0) {
            if (t.eof()) return 0;
            // Buffer one whole record without holding the lock...
            input.fill(tls.record_header_len) catch |err| switch (err) {
                error.EndOfStream => return 0,
                error.ReadFailed => return self.readError(),
            };
            const header = input.buffered()[0..tls.record_header_len];
            const record_len = std.mem.readInt(u16, header[3..5], .big);
            if (tls.record_header_len + record_len > input.buffer.len) return error.TlsRecordOverflow;
            input.fill(tls.record_header_len + record_len) catch |err| switch (err) {
                error.EndOfStream => return error.TlsConnectionTruncated,
                error.ReadFailed => return self.readError(),
            };
            // ...then decrypt it (one record, no I/O) under the lock.
            self.tls_lock.lockUncancelable(io);
            defer self.tls_lock.unlock(io);
            t.reader.fillMore() catch |err| switch (err) {
                error.EndOfStream => return 0,
                error.ReadFailed => return self.readError(),
            };
        }
        const data = t.reader.buffered();
        const n = @min(data.len, out.len);
        @memcpy(out[0..n], data[0..n]);
        t.reader.toss(n);
        return n;
    }

    fn write(self: *Socket, io: Io, gpa: std.mem.Allocator, data: []const u8) !void {
        const w = &self.stream_writer.interface;
        if (self.tls_client) |*t| {
            var ciphertext: Io.Writer.Allocating = .init(gpa);
            defer ciphertext.deinit();
            {
                self.tls_lock.lockUncancelable(io);
                defer self.tls_lock.unlock(io);
                const output = t.output;
                t.output = &ciphertext.writer;
                defer t.output = output;
                t.writer.writeAll(data) catch return error.OutOfMemory;
                t.writer.flush() catch return error.OutOfMemory;
            }
            w.writeAll(ciphertext.written()) catch return self.stream_writer.err orelse error.WriteFailed;
        } else {
            w.writeAll(data) catch return self.stream_writer.err orelse error.WriteFailed;
        }
        w.flush() catch return self.stream_writer.err orelse error.WriteFailed;
    }

    fn tryFree(self: *Socket, rt: *Runtime) void {
        if (!self.closed or self.reading or self.writing) return;
        _ = rt.handles.net.sockets.remove(self.id);
        self.stream.close(rt.io);
        rt.gpa.destroy(self);
    }
};

/// Loads the system root certificates once; returns the time they were
/// loaded at, used as "now" for certificate validity.
fn loadCaBundle(gpa: std.mem.Allocator, io: Io, st: *State) !Io.Timestamp {
    {
        try st.ca_lock.lockShared(io);
        defer st.ca_lock.unlockShared(io);
        if (st.ca_loaded_at) |t| return t;
    }
    var bundle: std.crypto.Certificate.Bundle = .empty;
    defer bundle.deinit(gpa);
    const now = Io.Clock.real.now(io);
    bundle.rescan(gpa, io, now) catch |err| switch (err) {
        error.Canceled => |e| return e,
        else => return error.CertificateBundleLoadFailure,
    };
    try st.ca_lock.lock(io);
    defer st.ca_lock.unlock(io);
    if (st.ca_loaded_at) |t| return t;
    st.ca_loaded_at = now;
    std.mem.swap(std.crypto.Certificate.Bundle, &st.ca_bundle, &bundle);
    return now;
}

// ---------------------------------------------------------------- connect

const ConnectOp = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    id: u32,
    host: []u8,
    port: u16,
    tls: bool,
    socket: ?*Socket = null,
    err: ?anyerror = null,

    fn run(op: *Runtime.Op, rt: *Runtime) void {
        const self: *ConnectOp = @alignCast(@fieldParentPtr("op", op));
        self.socket = self.connect(rt) catch |err| blk: {
            self.err = err;
            break :blk null;
        };
    }

    fn connect(self: *ConnectOp, rt: *Runtime) !*Socket {
        const host = try Io.net.HostName.init(self.host);
        const stream = try host.connect(rt.io, self.port, .{ .mode = .stream });
        const sock = Socket.create(rt.gpa, rt.io, stream) catch |err| {
            stream.close(rt.io);
            return err;
        };
        errdefer {
            sock.stream.close(rt.io);
            rt.gpa.destroy(sock);
        }
        if (self.tls) sock.startTls(rt.io, rt.gpa, &rt.handles.net, self.host) catch |err| switch (err) {
            error.WriteFailed => return sock.stream_writer.err orelse err,
            error.ReadFailed => return sock.stream_reader.err orelse err,
            else => return err,
        };
        return sock;
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *ConnectOp = @alignCast(@fieldParentPtr("op", op));
        const st = &rt.handles.net;
        _ = st.connections.remove(self.id);
        defer {
            rt.gpa.free(self.host);
            rt.gpa.destroy(self);
        }
        if (op.canceled.load(.acquire)) {
            // Cancellation can race with a successful connection whose
            // completion is queued. It still owns the unexposed socket.
            if (self.socket) |sock| {
                sock.stream.close(rt.io);
                rt.gpa.destroy(sock);
            }
            return rt.settle(op, false, js.errorFromZig(rt.ctx, error.Canceled, self.host));
        }
        if (self.err) |err| return rt.settle(op, false, js.errorFromZig(rt.ctx, err, self.host));
        const sock = self.socket.?;
        sock.id = self.id;
        st.sockets.put(rt.gpa, sock.id, sock) catch {
            sock.closed = true;
            sock.tryFree(rt);
            return rt.settle(op, false, js.makeError(rt.ctx, "OutOfMemory", "out of memory"));
        };
        rt.settle(op, true, js.int(rt.ctx, sock.id));
    }
};

fn tcpConnect(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const port = js.toInt(ctx, js.arg(argc, argv, 1), -1);
    if (port <= 0 or port > 65535) return js.throwType(ctx, "invalid port", .{});
    const host = js.toOwned(ctx, rt.gpa, js.arg(argc, argv, 0)) catch return js.exception;
    const op = rt.gpa.create(ConnectOp) catch {
        rt.gpa.free(host);
        return c.JS_ThrowOutOfMemory(ctx);
    };
    const st = &rt.handles.net;
    while (st.next_id == 0 or st.connections.contains(st.next_id) or st.sockets.contains(st.next_id)) st.next_id +%= 1;
    op.* = .{ .id = st.next_id, .host = host, .port = @intCast(port), .tls = js.toBool(ctx, js.arg(argc, argv, 2)) };
    st.next_id +%= 1;
    st.connections.put(rt.gpa, op.id, op) catch {
        rt.gpa.free(host);
        rt.gpa.destroy(op);
        return c.JS_ThrowOutOfMemory(ctx);
    };
    const promise = rt.promiseFor(&op.op);
    const result = c.JS_NewObject(ctx);
    js.set(ctx, result, "id", js.int(ctx, op.id));
    js.set(ctx, result, "promise", promise);
    rt.submit(&op.op);
    return result;
}

fn tcpCancel(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const id = js.toInt(ctx, js.arg(argc, argv, 0), 0);
    if (id <= 0 or id > std.math.maxInt(u32)) return js.undefined_value;
    if (rt.handles.net.connections.get(@intCast(id))) |op| {
        rt.cancel(&op.op);
    } else if (rt.handles.net.sockets.get(@intCast(id))) |sock| {
        closeSocket(rt, sock);
    }
    return js.undefined_value;
}

fn lookup(ctx: *js.Context, v: js.Value) ?*Socket {
    const id = js.toInt(ctx, v, 0);
    if (id <= 0 or id > std.math.maxInt(u32)) return null;
    return Runtime.from(ctx).handles.net.sockets.get(@intCast(id));
}

// ---------------------------------------------------------------- read

const ReadOp = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    socket: *Socket,
    buffer: [64 * 1024]u8 = undefined,
    len: usize = 0,
    err: ?anyerror = null,

    fn run(op: *Runtime.Op, rt: *Runtime) void {
        const self: *ReadOp = @alignCast(@fieldParentPtr("op", op));
        self.len = self.socket.read(rt.io, &self.buffer) catch |err| blk: {
            self.err = err;
            break :blk 0;
        };
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *ReadOp = @alignCast(@fieldParentPtr("op", op));
        defer rt.gpa.destroy(self);
        const sock = self.socket;
        sock.reading = false;
        defer sock.tryFree(rt);
        if (sock.closed or (self.err == null and self.len == 0)) return rt.settle(op, true, js.null_value);
        if (self.err) |err| return rt.settle(op, false, js.errorFromZig(rt.ctx, err, "socket read"));
        rt.settle(op, true, js.bytes(rt.ctx, self.buffer[0..self.len]));
    }
};

fn socketRead(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const sock = lookup(ctx, js.arg(argc, argv, 0)) orelse return c.JS_NewSettledPromise(ctx, true, js.null_value);
    if (sock.closed) return c.JS_NewSettledPromise(ctx, true, js.null_value);
    if (sock.reading) return js.throwType(ctx, "a read is already in progress", .{});
    const op = rt.gpa.create(ReadOp) catch return js.exception;
    op.* = .{ .socket = sock };
    sock.reading = true;
    const promise = rt.promiseFor(&op.op);
    rt.submit(&op.op);
    return promise;
}

// ---------------------------------------------------------------- write

const WriteOp = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    socket: *Socket,
    data: []u8,
    err: ?anyerror = null,

    fn run(op: *Runtime.Op, rt: *Runtime) void {
        const self: *WriteOp = @alignCast(@fieldParentPtr("op", op));
        self.socket.write(rt.io, rt.gpa, self.data) catch |err| {
            self.err = err;
        };
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *WriteOp = @alignCast(@fieldParentPtr("op", op));
        defer {
            rt.gpa.free(self.data);
            rt.gpa.destroy(self);
        }
        const sock = self.socket;
        sock.writing = false;
        defer sock.tryFree(rt);
        if (self.err) |err| return rt.settle(op, false, js.errorFromZig(rt.ctx, err, "socket write"));
        rt.settle(op, true, js.undefined_value);
    }
};

fn socketWrite(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const sock = lookup(ctx, js.arg(argc, argv, 0)) orelse return js.throwError(ctx, "ERR_SOCKET_CLOSED", "socket is closed", .{});
    if (sock.closed) return js.throwError(ctx, "ERR_SOCKET_CLOSED", "socket is closed", .{});
    if (sock.writing) return js.throwType(ctx, "a write is already in progress", .{});
    const data = js.toBytesOwned(ctx, rt.gpa, js.arg(argc, argv, 1)) catch return js.exception;
    const op = rt.gpa.create(WriteOp) catch {
        rt.gpa.free(data);
        return js.exception;
    };
    op.* = .{ .socket = sock, .data = data };
    sock.writing = true;
    const promise = rt.promiseFor(&op.op);
    rt.submit(&op.op);
    return promise;
}

// ---------------------------------------------------------------- close

fn socketClose(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const sock = lookup(ctx, js.arg(argc, argv, 0)) orelse return js.undefined_value;
    closeSocket(rt, sock);
    return js.undefined_value;
}

fn closeSocket(rt: *Runtime, sock: *Socket) void {
    if (sock.closed) return;
    sock.closed = true;
    // Unblocks an in-flight read; the socket is freed once both directions are idle.
    sock.stream.shutdown(rt.io, .both) catch {};
    sock.tryFree(rt);
}
