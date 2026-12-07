import * as fs from "cottontail:fs";
import * as path from "cottontail:path";
import { spawn, run, argv, type SpawnOptions } from "cottontail:process";
import * as net from "cottontail:net";

// These assertions prevent ambient editor suggestions for unavailable APIs.
// @ts-expect-error No Bun global.
Bun.file("data.txt");
// @ts-expect-error No Node process global.
process.cwd();
// @ts-expect-error No Node Buffer global.
Buffer.from("hello");
// @ts-expect-error No CommonJS loader.
require("fs");
// @ts-expect-error No browser document.
document.createElement("div");
// @ts-expect-error No browser window.
window.location.href;
// @ts-expect-error No worker implementation.
new Worker("worker.js");
// @ts-expect-error Internal modules are not public APIs.
import { native } from "cottontail:internal";
// @ts-expect-error No Node module aliases.
import { readFile } from "node:fs/promises";
// @ts-expect-error Only implemented Sync variants are exposed.
fs.copyFileSync("a", "b");
// @ts-expect-error File content must be bytes or a string.
fs.writeFile("data", { value: 1 });
// @ts-expect-error No separate platform-specific path object.
path.win32.join("a", "b");
// @ts-expect-error No TCP server API.
net.listen({ port: 1234 });
// @ts-expect-error Runtime argument lists are immutable.
argv.push("new");
// @ts-expect-error Subprocess input defaults to null.
spawn(["cmd"]).stdin.write("input");
// @ts-expect-error Inherited output is not a stream.
spawn(["cmd"], { stdout: "inherit" }).stdout.text();
const options: SpawnOptions = { stdout: Math.random() > 0.5 ? "pipe" : "inherit" };
// @ts-expect-error Variable stdio options require a null check.
spawn(["cmd"], options).stdout.text();
// @ts-expect-error run uses input instead of exposing stdin mode.
run(["cmd"], { stdin: "pipe" });
// @ts-expect-error No streaming spawn command string or implicit shell.
spawn("echo hello");
// @ts-expect-error Signal names are supported; numeric signals are not interpreted.
spawn(["cmd"]).kill(9);
// @ts-expect-error Timers require callable callbacks.
setTimeout("console.log(1)", 10);
// @ts-expect-error Timer handles are numbers.
setTimeout(() => {}, 10).unref();
// @ts-expect-error Timer callback arguments retain their types.
setTimeout((n: number) => {}, 10, "wrong");
// @ts-expect-error No transfer options.
structuredClone(new ArrayBuffer(1), { transfer: [] });
// @ts-expect-error Only UTF-8 decoding is implemented.
new TextDecoder("windows-1252");
// @ts-expect-error No BYOB reader.
new ReadableStream<Uint8Array>().getReader({ mode: "byob" });
// @ts-expect-error Reader values retain their type.
const value: string = (await new ReadableStream<number>().getReader().read()).value;
// @ts-expect-error No Blob streaming method.
new Blob().stream();
// @ts-expect-error No object URL support.
URL.createObjectURL(new Blob());
// @ts-expect-error No browser request cache modes.
fetch("https://example.com", { cache: "no-store" });
// @ts-expect-error Signals can be absent on this runtime.
new Request("https://example.com").signal.aborted;
// @ts-expect-error Filename requires a Blob value.
new FormData().append("text", "hello", "file.txt");
// @ts-expect-error Only integer arrays are supported.
crypto.getRandomValues(new Float32Array(1));
// @ts-expect-error Unsupported AES length.
crypto.subtle.generateKey({ name: "AES-GCM", length: 192 }, true, ["encrypt"]);
// @ts-expect-error JWK exports are objects, not bytes.
const exported: ArrayBuffer = await crypto.subtle.exportKey("jwk", await crypto.subtle.generateKey("AES-GCM", true, ["encrypt"]));
