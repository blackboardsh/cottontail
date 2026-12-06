//! Child processes and the runtime's own stdin.
const std = @import("std");
const builtin = @import("builtin");
const js = @import("../js.zig");
const c = js.c;
const Runtime = @import("../runtime.zig");

pub const functions = .{
    .{ "spawn", spawn, 1 },
    .{ "childRead", childRead, 2 },
    .{ "childWrite", childWrite, 2 },
    .{ "childClosePipe", childClosePipe, 2 },
    .{ "childWait", childWait, 1 },
    .{ "childKill", childKill, 2 },
    .{ "stdinRead", stdinRead, 0 },
};

/// One end of a child's stdio pipe. A file is never closed while a read or
/// write on it is in flight on a worker thread (the fd could be reused);
/// canceling first wakes the worker, then completion closes the descriptor.
const Pipe = struct {
    file: ?std.Io.File = null,
    busy: bool = false,
    active_op: ?*Runtime.Op = null,
    close_requested: bool = false,

    fn close(self: *Pipe, rt: *Runtime) void {
        self.close_requested = true;
        if (self.active_op) |op| {
            rt.cancel(op);
            return;
        }
        if (self.file) |f| f.close(rt.io);
        self.file = null;
    }

    fn finishOp(self: *Pipe, rt: *Runtime) void {
        self.busy = false;
        self.active_op = null;
        if (self.close_requested) self.close(rt);
    }
};

const Child = struct {
    id: u32,
    process: std.process.Child,
    pid: i64,
    /// 0 = stdin, 1 = stdout, 2 = stderr.
    pipes: [3]Pipe,
    exited: bool = false,
    waiting: bool = false,
};

pub const State = struct {
    children: std.AutoHashMapUnmanaged(u32, *Child) = .empty,
    next_id: u32 = 1,
};

fn state(rt: *Runtime) *State {
    return &rt.handles.process;
}

fn lookup(ctx: *js.Context, value: js.Value) ?*Child {
    const rt = Runtime.from(ctx);
    const id = js.toInt(ctx, value, 0);
    if (id <= 0 or id > std.math.maxInt(u32)) return null;
    return state(rt).children.get(@intCast(id));
}

/// Frees the child once it has exited and no output pipe is open or busy.
/// Output pipes stay open after exit so buffered output can still be read;
/// stdin is closed, since nothing can consume it any more.
fn release(rt: *Runtime, child: *Child) void {
    if (!child.exited) return;
    child.pipes[0].close(rt);
    for (child.pipes) |p| if (p.file != null or p.busy) return;
    _ = state(rt).children.remove(child.id);
    rt.gpa.destroy(child);
}

fn stdio(ctx: *js.Context, options: js.Value, name: [*:0]const u8, default: std.process.SpawnOptions.StdIo) std.process.SpawnOptions.StdIo {
    const v = js.get(ctx, options, name);
    defer js.free(ctx, v);
    const s = js.toStr(ctx, v) orelse return default;
    defer s.deinit();
    if (js.isNullish(v)) return default;
    if (std.mem.eql(u8, s.slice(), "pipe")) return .pipe;
    if (std.mem.eql(u8, s.slice(), "inherit")) return .inherit;
    if (std.mem.eql(u8, s.slice(), "ignore")) return .ignore;
    return default;
}

