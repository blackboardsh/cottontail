//! ES module resolution and loading.
//!
//! Specifiers:
//!   cottontail:<name>   built-in modules embedded in the binary
//!   ./x, ../x, /abs     files (extensions .js .mjs .json, index.js)
//!   file:///abs         files
//!   pkg, @scope/pkg     ESM packages in node_modules ("exports", "module", "main")
const std = @import("std");
const builtin = @import("builtin");
const js = @import("js.zig");
const c = js.c;
const Runtime = @import("runtime.zig");
const natives = @import("natives.zig");

const Builtin = struct { name: []const u8, source: [:0]const u8, public: bool };

/// Embedded JavaScript. Names starting with "cottontail:_" are internal and
/// can only be imported from other built-in modules.
const builtins = [_]Builtin{
    .{ .name = "cottontail:bootstrap", .source = @embedFile("js/bootstrap.js"), .public = false },
    .{ .name = "cottontail:_inspect", .source = @embedFile("js/inspect.js"), .public = false },
    .{ .name = "cottontail:_events", .source = @embedFile("js/events.js"), .public = false },
    .{ .name = "cottontail:_encoding", .source = @embedFile("js/encoding.js"), .public = false },
    .{ .name = "cottontail:_url", .source = @embedFile("js/url.js"), .public = false },
    .{ .name = "cottontail:_streams", .source = @embedFile("js/streams.js"), .public = false },
    .{ .name = "cottontail:_fetch", .source = @embedFile("js/fetch.js"), .public = false },
    .{ .name = "cottontail:_crypto", .source = @embedFile("js/crypto.js"), .public = false },
    .{ .name = "cottontail:_intl", .source = @embedFile("js/intl.js"), .public = false },
    .{ .name = "cottontail:process", .source = @embedFile("js/process.js"), .public = true },
    .{ .name = "cottontail:fs", .source = @embedFile("js/fs.js"), .public = true },
    .{ .name = "cottontail:path", .source = @embedFile("js/path.js"), .public = true },
    .{ .name = "cottontail:module", .source = @embedFile("js/module.js"), .public = true },
    .{ .name = "cottontail:net", .source = @embedFile("js/net.js"), .public = true },
    .{ .name = "cottontail:_websocket", .source = @embedFile("js/websocket.js"), .public = false },
};

const internal_module = "cottontail:internal";

fn findBuiltin(name: []const u8) ?Builtin {
    for (builtins) |b| if (std.mem.eql(u8, b.name, name)) return b;
    return null;
}

pub fn install(self: *Runtime) void {
    c.JS_SetModuleLoaderFunc(self.rt, normalize, load, self);
}

// ---------------------------------------------------------------- evaluation

fn compileModule(self: *Runtime, name: [:0]const u8, source: [:0]const u8) !js.Value {
    const func = c.JS_Eval(self.ctx, source.ptr, source.len, name.ptr, c.JS_EVAL_TYPE_MODULE | c.JS_EVAL_FLAG_COMPILE_ONLY);
    if (js.isException(func)) return error.JSException;
    return func;
}

fn setImportMeta(self: *Runtime, func: js.Value, path: []const u8, is_main: bool) void {
    const meta = c.JS_GetImportMeta(self.ctx, js.modulePtr(func));
    defer js.free(self.ctx, meta);
    var buf: [std.fs.max_path_bytes + 16]u8 = undefined;
    const url = if (std.fs.path.isAbsolute(path)) std.fmt.bufPrint(&buf, "file://{s}", .{path}) catch path else path;
    js.set(self.ctx, meta, "url", js.string(self.ctx, url));
    js.set(self.ctx, meta, "filename", js.string(self.ctx, path));
    js.set(self.ctx, meta, "dirname", js.string(self.ctx, std.fs.path.dirname(path) orelse "/"));
    js.set(self.ctx, meta, "main", js.boolean(is_main));
}

/// Evaluates a module and returns its evaluation promise.
fn evaluate(self: *Runtime, func: js.Value) !js.Value {
    const result = c.JS_EvalFunction(self.ctx, func);
    if (js.isException(result)) return error.JSException;
    return result;
}

pub fn evalBuiltin(self: *Runtime, name: []const u8) !js.Value {
    const b = findBuiltin(name) orelse return error.NotFound;
    const name_z = try self.gpa.dupeSentinel(u8, b.name, 0);
    defer self.gpa.free(name_z);
    return evaluate(self, try compileModule(self, name_z, b.source));
}

