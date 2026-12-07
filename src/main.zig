const std = @import("std");
const build_options = @import("build_options");
const js = @import("js.zig");
const Runtime = @import("runtime.zig");
const core = @import("natives/core.zig");

const usage =
    \\cottontail — a small JavaScript runtime
    \\
    \\Usage:
    \\  cottontail <file.js> [args...]   Run an ES module
    \\  cottontail -e <code> [args...]   Evaluate code as an ES module
    \\  cottontail --version             Print version
    \\  cottontail --build-info          Print build identity as JSON
    \\
    \\Built-in modules: cottontail:process cottontail:fs cottontail:path
    \\                  cottontail:net cottontail:module
    \\
;

pub fn main(init: std.process.Init) !void {
    const arena = init.arena.allocator();
    const argv = try init.minimal.args.toSlice(arena);
    const out = std.Io.File.stdout();

    if (argv.len < 2) {
        try out.writeStreamingAll(init.io, usage);
        std.process.exit(1);
    }
    const first = argv[1];
    if (std.mem.eql(u8, first, "--version") or std.mem.eql(u8, first, "-v")) {
        try out.writeStreamingAll(init.io, build_options.version ++ "\n");
        return;
    }
    if (std.mem.eql(u8, first, "--help") or std.mem.eql(u8, first, "-h")) {
        try out.writeStreamingAll(init.io, usage);
        return;
    }
    if (std.mem.eql(u8, first, "--build-info")) {
        const info = try std.json.Stringify.valueAlloc(arena, .{
            .schemaVersion = @as(u32, 1),
            .version = build_options.version,
            .revision = build_options.revision,
            .target = build_options.target,
            .engine = std.mem.span(js.c.JS_GetVersion()),
        }, .{});
        try out.writeStreamingAll(init.io, info);
        try out.writeStreamingAll(init.io, "\n");
        return;
    }

    const args = try arena.alloc([]const u8, argv.len);
    for (argv, 0..) |a, i| args[i] = a;

    const rt = try Runtime.create(.{
        .gpa = std.heap.c_allocator,
        .io = init.io,
        .environ = init.environ_map,
        .args = args,
    });
    core.markStart(rt);
    rt.bootstrap() catch std.process.exit(1);

    if (std.mem.eql(u8, first, "-e") or std.mem.eql(u8, first, "eval")) {
        if (argv.len < 3) {
            try out.writeStreamingAll(init.io, usage);
            std.process.exit(1);
        }
        rt.runSource(try arena.dupeSentinel(u8, argv[2], 0));
    } else {
        rt.runMain(first);
    }
    std.process.exit(rt.exit_code);
}