/// spawn({ cmd: string[], cwd?, env?: {k: v}, stdin?, stdout?, stderr? }) → { id, pid }
fn spawn(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    var arena = std.heap.ArenaAllocator.init(rt.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const options = js.arg(argc, argv, 0);

    const cmd = js.get(ctx, options, "cmd");
    defer js.free(ctx, cmd);
    const n = js.length(ctx, cmd);
    if (n == 0) return js.throwType(ctx, "spawn: cmd must be a non-empty array", .{});
    const args = a.alloc([]const u8, n) catch return js.exception;
    for (0..n) |i| {
        const item = js.getIndex(ctx, cmd, @intCast(i));
        defer js.free(ctx, item);
        args[i] = js.toOwned(ctx, a, item) catch return js.exception;
    }

    const cwd_value = js.get(ctx, options, "cwd");
    defer js.free(ctx, cwd_value);
    const cwd: std.process.Child.Cwd = if (js.isNullish(cwd_value)) .inherit else .{ .path = js.toOwned(ctx, a, cwd_value) catch return js.exception };

    var env_map: ?std.process.Environ.Map = null;
    const env_value = js.get(ctx, options, "env");
    defer js.free(ctx, env_value);
    if (js.isObject(env_value)) {
        env_map = std.process.Environ.Map.init(a);
        var tab: [*c]c.JSPropertyEnum = null;
        var count: u32 = 0;
        if (c.JS_GetOwnPropertyNames(ctx, &tab, &count, env_value, c.JS_GPN_STRING_MASK | c.JS_GPN_ENUM_ONLY) < 0) return js.exception;
        defer c.JS_FreePropertyEnum(ctx, tab, count);
        for (0..count) |i| {
            const key_ptr = c.JS_AtomToCString(ctx, tab[i].atom);
            defer c.JS_FreeCString(ctx, key_ptr);
            const val = c.JS_GetProperty(ctx, env_value, tab[i].atom);
            defer js.free(ctx, val);
            if (js.isNullish(val)) continue;
            const v = js.toOwned(ctx, a, val) catch return js.exception;
            env_map.?.put(std.mem.span(key_ptr), v) catch return js.exception;
        }
    }

    const process = std.process.spawn(rt.io, .{
        .argv = args,
        .cwd = cwd,
        .environ_map = if (env_map) |*m| m else null,
        .stdin = stdio(ctx, options, "stdin", .ignore),
        .stdout = stdio(ctx, options, "stdout", .pipe),
        .stderr = stdio(ctx, options, "stderr", .pipe),
        .create_no_window = true,
    }) catch |err| return js.throwZig(ctx, err, args[0]);

    const child = rt.gpa.create(Child) catch return js.exception;
    const st = state(rt);
    const pid: i64 = if (builtin.os.tag == .windows) 0 else @intCast(process.id.?);
    child.* = .{
        .id = st.next_id,
        .process = process,
        .pid = pid,
        .pipes = .{ .{ .file = process.stdin }, .{ .file = process.stdout }, .{ .file = process.stderr } },
    };
    // The child's pipes are owned by `Child` so that waiting does not close
    // them out from under an in-flight read.
    child.process.stdin = null;
    child.process.stdout = null;
    child.process.stderr = null;
    st.next_id +%= 1;
    st.children.put(rt.gpa, child.id, child) catch return js.exception;

    const result = c.JS_NewObject(ctx);
    js.set(ctx, result, "id", js.int(ctx, child.id));
    js.set(ctx, result, "pid", js.int(ctx, pid));
    return result;
}

// ---------------------------------------------------------------- reads

const ReadReq = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    file: std.Io.File,
    /// Null for the runtime's own stdin.
    child: ?*Child = null,
    which: u8 = 0, // 1 = child stdout, 2 = child stderr
    buffer: [64 * 1024]u8 = undefined,
    len: usize = 0,
    eof: bool = false,
    err: ?anyerror = null,

    fn run(op: *Runtime.Op, rt: *Runtime) void {
        const self: *ReadReq = @alignCast(@fieldParentPtr("op", op));
        self.len = self.file.readStreaming(rt.io, &.{&self.buffer}) catch |err| switch (err) {
            error.EndOfStream => blk: {
                self.eof = true;
                break :blk 0;
            },
            else => blk: {
                self.err = err;
                break :blk 0;
            },
        };
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *ReadReq = @alignCast(@fieldParentPtr("op", op));
        defer rt.gpa.destroy(self);
        var closed = false;
        if (self.child) |child| {
            const pipe = &child.pipes[self.which];
            closed = pipe.close_requested;
            if (self.eof or self.err != null) pipe.close_requested = true;
            pipe.finishOp(rt);
            defer release(rt, child);
        }
        if (closed) return rt.settle(op, true, js.null_value);
        if (self.err) |err| return rt.settle(op, false, js.errorFromZig(rt.ctx, err, "read"));
        if (self.eof) return rt.settle(op, true, js.null_value);
        rt.settle(op, true, js.bytes(rt.ctx, self.buffer[0..self.len]));
    }
};

