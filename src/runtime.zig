//! The runtime owns the QuickJS context, the event loop, timers, and the
//! completion queue for work that runs on background threads.
//!
//! Model: JavaScript only ever runs on the main thread. Blocking work (file
//! system, sockets, child processes, stdin) is wrapped in an `Op`, executed on
//! an `std.Io` worker, and its result is handed back to the main thread where
//! the op settles its promise.
const std = @import("std");
const js = @import("js.zig");
const c = js.c;
const modules = @import("modules.zig");
const natives = @import("natives.zig");

const Runtime = @This();

gpa: std.mem.Allocator,
io: std.Io,
rt: *c.JSRuntime,
ctx: *js.Context,
environ: *std.process.Environ.Map,
args: []const []const u8,
exec_path: []const u8,
cwd: []const u8,
main_path: ?[]const u8 = null,
data_view_accessors: js.DataViewAccessors = .{},

/// Ops started but not yet completed on the main thread.
pending: usize = 0,
/// Handles that keep the loop alive without an op in flight.
refs: usize = 0,
mutex: std.Io.Mutex = .init,
cond: std.Io.Condition = .init,
completed: std.ArrayList(*Op) = .empty,

timers: std.ArrayList(Timer) = .empty,
next_timer_id: u32 = 1,

rejections: std.ArrayList(Rejection) = .empty,
exit_code: u8 = 0,
exiting: bool = false,

/// Per-module-kind state owned by native subsystems.
handles: natives.Handles = .{},

pub const Op = struct {
    /// Runs on a worker thread. Must not touch the JS context.
    run: *const fn (*Op, *Runtime) void,
    /// Runs on the main thread. Settles the promise and frees the op.
    complete: *const fn (*Op, *Runtime) void,
    resolve: js.Value = js.undefined_value,
    reject: js.Value = js.undefined_value,
    /// Set when a JS caller no longer wants the result (e.g. aborted fetch).
    canceled: std.atomic.Value(bool) = .init(false),
    worker: ?std.Io.Future(void) = null,
};

const Timer = struct {
    id: u32,
    deadline: i96,
    interval_ns: ?i96,
    callback: js.Value,
    referenced: bool = true,
};

const Rejection = struct {
    promise: js.Value,
    reason: js.Value,
};

pub fn from(ctx: ?*js.Context) *Runtime {
    return @ptrCast(@alignCast(c.JS_GetContextOpaque(ctx)));
}

pub const InitOptions = struct {
    gpa: std.mem.Allocator,
    io: std.Io,
    environ: *std.process.Environ.Map,
    args: []const []const u8,
};

pub fn create(options: InitOptions) !*Runtime {
    const self = try options.gpa.create(Runtime);
    const rt = c.JS_NewRuntime() orelse return error.OutOfMemory;
    const ctx = c.JS_NewContext(rt) orelse return error.OutOfMemory;
    self.* = .{
        .gpa = options.gpa,
        .io = options.io,
        .rt = rt,
        .ctx = ctx,
        .environ = options.environ,
        .args = options.args,
        .exec_path = std.process.executablePathAlloc(options.io, options.gpa) catch "cottontail",
        .cwd = std.process.currentPathAlloc(options.io, options.gpa) catch ".",
    };
    c.JS_SetContextOpaque(ctx, self);
    c.JS_SetRuntimeOpaque(rt, self);
    self.data_view_accessors = try js.DataViewAccessors.capture(ctx);
    c.JS_SetMaxStackSize(rt, 4 * 1024 * 1024);
    c.JS_SetHostPromiseRejectionTracker(rt, trackRejection, self);
    modules.install(self);
    return self;
}

// ---------------------------------------------------------------- promises

/// Creates a promise whose resolving functions are stored on `op`.
pub fn promiseFor(self: *Runtime, op: *Op) js.Value {
    var funcs: [2]js.Value = undefined;
    const promise = c.JS_NewPromiseCapability(self.ctx, &funcs);
    op.resolve = funcs[0];
    op.reject = funcs[1];
    return promise;
}

/// Settles `op`'s promise. Takes ownership of `value`.
pub fn settle(self: *Runtime, op: *Op, ok: bool, value: js.Value) void {
    const func = if (ok) op.resolve else op.reject;
    var arg = [_]js.Value{value};
    const ret = c.JS_Call(self.ctx, func, js.undefined_value, 1, &arg);
    js.free(self.ctx, ret);
    js.free(self.ctx, value);
    js.free(self.ctx, op.resolve);
    js.free(self.ctx, op.reject);
    op.resolve = js.undefined_value;
    op.reject = js.undefined_value;
}

