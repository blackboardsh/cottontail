# Cottontail

A small JavaScript runtime built on [QuickJS-ng](https://github.com/quickjs-ng/quickjs)
and Zig. One executable (~1.6 MB in a macOS release build) that runs
ES modules with web-standard APIs plus a short list of built-in modules.

Cottontail is the runtime for **Dash workflows**: scripts that call host tools,
move files, run commands and talk HTTP, WebSocket and TCP. It is not a Node.js
or Bun replacement and does not try to be compatible with either. It runs
JavaScript only; TypeScript is checked and compiled by the host before a run.

## Quick start

```sh
hutch run setup          # vendors pinned Zig 0.17.0 and applies std TLS/connect patches
hutch run build          # debug build → zig-out/bin/cottontail
hutch run build:release  # size-optimized build
hutch run test           # JavaScript test suite (tests/*.test.js)
```

```sh
./zig-out/bin/cottontail script.js [args...]
./zig-out/bin/cottontail -e 'console.log(await (await fetch("https://example.com")).text())'
```

## What's included

**Globals (selected web APIs):** `console`, `setTimeout`/`setInterval`/`setImmediate`,
`queueMicrotask`, `structuredClone`, `fetch` (streaming bodies), `Headers`, `Request`,
`Response`, `Blob`, `File`, `FormData`, `ReadableStream`, `WritableStream`, `TransformStream`,
`TextEncoderStream`, `TextDecoderStream`, `WebSocket` (client),
`URL`, `URLSearchParams`, `TextEncoder`, `TextDecoder`, `atob`, `btoa`,
`AbortController`, `AbortSignal`, `EventTarget`, `Event`, `CustomEvent`,
`DOMException`, `crypto` (`getRandomValues`, `randomUUID`, `subtle`), `Intl.DateTimeFormat`,
`performance`, `navigator`.

The API surface is intentionally limited; the tests cover supported behavior,
not full web-platform conformance. `TextDecoder` supports UTF-8 only, URL host
processing does not include IDNA, and `structuredClone` has no transfer support.

`crypto.subtle` (with OpenSSL interoperability fixtures):

| | Algorithms |
| --- | --- |
| Digests, MACs, KDFs | SHA-1/256/384/512, HMAC, HKDF, PBKDF2 |
| Signatures | ECDSA (P-256, P-384), Ed25519, RSASSA-PKCS1-v1_5, RSA-PSS, ML-DSA-44/65/87 |
| Key agreement / KEM | ECDH (P-256, P-384), X25519, ML-KEM-512/768/1024 |
| Encryption | AES-GCM, RSA-OAEP |

Key formats are `raw`, `spki`, `pkcs8` and `jwk`. RSA keys are generated
in-process, and an existing PEM private key works once its base64 body is
decoded. ML-DSA and ML-KEM follow the WICG *Modern Algorithms in WebCrypto*
draft: `raw-public` / `raw-seed` formats, `encapsulateBits` / `decapsulateBits`
(and `*Key`), `getPublicKey`, plus the ML-DSA `context` parameter.

`Intl` is limited to `DateTimeFormat` (with `formatToParts`, `resolvedOptions`)
and `supportedValuesOf("timeZone")`. It supports every IANA time zone,
reading the system tz database (`$TZDIR` or `/usr/share/zoneinfo`), and
fixed offsets. Output is en-US. `Date.prototype.toLocaleString`,
`toLocaleDateString` and `toLocaleTimeString` use it, so `{ timeZone }` works
there too. The default zone comes from `TZ` or `/etc/localtime`.
Windows hosts must provide TZif data through `TZDIR` for IANA zones;
UTC and fixed offsets work without that data.

**Built-in modules:**

| Module | Purpose |
| --- | --- |
| `cottontail:process` | `args`, `env`, `exit`, `cwd`, `platform`, `stdin` / `stdout` / `stderr`, `spawn`, `run` |
| `cottontail:fs` | Promise-based file system (`readText`, `writeFile`, `readDir`, `stat`, `remove`, `makeTempDir`, …) plus `*Sync` variants |
| `cottontail:path` | POSIX path helpers, `toFileURL` / `fromFileURL` |
| `cottontail:net` | Outbound TCP/TLS: `connect({ hostname, port, tls })` → socket with `readable` / `writable` streams (no servers) |
| `cottontail:module` | `evaluate(source, { name })`: run module source held in memory, get its namespace |

Byte streams (`stdin`, subprocess `stdout`/`stderr`, `socket.readable`) are
`ReadableStream`s with `text()`, `bytes()`, `json()` and `lines()` helpers.

**Modules:** ES modules only. Relative and absolute paths, `file:` URLs, JSON
imports, and ESM packages from `node_modules` (`exports` with the `import` /
`default` conditions, `module`, `main`). There is no CommonJS and no `node:*`
modules; importing one fails with a pointer to the cottontail equivalent.

### Examples

```js
import { run, spawn, stdin } from "cottontail:process";
import { connect } from "cottontail:net";
import { evaluate } from "cottontail:module";

const { stdout } = await run(["git", "log", "--oneline", "-5"], { check: true });

const child = spawn(["tail", "-f", "app.log"]);
for await (const line of child.stdout.lines()) {
  if (line.includes("ready")) { child.kill(); break; }
}

for await (const line of stdin.lines()) console.log(line.toUpperCase());

const res = await fetch("https://api.example.com/events");
for await (const text of res.body.pipeThrough(new TextDecoderStream())) console.log(text);

const ws = new WebSocket("wss://echo.example.com");
ws.onmessage = e => console.log(e.data);

const socket = await connect({ hostname: "smtp.example.com", port: 465, tls: true });
await socket.write("EHLO cottontail\r\n");

const { default: workflow } = await evaluate("export default async () => 42", { name: "workflow:demo" });
```

[`examples/dash-workflow-runner.js`](examples/dash-workflow-runner.js) is a port of
Dash's script runner: it speaks the newline-delimited JSON protocol over stdio,
runs a workflow (from a file, or from source sent in the `start` message) and
bridges `dash.tools.call` to the host.
`tests/runner.test.js` drives it end to end.

Dash pins a Cottontail GitHub release, fetches the matching archive during its
build, and bundles the executable and runtime declarations. End users do not
need a Zig toolchain or a separate Cottontail download. Dash owns TypeScript
compilation, workflow dependencies, editor configuration, and process supervision.

New releases use GitHub Releases only. Existing Electrobun releases continue
using their pinned legacy binaries and manifests at their existing locations;
this workflow does not publish to or change those locations or channels.

## Releases and host integration

The release workflow builds and executes checks on macOS, Linux, and Windows,
each for x64 and ARM64. A `v<version>` tag publishes
`cottontail-<version>-<macos|linux|windows>-<x64|arm64>.tar.gz` for every target.
Each archive includes the executable (`cottontail.exe` on Windows),
`types/index.d.ts`, both licenses, and `build.json`.

The shared `release.json` records the source revision and each archive's filename,
size, and SHA-256. Consumers should pin both the release and its manifest digest,
then verify the selected archive before bundling it. `SHA256SUMS` is also supplied.
`cottontail --version` prints the version; `cottontail --build-info` prints JSON
with the version, source revision, target, and engine version.

For source builds, run `bash scripts/setup.sh` to prepare the pinned toolchain,
then `./vendors/zig/zig build -Drelease`. The executable is written to
`zig-out/bin/`. Release builds also pass `-Dversion=<version>` and
`-Drevision=<git-commit>`; `-Dtarget=<zig-target>` selects a cross-build target.

[`types/index.d.ts`](types/index.d.ts) declares the Cottontail built-ins and
implemented globals. Hosts should include it with TypeScript's standard
ECMAScript libraries, without DOM, Node, or Bun ambient types. The declaration
checks run separately from the JavaScript runtime suite.

Tests require Python 3 for local fixture servers, and some subprocess tests
use POSIX commands. `CT_SKIP_NETWORK=1` skips the optional external HTTP/TLS
checks. Successful test files exit naturally so pending errors and live work
remain observable.

## Design

- **QuickJS-ng** is the engine. It is an interpreter, so it is slower than a
  JIT on compute-heavy code; workflow code is dominated by I/O and tool calls,
  where startup time and binary size matter more.
  The vendored 0.14.0 source includes the module-rejection handling patch in
  [`patches/quickjs-0.14.0-module-rejections.patch`](patches/quickjs-0.14.0-module-rejections.patch).
- **JavaScript runs on one thread.** Blocking work (files, sockets, child
  processes, stdin) runs on `std.Io` worker threads and is delivered back to the
  event loop, which settles the promise on the main thread
  ([`src/runtime.zig`](src/runtime.zig)).
- **One process per workflow.** The host owns run deadlines and descendant
  process supervision. Fetch and pipe cancellation interrupt pending I/O;
  `run({ timeout })` terminates the direct child, closes capture pipes, and
  returns partial output with `timedOut: true`. The CLI relies on process exit
  for final teardown; it does not expose a reusable embedded runtime lifecycle.
- **Expensive crypto uses workers.** RSA exponentiation and PBKDF2 run off the
  JavaScript thread. Other primitives remain synchronous internally, so large
  inputs can still delay callbacks.
- **No OpenSSL.** `fetch` uses `std.http.Client` with Zig's TLS implementation and
  the system root certificates. `scripts/setup.sh` applies the same std patches
  Hutch uses: compromised-CA-key rejection and bounded hostname connection fan-out.
- **Thin natives, API in JavaScript.** `src/natives/*.zig` expose small
  primitives through an internal `cottontail:internal` module that user code
  cannot import. The public API is shaped in [`src/js/`](src/js/) and embedded
  into the binary.
- **Small standard library on purpose.** Capabilities that belong to a host
  (MCP tools, git, terminals, browsers, models) are expected to come from the
  host over stdio. The runtime provides what is needed to *talk to* a host and do
  local work: stdio, processes, files, HTTP, WebSocket, TCP and crypto.

## Layout

```
build.zig            build (option: -Drelease)
src/main.zig         CLI
src/runtime.zig      event loop, timers, background ops, error reporting
src/modules.zig      module resolution and loading, embedded built-ins
src/js.zig           QuickJS helpers
src/natives/         core, fs, process, fetch, net, crypto
src/js/              JavaScript standard library (embedded)
tests/               JS tests (harness.js, one process per file), run by `zig build test`
examples/            example programs
vendors/quickjs/     QuickJS-ng amalgamation (0.14.0)
types/index.d.ts     public runtime declarations
```

## License

MIT — see [LICENSE](LICENSE). QuickJS-ng is MIT licensed ([vendors/quickjs/LICENSE](vendors/quickjs/LICENSE)).
