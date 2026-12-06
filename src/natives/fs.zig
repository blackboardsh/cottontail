//! File system natives. Every operation has a synchronous form
//! (`fsSync(kind, ...)`) and an asynchronous form (`fsAsync(kind, ...)`) that
//! runs the same code on a worker thread.
const std = @import("std");
const builtin = @import("builtin");
const js = @import("../js.zig");
const c = js.c;
const Runtime = @import("../runtime.zig");

pub const functions = .{
    .{ "fsSync", fsSync, 4 },
    .{ "fsAsync", fsAsync, 4 },
};

const Kind = enum {
    readFile,
    readText,
    writeFile,
    appendFile,
    mkdir,
    readDir,
    stat,
    lstat,
    exists,
    remove,
    rename,
    copyFile,
    realPath,
    chmod,
    makeTempDir,
};

const Entry = struct { name: []u8, kind: std.Io.File.Kind };

const Output = union(enum) {
    none,
    bytes: []u8,
    text: []u8,
    entries: []Entry,
    stat: std.Io.File.Stat,
    boolean: bool,
};

const Request = struct {
    op: Runtime.Op = .{ .run = run, .complete = complete },
    gpa: std.mem.Allocator,
    kind: Kind,
    path: []u8,
    path2: []u8 = &.{},
    data: []u8 = &.{},
    recursive: bool = false,
    mode: ?u32 = null,
    output: Output = .none,
    err: ?anyerror = null,

    fn deinit(self: *Request) void {
        self.gpa.free(self.path);
        self.gpa.free(self.path2);
        self.gpa.free(self.data);
        switch (self.output) {
            .bytes, .text => |b| self.gpa.free(b),
            .entries => |list| {
                for (list) |e| self.gpa.free(e.name);
                self.gpa.free(list);
            },
            else => {},
        }
    }

    fn run(op: *Runtime.Op, rt: *Runtime) void {
        const self: *Request = @alignCast(@fieldParentPtr("op", op));
        self.execute(rt.io, rt.environ) catch |err| {
            self.err = err;
        };
    }

    fn complete(op: *Runtime.Op, rt: *Runtime) void {
        const self: *Request = @alignCast(@fieldParentPtr("op", op));
        defer {
            self.deinit();
            rt.gpa.destroy(self);
        }
        const value = self.toValue(rt.ctx);
        if (self.err) |_| rt.settle(op, false, value) else rt.settle(op, true, value);
    }

    fn execute(self: *Request, io: std.Io, environ: *std.process.Environ.Map) !void {
        const cwd = std.Io.Dir.cwd();
        const a = self.gpa;
        switch (self.kind) {
            .readFile, .readText => {
                const data = try cwd.readFileAlloc(io, self.path, a, .unlimited);
                self.output = if (self.kind == .readFile) .{ .bytes = data } else .{ .text = data };
            },
            .writeFile => {
                var flags: std.Io.Dir.CreateFileOptions = .{};
                if (self.mode) |m| if (builtin.os.tag != .windows) {
                    flags.permissions = .fromMode(@intCast(m));
                };
                try cwd.writeFile(io, .{ .sub_path = self.path, .data = self.data, .flags = flags });
            },
            .appendFile => {
                try appendFile(io, self.path, self.data);
            },
            .mkdir => {
                if (self.recursive) try cwd.createDirPath(io, self.path) else try cwd.createDir(io, self.path, .default_dir);
            },
            .readDir => {
                var dir = try cwd.openDir(io, self.path, .{ .iterate = true });
                defer dir.close(io);
                var list: std.ArrayList(Entry) = .empty;
                errdefer {
                    for (list.items) |e| a.free(e.name);
                    list.deinit(a);
                }
                var it = dir.iterate();
                while (try it.next(io)) |entry| {
                    try list.append(a, .{ .name = try a.dupe(u8, entry.name), .kind = entry.kind });
                }
                self.output = .{ .entries = try list.toOwnedSlice(a) };
            },
            .stat, .lstat => {
                self.output = .{ .stat = try cwd.statFile(io, self.path, .{ .follow_symlinks = self.kind == .stat }) };
            },
            .exists => {
                _ = cwd.statFile(io, self.path, .{}) catch |err| switch (err) {
                    error.FileNotFound, error.NotDir => {
                        self.output = .{ .boolean = false };
                        return;
                    },
                    else => return err,
                };
                self.output = .{ .boolean = true };
            },
            .remove => {
                if (self.recursive) {
                    try cwd.deleteTree(io, self.path);
                } else {
                    cwd.deleteFile(io, self.path) catch |err| switch (err) {
                        error.IsDir => try cwd.deleteDir(io, self.path),
                        else => return err,
                    };
                }
            },
            .rename => try cwd.rename(self.path, cwd, self.path2, io),
            .copyFile => try cwd.copyFile(self.path, cwd, self.path2, io, .{}),
            .realPath => {
                const p = try cwd.realPathFileAlloc(io, self.path, a);
                defer a.free(p);
                self.output = .{ .text = try a.dupe(u8, p) };
            },
            .chmod => {
                if (builtin.os.tag == .windows) return;
                try cwd.setFilePermissions(io, self.path, .fromMode(@intCast(self.mode orelse 0o644)), .{});
            },
            .makeTempDir => {
                const base = environ.get("TMPDIR") orelse environ.get("TEMP") orelse environ.get("TMP") orelse
                    (if (builtin.os.tag == .windows) "C:\\Windows\\Temp" else "/tmp");
                var random: [8]u8 = undefined;
                io.random(&random);
                const hex = std.fmt.bytesToHex(random, .lower);
                const name = try std.mem.concat(a, u8, &.{ self.path, &hex });
                defer a.free(name);
                const full = try std.fs.path.join(a, &.{ base, name });
                errdefer a.free(full);
                try cwd.createDir(io, full, if (builtin.os.tag == .windows) .default_dir else .fromMode(0o700));
                self.output = .{ .text = full };
            },
        }
    }

    fn toValue(self: *Request, ctx: *js.Context) js.Value {
        if (self.err) |err| return js.errorFromZig(ctx, err, self.path);
        return switch (self.output) {
            .none => js.undefined_value,
            .bytes => |b| js.bytes(ctx, b),
            .text => |t| js.string(ctx, t),
            .boolean => |b| js.boolean(b),
            .entries => |list| blk: {
                const arr = c.JS_NewArray(ctx);
                for (list, 0..) |e, i| {
                    const obj = c.JS_NewObject(ctx);
                    js.set(ctx, obj, "name", js.string(ctx, e.name));
                    js.set(ctx, obj, "type", js.string(ctx, kindName(e.kind)));
                    js.setIndex(ctx, arr, @intCast(i), obj);
                }
                break :blk arr;
            },
            .stat => |st| statValue(ctx, st),
        };
    }
};