/// childRead(id, 1 | 2) → Promise<Uint8Array | null>
fn childRead(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    // A freed child has exited and its pipes are closed: end of stream.
    const child = lookup(ctx, js.arg(argc, argv, 0)) orelse return c.JS_NewSettledPromise(ctx, true, js.null_value);
    const which: u8 = if (js.toInt(ctx, js.arg(argc, argv, 1), 1) == 2) 2 else 1;
    const pipe = &child.pipes[which];
    if (pipe.busy) return js.throwType(ctx, "a read is already in progress", .{});
    const file = pipe.file orelse return c.JS_NewSettledPromise(ctx, true, js.null_value);
    if (pipe.close_requested) return c.JS_NewSettledPromise(ctx, true, js.null_value);
    const req = rt.gpa.create(ReadReq) catch return js.exception;
    req.* = .{ .file = file, .child = child, .which = which };
    pipe.busy = true;
    pipe.active_op = &req.op;
    const promise = rt.promiseFor(&req.op);
    rt.submit(&req.op);
    return promise;
}

/// stdinRead() → Promise<Uint8Array | null>
fn stdinRead(ctx_: ?*js.Context, _: js.Value, _: c_int, _: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const req = rt.gpa.create(ReadReq) catch return js.exception;
    req.* = .{ .file = std.Io.File.stdin() };
    const promise = rt.promiseFor(&req.op);
    rt.submit(&req.op);
    return promise;
}

// ---------------------------------------------------------------- writes

const WriteReq = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    file: std.Io.File,
    child: *Child,
    data: []u8,
    err: ?anyerror = null,

    fn run(op: *Runtime.Op, rt: *Runtime) void {
        const self: *WriteReq = @alignCast(@fieldParentPtr("op", op));
        self.file.writeStreamingAll(rt.io, self.data) catch |err| {
            self.err = err;
        };
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *WriteReq = @alignCast(@fieldParentPtr("op", op));
        defer {
            rt.gpa.free(self.data);
            rt.gpa.destroy(self);
        }
        self.child.pipes[0].finishOp(rt);
        release(rt, self.child);
        if (self.err) |err| return rt.settle(op, false, js.errorFromZig(rt.ctx, err, "write"));
        rt.settle(op, true, js.undefined_value);
    }
};

/// childWrite(id, data) → Promise<void>
fn childWrite(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const child = lookup(ctx, js.arg(argc, argv, 0)) orelse return js.throwType(ctx, "unknown subprocess", .{});
    const pipe = &child.pipes[0];
    const file = pipe.file orelse return js.throwError(ctx, "ERR_STREAM_CLOSED", "subprocess stdin is not a pipe or is closed", .{});
    if (pipe.close_requested) return js.throwError(ctx, "ERR_STREAM_CLOSED", "subprocess stdin is closed", .{});
    if (pipe.busy) return js.throwType(ctx, "a write is already in progress", .{});
    const data = js.toBytesOwned(ctx, rt.gpa, js.arg(argc, argv, 1)) catch return js.exception;
    const req = rt.gpa.create(WriteReq) catch {
        rt.gpa.free(data);
        return js.exception;
    };
    req.* = .{ .file = file, .child = child, .data = data };
    pipe.busy = true;
    pipe.active_op = &req.op;
    const promise = rt.promiseFor(&req.op);
    rt.submit(&req.op);
    return promise;
}