// ---------------------------------------------------------------- ops

/// Schedules `op.run` on a worker. The caller must have created the promise.
pub fn submit(self: *Runtime, op: *Op) void {
    self.pending += 1;
    op.worker = std.Io.concurrent(self.io, runOp, .{ self, op }) catch {
        // Blocking inline would prevent timers and cancellation from running.
        // This CLI owns one workflow; fail it explicitly if scheduling fails.
        self.pending -= 1;
        const err = js.makeError(self.ctx, "ConcurrencyUnavailable", "Unable to start an I/O worker");
        defer js.free(self.ctx, err);
        self.reportError("Runtime: ", err);
        return;
    };
}

/// Called on the JS thread. Completion remains queued until the next loop turn.
pub fn cancel(self: *Runtime, op: *Op) void {
    op.canceled.store(true, .release);
    if (op.worker) |*worker| worker.cancel(self.io);
}

fn runOp(self: *Runtime, op: *Op) void {
    op.run(op, self);
    self.mutex.lockUncancelable(self.io);
    defer self.mutex.unlock(self.io);
    self.completed.append(self.gpa, op) catch @panic("out of memory");
    self.cond.signal(self.io);
}

// ---------------------------------------------------------------- timers

pub fn now(self: *Runtime) i96 {
    return std.Io.Clock.awake.now(self.io).nanoseconds;
}

pub fn addTimer(self: *Runtime, callback: js.Value, delay_ms: f64, repeat: bool) !u32 {
    const ms: f64 = if (std.math.isNan(delay_ms) or delay_ms < 1) 1 else @min(delay_ms, 2147483647);
    const delay: i96 = @intFromFloat(ms * std.time.ns_per_ms);
    const id = self.next_timer_id;
    self.next_timer_id +%= 1;
    if (self.next_timer_id == 0) self.next_timer_id = 1;
    try self.timers.append(self.gpa, .{
        .id = id,
        .deadline = self.now() + delay,
        .interval_ns = if (repeat) delay else null,
        .callback = js.dup(self.ctx, callback),
    });
    return id;
}

pub fn clearTimer(self: *Runtime, id: u32) void {
    for (self.timers.items, 0..) |t, i| {
        if (t.id == id) {
            js.free(self.ctx, t.callback);
            _ = self.timers.orderedRemove(i);
            return;
        }
    }
}

pub fn unrefTimer(self: *Runtime, id: u32) void {
    for (self.timers.items) |*timer| {
        if (timer.id == id) {
            timer.referenced = false;
            return;
        }
    }
}

fn hasReferencedTimer(self: *Runtime) bool {
    for (self.timers.items) |timer| if (timer.referenced) return true;
    return false;
}

fn nextTimerIndex(self: *Runtime) ?usize {
    var best: ?usize = null;
    for (self.timers.items, 0..) |t, i| {
        if (best == null or t.deadline < self.timers.items[best.?].deadline) best = i;
    }
    return best;
}

/// Runs every timer that is due. Returns true if any ran.
fn fireTimers(self: *Runtime) bool {
    var fired = false;
    const current = self.now();
    while (!self.exiting) {
        const index = self.nextTimerIndex() orelse break;
        const timer = self.timers.items[index];
        if (timer.deadline > current) break;
        const callback = timer.callback;
        if (timer.interval_ns) |interval| {
            self.timers.items[index].deadline = current + interval;
            const keep = js.dup(self.ctx, callback);
            self.call(keep);
            js.free(self.ctx, keep);
        } else {
            _ = self.timers.orderedRemove(index);
            self.call(callback);
            js.free(self.ctx, callback);
        }
        fired = true;
        self.drainJobs();
    }
    return fired;
}

fn call(self: *Runtime, func: js.Value) void {
    const ret = c.JS_Call(self.ctx, func, js.undefined_value, 0, null);
    if (js.isException(ret)) self.reportException() else js.free(self.ctx, ret);
}

// ---------------------------------------------------------------- errors

pub fn reportException(self: *Runtime) void {
    const err = c.JS_GetException(self.ctx);
    defer js.free(self.ctx, err);
    self.reportError("Uncaught ", err);
}

pub fn reportError(self: *Runtime, prefix: []const u8, err: js.Value) void {
    const text = js.describeException(self.ctx, self.gpa, err) catch return;
    defer self.gpa.free(text);
    var buf: [256]u8 = undefined;
    var w = std.Io.File.stderr().writerStreaming(self.io, &buf);
    w.interface.print("{s}{s}\n", .{ if (c.JS_IsError(err)) prefix else "", text }) catch {};
    w.interface.flush() catch {};
    self.exit_code = 1;
    self.exiting = true;
}

