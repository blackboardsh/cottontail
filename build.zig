const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{ .preferred_optimize_mode = .small });

    const options = b.addOptions();
    options.addOption([]const u8, "version", "0.1.0");

    const quickjs_header = b.addTranslateC(.{
        .root_source_file = b.path("vendors/quickjs/quickjs.h"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });

    const mod = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
        .strip = if (optimize == .debug) null else true,
    });
    mod.addOptions("build_options", options);
    mod.addImport("qjs", quickjs_header.createModule());
    mod.addIncludePath(b.path("vendors/quickjs"));
    mod.addCSourceFile(.{
        .file = b.path("vendors/quickjs/quickjs-amalgam.c"),
        // The engine stays optimized for size even in Debug builds of the host.
        .flags = &.{ "-std=gnu11", "-DQUICKJS_NG_BUILD", "-DNDEBUG", "-Os", "-fno-sanitize=undefined" },
    });

    if (target.result.os.tag == .linux) {
        mod.linkSystemLibrary("m", .{});
        mod.linkSystemLibrary("pthread", .{});
    }

    const exe = b.addExecutable(.{ .name = "cottontail", .root_module = mod });
    b.installArtifact(exe);

    const run_cmd = b.addRunArtifact(exe);
    run_cmd.step.dependOn(b.getInstallStep());
    run_cmd.addPassthruArgs();
    b.step("run", "Build and run cottontail").dependOn(&run_cmd.step);

    // JavaScript test suite: the runtime runs its own test runner.
    const js_tests = b.addRunArtifact(exe);
    js_tests.addArg("tests/run.js");
    js_tests.setCwd(b.path("."));
    js_tests.step.dependOn(b.getInstallStep());
    b.step("test", "Run the JavaScript test suite").dependOn(&js_tests.step);
}
