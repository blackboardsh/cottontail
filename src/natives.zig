//! The native binding object exported by `cottontail:internal`. It is only
//! reachable from built-in modules; the public API is shaped in JavaScript.
const std = @import("std");
const js = @import("js.zig");
const c = js.c;

const core = @import("natives/core.zig");
const fs = @import("natives/fs.zig");
const proc = @import("natives/process.zig");
const fetch = @import("natives/fetch.zig");
const crypto = @import("natives/crypto.zig");
const net = @import("natives/net.zig");
const pk = @import("natives/pk.zig");

/// Native state that lives for the runtime's lifetime.
pub const Handles = struct {
    process: proc.State = .{},
    fetch: fetch.State = .{},
    net: net.State = .{},
};

pub fn create(ctx: *js.Context) js.Value {
    const obj = c.JS_NewObject(ctx);
    inline for (.{ core.functions, fs.functions, proc.functions, fetch.functions, crypto.functions, pk.functions, net.functions }) |list| {
        inline for (list) |entry| {
            js.set(ctx, obj, entry[0], js.newFunction(ctx, entry[1], entry[0], entry[2]));
        }
    }
    return obj;
}