fn trackRejection(ctx: ?*js.Context, promise: js.Value, reason: js.Value, is_handled: bool, @"opaque": ?*anyopaque) callconv(.c) void {
    const self: *Runtime = @ptrCast(@alignCast(@"opaque"));
    const context = ctx.?;
    if (!is_handled) {
        self.rejections.append(self.gpa, .{
            .promise = js.dup(context, promise),
            .reason = js.dup(context, reason),
        }) catch {};
        return;
    }
    for (self.rejections.items, 0..) |r, i| {
        if (r.promise.u.ptr == promise.u.ptr) {
            js.free(context, r.promise);
            js.free(context, r.reason);
            _ = self.rejections.swapRemove(i);
            return;
        }
    }
}

fn checkRejections(self: *Runtime) void {
    if (self.rejections.items.len == 0) return;
    const r = self.rejections.items[0];
    self.reportError("Uncaught (in promise) ", r.reason);
    for (self.rejections.items) |item| {
        js.free(self.ctx, item.promise);
        js.free(self.ctx, item.reason);
    }
    self.rejections.clearRetainingCapacity();
}

// ---------------------------------------------------------------- loop

pub fn drainJobs(self: *Runtime) void {
    while (!self.exiting) {
        var job_ctx: ?*js.Context = null;
        const r = c.JS_ExecutePendingJob(self.rt, &job_ctx);
        if (r == 0) break;
        if (r < 0) self.reportException();
    }
}

/// Runs until there are no timers, ops or refs left, or until exit.
pub fn runLoop(self: *Runtime) void {
    while (true) {
        self.drainJobs();
        self.checkRejections();
        if (self.exiting) return;
        if (self.pending == 0 and self.refs == 0 and !self.hasReferencedTimer()) return;
        if (self.fireTimers()) continue;

        self.mutex.lockUncancelable(self.io);
        if (self.completed.items.len == 0) {
            if (self.pending == 0 and !self.hasReferencedTimer() and self.refs == 0) {
                self.mutex.unlock(self.io);
                return;
            }
            const timeout: std.Io.Timeout = if (self.nextTimerIndex()) |i| .{ .deadline = .{
                .raw = .{ .nanoseconds = self.timers.items[i].deadline },
                .clock = .awake,
            } } else .none;
            self.cond.waitTimeout(self.io, &self.mutex, timeout) catch {};
        }
        var batch = self.completed;
        self.completed = .empty;
        self.mutex.unlock(self.io);
        defer batch.deinit(self.gpa);

        for (batch.items) |op| {
            self.pending -= 1;
            if (op.worker) |*worker| worker.await(self.io);
            if (self.exiting) continue;
            op.complete(op, self);
            self.drainJobs();
        }
    }
}

// ---------------------------------------------------------------- entry

/// Evaluates the bootstrap module that installs globals.
pub fn bootstrap(self: *Runtime) !void {
    const promise = modules.evalBuiltin(self, "cottontail:bootstrap") catch {
        self.reportException();
        return error.BootstrapFailed;
    };
    defer js.free(self.ctx, promise);
    self.drainJobs();
    if (c.JS_PromiseState(self.ctx, promise) == c.JS_PROMISE_REJECTED) {
        const reason = c.JS_PromiseResult(self.ctx, promise);
        defer js.free(self.ctx, reason);
        self.reportError("Bootstrap failed: ", reason);
        return error.BootstrapFailed;
    }
}

pub fn runMain(self: *Runtime, path: []const u8) void {
    const promise = modules.evalFile(self, path) catch {
        self.reportException();
        return;
    };
    self.finishModule(promise);
}

pub fn runSource(self: *Runtime, source: [:0]const u8) void {
    const promise = modules.evalSource(self, "<eval>", source) catch {
        self.reportException();
        return;
    };
    self.finishModule(promise);
}

fn finishModule(self: *Runtime, promise: js.Value) void {
    defer js.free(self.ctx, promise);
    self.runLoop();
    if (!self.exiting and c.JS_PromiseState(self.ctx, promise) == c.JS_PROMISE_PENDING) {
        const err = js.makeError(self.ctx, "UnsettledTopLevelAwait", "Module evaluation is pending with no active work");
        defer js.free(self.ctx, err);
        self.reportError("Uncaught ", err);
    }
}