/// Each write selects EOF in the kernel, so separate workers and processes
/// cannot overwrite one another between observing the length and writing.
fn appendFile(io: std.Io, path: []const u8, data: []const u8) !void {
    if (builtin.os.tag != .windows) {
        const fd = try std.posix.openat(std.posix.AT.FDCWD, path, .{
            .ACCMODE = .WRONLY,
            .CREAT = true,
            .APPEND = true,
            .CLOEXEC = true,
        }, 0o666);
        const file: std.Io.File = .{ .handle = fd, .flags = .{ .nonblocking = false } };
        defer file.close(io);
        try file.writeStreamingAll(io, data);
    } else {
        // Io.createFile opens a synchronous Windows handle. A byte offset of
        // FILE_WRITE_TO_END_OF_FILE (-1) requests an atomic append per write.
        const file = try std.Io.Dir.cwd().createFile(io, path, .{ .truncate = false });
        defer file.close(io);
        const windows = std.os.windows;
        const end_of_file: windows.LARGE_INTEGER = -1;
        var remaining = data;
        while (remaining.len != 0) {
            try io.checkCancel();
            var iosb: windows.IO_STATUS_BLOCK = undefined;
            const count: u32 = @intCast(@min(remaining.len, std.math.maxInt(u32)));
            switch (windows.ntdll.NtWriteFile(file.handle, null, null, null, &iosb, remaining.ptr, count, &end_of_file, null)) {
                .SUCCESS => {},
                .CANCELLED => return error.Canceled,
                .INVALID_USER_BUFFER, .NO_MEMORY, .QUOTA_EXCEEDED, .WORKING_SET_QUOTA => return error.SystemResources,
                .DISK_FULL => return error.NoSpaceLeft,
                .FILE_LOCK_CONFLICT => return error.LockViolation,
                .ACCESS_DENIED => return error.AccessDenied,
                .INVALID_HANDLE => return error.NotOpenForWriting,
                .PIPE_BROKEN, .PIPE_CLOSING => return error.BrokenPipe,
                else => |status| return windows.unexpectedStatus(status),
            }
            if (iosb.Information == 0) return error.InputOutput;
            remaining = remaining[iosb.Information..];
        }
    }
}

