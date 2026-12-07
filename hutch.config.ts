// @hutch cli=0.29.0
export default {
  scripts: {
    // Vendors the pinned Zig toolchain and applies the TLS / connect patches.
    setup: "bash scripts/setup.sh",
    build: "./vendors/zig/zig build",
    "build:release": "./vendors/zig/zig build -Drelease",
    test: "./vendors/zig/zig build test",
    "test:smoke": "./zig-out/bin/cottontail tests/release-smoke.js",
    "test:types": "node scripts/test-types.mjs",
    "test:release": "node --test scripts/release.test.mjs",
  },
};