pub fn evalFile(self: *Runtime, path: []const u8) !js.Value {
    const resolved = resolveFile(self, path) catch {
        _ = js.throwError(self.ctx, "ERR_MODULE_NOT_FOUND", "Cannot find module '{s}'", .{path});
        return error.JSException;
    };
    defer self.gpa.free(resolved);
    const source = readSource(self, resolved) catch |err| {
        _ = js.throwZig(self.ctx, err, resolved);
        return error.JSException;
    };
    defer self.gpa.free(source);
    const name_z = try self.gpa.dupeSentinel(u8, resolved, 0);
    defer self.gpa.free(name_z);
    const func = try compileModule(self, name_z, source);
    setImportMeta(self, func, resolved, true);
    self.main_path = try self.gpa.dupe(u8, resolved);
    return evaluate(self, func);
}

/// Evaluates in-memory module source under a virtual `name` (e.g.
/// "workflow:123"). Returns the evaluation promise and the namespace.
pub fn evalVirtual(self: *Runtime, name: [:0]const u8, source: [:0]const u8) !struct { promise: js.Value, namespace: js.Value } {
    const func = try compileModule(self, name, source);
    const m = js.modulePtr(func);
    setImportMeta(self, func, name, false);
    const promise = try evaluate(self, func);
    const namespace = c.JS_GetModuleNamespace(self.ctx, m);
    return .{ .promise = promise, .namespace = namespace };
}

pub fn evalSource(self: *Runtime, name: [:0]const u8, source: [:0]const u8) !js.Value {
    const func = try compileModule(self, name, source);
    const path = try std.fs.path.join(self.gpa, &.{ self.cwd, "<eval>" });
    defer self.gpa.free(path);
    setImportMeta(self, func, path, true);
    return evaluate(self, func);
}

// ---------------------------------------------------------------- loader hooks

fn jsDupeZ(ctx: *js.Context, s: []const u8) ?[*:0]u8 {
    const raw: ?[*]u8 = @ptrCast(c.js_malloc(ctx, s.len + 1));
    const ptr = raw orelse return null;
    @memcpy(ptr[0..s.len], s);
    ptr[s.len] = 0;
    return @ptrCast(ptr);
}

fn normalize(ctx: ?*js.Context, base_c: [*c]const u8, name_c: [*c]const u8, @"opaque": ?*anyopaque) callconv(.c) [*c]u8 {
    const self: *Runtime = @ptrCast(@alignCast(@"opaque"));
    const context = ctx.?;
    const base = std.mem.span(base_c);
    const name = std.mem.span(name_c);
    const resolved = resolve(self, base, name) catch |err| {
        switch (err) {
            error.Internal => _ = js.throwError(context, "ERR_MODULE_NOT_FOUND", "'{s}' is internal to cottontail", .{name}),
            error.VirtualRelative => _ = js.throwError(context, "ERR_MODULE_NOT_FOUND", "Cannot import '{s}' from in-memory module {s}: relative imports need a file location", .{ name, base }),
            error.NodeBuiltin => _ = js.throwError(context, "ERR_MODULE_NOT_FOUND", "Cannot import '{s}': cottontail does not provide Node.js built-in modules (see cottontail:fs, cottontail:process, cottontail:path)", .{name}),
            else => _ = js.throwError(context, "ERR_MODULE_NOT_FOUND", "Cannot find module '{s}' imported from {s}", .{ name, base }),
        }
        return null;
    };
    defer self.gpa.free(resolved);
    return jsDupeZ(context, resolved);
}

fn load(ctx: ?*js.Context, name_c: [*c]const u8, @"opaque": ?*anyopaque) callconv(.c) ?*c.JSModuleDef {
    const self: *Runtime = @ptrCast(@alignCast(@"opaque"));
    const context = ctx.?;
    const name = std.mem.span(name_c);

    if (std.mem.eql(u8, name, internal_module)) {
        const m = c.JS_NewCModule(context, internal_module, initInternal) orelse return null;
        _ = c.JS_AddModuleExport(context, m, "native");
        return m;
    }
    if (findBuiltin(name)) |b| {
        const func = compileModule(self, std.mem.span(name_c), b.source) catch return null;
        defer js.free(context, func);
        return js.modulePtr(func);
    }

    const source = readSource(self, name) catch |err| {
        _ = js.throwZig(context, err, name);
        return null;
    };
    defer self.gpa.free(source);
    const func = compileModule(self, std.mem.span(name_c), source) catch return null;
    defer js.free(context, func);
    setImportMeta(self, func, name, false);
    return js.modulePtr(func);
}

fn initInternal(ctx: ?*js.Context, m: ?*c.JSModuleDef) callconv(.c) c_int {
    const context = ctx.?;
    return c.JS_SetModuleExport(context, m, "native", natives.create(context));
}

