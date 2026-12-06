// @hutch cli=0.29.0
export default {
  scripts: {
    // Vendors the pinned Zig toolchain and applies the TLS / connect patches.
    setup: "bash scripts/setup.sh",
    build: "./vendors/zig/zig build",
    "build:release": "./vendors/zig/zig build -Drelease",
    test: "./vendors/zig/zig build test",
  },
};