/// childClosePipe(id, 0 | 1 | 2) — closes stdin, stdout or stderr. Closing an
/// output pipe the script no longer reads lets the child see EPIPE instead of
/// blocking on a full pipe. In-flight I/O is canceled before the pipe closes.
fn childClosePipe(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const child = lookup(ctx, js.arg(argc, argv, 0)) orelse return js.undefined_value;
    const which = js.toInt(ctx, js.arg(argc, argv, 1), -1);
    if (which < 0 or which > 2) return js.throwType(ctx, "invalid pipe {d}", .{which});
    child.pipes[@intCast(which)].close(rt);
    release(rt, child);
    return js.undefined_value;
}

// ---------------------------------------------------------------- wait / kill

const WaitReq = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    child: *Child,
    term: ?std.process.Child.Term = null,
    err: ?anyerror = null,

    fn run(op: *Runtime.Op, rt: *Runtime) void {
        const self: *WaitReq = @alignCast(@fieldParentPtr("op", op));
        self.term = self.child.process.wait(rt.io) catch |err| blk: {
            self.err = err;
            break :blk null;
        };
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *WaitReq = @alignCast(@fieldParentPtr("op", op));
        defer rt.gpa.destroy(self);
        const ctx = rt.ctx;
        const child = self.child;
        child.exited = true;
        defer release(rt, child);
        if (self.err) |err| return rt.settle(op, false, js.errorFromZig(ctx, err, "wait"));
        const obj = c.JS_NewObject(ctx);
        switch (self.term.?) {
            .exited => |code| {
                js.set(ctx, obj, "code", js.int(ctx, code));
                js.set(ctx, obj, "signal", js.null_value);
            },
            .signal, .stopped => |sig| {
                js.set(ctx, obj, "code", js.null_value);
                var buf: [32]u8 = undefined;
                const name = std.fmt.bufPrint(&buf, "SIG{s}", .{@tagName(sig)}) catch "SIGUNKNOWN";
                js.set(ctx, obj, "signal", js.string(ctx, name));
            },
            .unknown => |code| {
                js.set(ctx, obj, "code", js.int(ctx, code));
                js.set(ctx, obj, "signal", js.null_value);
            },
        }
        rt.settle(op, true, obj);
    }
};

/// childWait(id) → Promise<{ code, signal }>. Call once per child.
fn childWait(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const child = lookup(ctx, js.arg(argc, argv, 0)) orelse return js.throwType(ctx, "unknown subprocess", .{});
    if (child.waiting) return js.throwType(ctx, "subprocess is already being awaited", .{});
    child.waiting = true;
    const req = rt.gpa.create(WaitReq) catch return js.exception;
    req.* = .{ .child = child };
    const promise = rt.promiseFor(&req.op);
    rt.submit(&req.op);
    return promise;
}

/// childKill(id, signalName = "SIGTERM")
fn childKill(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const child = lookup(ctx, js.arg(argc, argv, 0)) orelse return js.false_value;
    if (child.exited) return js.false_value;
    if (builtin.os.tag == .windows) {
        const handle = child.process.id orelse return js.false_value;
        _ = std.os.windows.ntdll.NtTerminateProcess(handle, @fromBackingInt(@intCast(1)));
        return js.true_value;
    } else {
        var sig: std.posix.SIG = .TERM;
        const sig_value = js.arg(argc, argv, 1);
        if (js.isString(sig_value)) {
            const s = js.toStr(ctx, sig_value) orelse return js.exception;
            defer s.deinit();
            var name = s.slice();
            if (std.mem.startsWith(u8, name, "SIG")) name = name[3..];
            sig = std.meta.stringToEnum(std.posix.SIG, name) orelse return js.throwType(ctx, "unknown signal {s}", .{s.slice()});
        }
        std.posix.kill(@intCast(child.pid), sig) catch return js.false_value;
        return js.true_value;
    }
}