/// Reads a module source. JSON files become `export default <json>`.
fn readSource(self: *Runtime, path: []const u8) ![:0]u8 {
    const ext = std.fs.path.extension(path);
    if (std.mem.eql(u8, ext, ".ts") or std.mem.eql(u8, ext, ".mts") or std.mem.eql(u8, ext, ".tsx")) {
        return error.TypeScriptNotSupported;
    }
    const data = try std.Io.Dir.cwd().readFileAlloc(self.io, path, self.gpa, .limited(256 * 1024 * 1024));
    defer self.gpa.free(data);
    if (std.mem.eql(u8, ext, ".json")) {
        return std.fmt.allocPrintSentinel(self.gpa, "export default {s}\n;", .{data}, 0);
    }
    return self.gpa.dupeSentinel(u8, data, 0);
}

// ---------------------------------------------------------------- resolution

const ResolveError = error{ Internal, NodeBuiltin, NotFound, VirtualRelative, OutOfMemory };

fn isBuiltinBase(base: []const u8) bool {
    return std.mem.startsWith(u8, base, "cottontail:");
}

pub fn resolve(self: *Runtime, base: []const u8, spec: []const u8) ResolveError![]u8 {
    const a = self.gpa;
    if (std.mem.startsWith(u8, spec, "cottontail:")) {
        if (std.mem.eql(u8, spec, internal_module)) {
            if (!isBuiltinBase(base)) return error.Internal;
            return a.dupe(u8, spec);
        }
        const b = findBuiltin(spec) orelse return error.NotFound;
        if (!b.public and !isBuiltinBase(base)) return error.Internal;
        return a.dupe(u8, spec);
    }
    if (std.mem.startsWith(u8, spec, "node:") or isNodeBuiltinName(spec)) return error.NodeBuiltin;

    const base_dir = if (isBuiltinBase(base) or base.len == 0 or base[0] == '<')
        self.cwd
    else
        std.fs.path.dirname(base) orelse self.cwd;

    if (std.mem.startsWith(u8, spec, "file://")) {
        return resolveFile(self, spec["file://".len..]) catch error.NotFound;
    }
    if (std.fs.path.isAbsolute(spec)) return resolveFile(self, spec) catch error.NotFound;
    if (isRelative(spec)) {
        if (!(isBuiltinBase(base) or base.len == 0 or base[0] == '<' or std.fs.path.isAbsolute(base))) return error.VirtualRelative;
        const joined = try std.fs.path.resolveAlloc(a, &.{ base_dir, spec });
        defer a.free(joined);
        return resolveFile(self, joined) catch error.NotFound;
    }
    return resolvePackage(self, base_dir, spec) catch |err| switch (err) {
        error.OutOfMemory => error.OutOfMemory,
        else => error.NotFound,
    };
}

fn isRelative(spec: []const u8) bool {
    return std.mem.eql(u8, spec, ".") or std.mem.eql(u8, spec, "..") or
        std.mem.startsWith(u8, spec, "./") or std.mem.startsWith(u8, spec, "../") or
        (builtin.os.tag == .windows and (std.mem.startsWith(u8, spec, ".\\") or std.mem.startsWith(u8, spec, "..\\")));
}

fn isNodeBuiltinName(spec: []const u8) bool {
    const names = [_][]const u8{ "fs", "fs/promises", "path", "os", "child_process", "crypto", "http", "https", "net", "url", "util", "events", "stream", "buffer", "process", "readline", "zlib", "assert", "worker_threads", "tty", "dns" };
    for (names) |n| if (std.mem.eql(u8, spec, n)) return true;
    return false;
}

const FileKind = enum { file, directory, missing };

fn kindOf(self: *Runtime, path: []const u8) FileKind {
    const stat = std.Io.Dir.cwd().statFile(self.io, path, .{}) catch return .missing;
    return switch (stat.kind) {
        .directory => .directory,
        else => .file,
    };
}

/// Resolves `path` (absolute or cwd-relative) to an existing module file.
const LookupError = error{ NotFound, OutOfMemory };

pub fn resolveFile(self: *Runtime, path: []const u8) LookupError![]u8 {
    const a = self.gpa;
    const absolute = try std.fs.path.resolveAlloc(a, &.{ self.cwd, path });
    defer a.free(absolute);
    switch (kindOf(self, absolute)) {
        .file => return a.dupe(u8, absolute),
        .directory => {
            if (try resolvePackageDir(self, absolute, ".")) |p| return p;
        },
        .missing => {},
    }
    for ([_][]const u8{ ".js", ".mjs", ".json" }) |ext| {
        const candidate = try std.mem.concat(a, u8, &.{ absolute, ext });
        if (kindOf(self, candidate) == .file) return candidate;
        a.free(candidate);
    }
    return error.NotFound;
}