fn kindName(kind: std.Io.File.Kind) []const u8 {
    return switch (kind) {
        .file => "file",
        .directory => "directory",
        .sym_link => "symlink",
        else => "other",
    };
}

fn ms(ts: std.Io.Timestamp) f64 {
    return @as(f64, @floatFromInt(ts.nanoseconds)) / std.time.ns_per_ms;
}

fn statValue(ctx: *js.Context, st: std.Io.File.Stat) js.Value {
    const obj = c.JS_NewObject(ctx);
    js.set(ctx, obj, "type", js.string(ctx, kindName(st.kind)));
    js.set(ctx, obj, "size", js.float(ctx, @floatFromInt(st.size)));
    js.set(ctx, obj, "mtimeMs", js.float(ctx, ms(st.mtime)));
    js.set(ctx, obj, "ctimeMs", js.float(ctx, ms(st.ctime)));
    js.set(ctx, obj, "atimeMs", if (st.atime) |t| js.float(ctx, ms(t)) else js.null_value);
    const mode: i64 = if (builtin.os.tag == .windows) 0 else @intCast(st.permissions.toMode());
    js.set(ctx, obj, "mode", js.int(ctx, mode));
    return obj;
}

/// (kind, path, arg, options) — options: { recursive, mode }
fn parse(ctx: *js.Context, argc: c_int, argv: [*c]js.Value) !*Request {
    const rt = Runtime.from(ctx);
    const a = rt.gpa;
    const kind_str = js.toStr(ctx, js.arg(argc, argv, 0)) orelse return error.JSException;
    defer kind_str.deinit();
    const kind = std.meta.stringToEnum(Kind, kind_str.slice()) orelse return error.UnknownOperation;

    const req = try a.create(Request);
    errdefer a.destroy(req);
    req.* = .{ .gpa = a, .kind = kind, .path = try js.toOwned(ctx, a, js.arg(argc, argv, 1)) };
    errdefer a.free(req.path);

    const extra = js.arg(argc, argv, 2);
    switch (kind) {
        .writeFile, .appendFile => req.data = try js.toBytesOwned(ctx, a, extra),
        .rename, .copyFile => req.path2 = try js.toOwned(ctx, a, extra),
        else => {},
    }
    const options = js.arg(argc, argv, 3);
    if (js.isObject(options)) {
        const recursive = js.get(ctx, options, "recursive");
        defer js.free(ctx, recursive);
        req.recursive = js.toBool(ctx, recursive);
        const mode = js.get(ctx, options, "mode");
        defer js.free(ctx, mode);
        if (!js.isNullish(mode)) req.mode = @intCast(js.toInt(ctx, mode, 0o644) & 0o7777);
    }
    return req;
}

fn fsSync(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const req = parse(ctx, argc, argv) catch |err| return if (err == error.JSException) js.exception else js.throwZig(ctx, err, "");
    defer {
        req.deinit();
        rt.gpa.destroy(req);
    }
    req.execute(rt.io, rt.environ) catch |err| {
        req.err = err;
    };
    const value = req.toValue(ctx);
    if (req.err != null) return c.JS_Throw(ctx, value);
    return value;
}

fn fsAsync(ctx_: ?*js.Context, _: js.Value, argc: c_int, argv: [*c]js.Value) callconv(.c) js.Value {
    const ctx = ctx_.?;
    const rt = Runtime.from(ctx);
    const req = parse(ctx, argc, argv) catch |err| return if (err == error.JSException) js.exception else js.throwZig(ctx, err, "");
    const promise = rt.promiseFor(&req.op);
    rt.submit(&req.op);
    return promise;
}