fn resolvePackage(self: *Runtime, start_dir: []const u8, spec: []const u8) ![]u8 {
    const a = self.gpa;
    // Split "pkg/sub" or "@scope/pkg/sub".
    var name_end: usize = std.mem.indexOfScalar(u8, spec, '/') orelse spec.len;
    if (spec[0] == '@' and name_end < spec.len) {
        name_end = if (std.mem.indexOfScalarPos(u8, spec, name_end + 1, '/')) |i| i else spec.len;
    }
    const name = spec[0..name_end];
    const subpath = if (name_end < spec.len)
        try std.mem.concat(a, u8, &.{ ".", spec[name_end..] })
    else
        try a.dupe(u8, ".");
    defer a.free(subpath);

    var dir: []const u8 = start_dir;
    while (true) {
        const pkg_dir = try std.fs.path.join(a, &.{ dir, "node_modules", name });
        defer a.free(pkg_dir);
        if (kindOf(self, pkg_dir) == .directory) {
            if (try resolvePackageDir(self, pkg_dir, subpath)) |p| return p;
            return error.NotFound;
        }
        dir = std.fs.path.dirname(dir) orelse break;
    }
    return error.NotFound;
}

/// Resolves `subpath` ("." or "./x") inside a package directory.
fn resolvePackageDir(self: *Runtime, pkg_dir: []const u8, subpath: []const u8) LookupError!?[]u8 {
    const a = self.gpa;
    const manifest_path = try std.fs.path.join(a, &.{ pkg_dir, "package.json" });
    defer a.free(manifest_path);
    const data = std.Io.Dir.cwd().readFileAlloc(self.io, manifest_path, a, .limited(4 * 1024 * 1024)) catch null;
    defer if (data) |d| a.free(d);

    if (data) |bytes| {
        var arena = std.heap.ArenaAllocator.init(a);
        defer arena.deinit();
        const parsed = std.json.parseFromSliceLeaky(std.json.Value, arena.allocator(), bytes, .{}) catch null;
        if (parsed) |root| if (root == .object) {
            if (root.object.get("exports")) |exports| {
                const target = matchExports(exports, subpath) orelse return error.NotFound;
                const full = try std.fs.path.join(a, &.{ pkg_dir, target });
                defer a.free(full);
                return resolveFile(self, full) catch null;
            }
            if (std.mem.eql(u8, subpath, ".")) {
                for ([_][]const u8{ "module", "main" }) |field| {
                    if (root.object.get(field)) |v| if (v == .string) {
                        const full = try std.fs.path.join(a, &.{ pkg_dir, v.string });
                        defer a.free(full);
                        if (resolveFile(self, full) catch null) |p| return p;
                    };
                }
            }
        };
    }
    const full = try std.fs.path.join(a, &.{ pkg_dir, if (std.mem.eql(u8, subpath, ".")) "index" else subpath });
    defer a.free(full);
    return resolveFile(self, full) catch null;
}

const conditions = [_][]const u8{ "cottontail", "import", "module", "default" };

fn matchExports(exports: std.json.Value, subpath: []const u8) ?[]const u8 {
    switch (exports) {
        .string => |s| return if (std.mem.eql(u8, subpath, ".")) s else null,
        .object => |obj| {
            // Either a conditions object or a subpath map.
            var is_subpath_map = false;
            var it = obj.iterator();
            while (it.next()) |entry| {
                if (entry.key_ptr.*.len > 0 and entry.key_ptr.*[0] == '.') is_subpath_map = true;
            }
            if (!is_subpath_map) return if (std.mem.eql(u8, subpath, ".")) pickCondition(exports) else null;
            if (obj.get(subpath)) |target| return pickCondition(target);
            // Single "*" patterns: "./features/*": "./src/features/*.js"
            it = obj.iterator();
            while (it.next()) |entry| {
                const key = entry.key_ptr.*;
                const star = std.mem.indexOfScalar(u8, key, '*') orelse continue;
                const prefix = key[0..star];
                const suffix = key[star + 1 ..];
                if (subpath.len >= prefix.len + suffix.len and std.mem.startsWith(u8, subpath, prefix) and std.mem.endsWith(u8, subpath, suffix)) {
                    _ = pickCondition(entry.value_ptr.*) orelse continue;
                    // Pattern substitution needs an allocation; keep the
                    // common exact-match path allocation-free and leave
                    // pattern exports unsupported for now.
                    return null;
                }
            }
            return null;
        },
        .array => |arr| {
            for (arr.items) |item| if (matchExports(item, subpath)) |t| return t;
            return null;
        },
        else => return null,
    }
}

fn pickCondition(target: std.json.Value) ?[]const u8 {
    switch (target) {
        .string => |s| return s,
        .object => |obj| {
            for (conditions) |cond| {
                if (obj.get(cond)) |v| if (pickCondition(v)) |s| return s;
            }
            return null;
        },
        .array => |arr| {
            for (arr.items) |item| if (pickCondition(item)) |s| return s;
            return null;
        },
        else => return null,
    }
}
