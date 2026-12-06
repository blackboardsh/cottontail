import { test, assert } from "./harness.js";
import { spawn, run, execPath } from "cottontail:process";
import { join } from "cottontail:path";

import { readText } from "cottontail:fs";

const runner = join(import.meta.dirname, "../examples/dash-workflow-runner.js");

async function runWorkflow(source, onCall = () => {}) {
  const child = spawn([execPath, runner], { stdin: "pipe" });
  const diagnostics = child.stderr.text();
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  const events = [];
  let result;
  try {
    await send({ type: "start", source, id: "protocol-test", machineId: "m-1" });
    for await (const line of child.stdout.lines()) {
      const message = JSON.parse(line);
      events.push(message);
      if (message.type === "call") await onCall(message, send);
      if (message.type === "done" || message.type === "failed") { result = message; break; }
    }
    await child.stdin.end();
    const status = await child.exited;
    const diagnostic = await diagnostics;
    assert.equal(status.code, 0, `Runner exited with code ${status.code}: ${diagnostic}\nSource: ${source}`);
    assert.equal(diagnostic, "");
    assert.ok(result, "Runner exited without a result packet");
    return { result, events };
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}

for (const mode of ["file", "source"]) test(`dash workflow runner protocol (${mode})`, async () => {
  const child = spawn([execPath, runner], { stdin: "pipe" });
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  const script = join(import.meta.dirname, "fixtures/workflow.js");
  await send(mode === "file"
    ? { type: "start", url: script, machineId: "m-1" }
    : { type: "start", source: await readText(script), id: "fixture", machineId: "m-1" });

  const events = [];
  let result;
  for await (const line of child.stdout.lines()) {
    const msg = JSON.parse(line);
    events.push(msg.type);
    if (msg.type === "call") {
      if (msg.method === "list") await send({ type: "response", id: msg.id, ok: true, value: [{ name: "dash_files_search" }] });
      else if (msg.params.name === "dash_files_search") await send({ type: "response", id: msg.id, ok: true, value: { matches: ["a.ts", "b.ts"] } });
      else await send({ type: "response", id: msg.id, ok: false, error: `Unknown tool ${msg.params.name}` });
    }
    if (msg.type === "done" || msg.type === "failed") { result = msg; break; }
  }
  await child.stdin.end();
  const status = await child.exited;
  assert.equal(result.type, "done", result.error);
  assert.deepEqual(result.result, { machine: "m-1", toolCount: 1, count: 2, failedCall: "Unknown tool missing_tool" });
  assert.ok(events.includes("progress"));
  assert.ok(events.includes("log"));
  assert.equal(status.code, 0);
});

test("all console methods and stdio streams preserve protocol framing", async () => {
  const { result, events } = await runWorkflow(`
    import { stdout, stderr } from "cottontail:process";
    export default async function () {
      for (const name of ["log", "info", "warn", "error", "debug", "dir", "table", "trace"]) console[name](name);
      console.assert(false, "assertion");
      console.assert(true, "should not appear");
      console.count("count"); console.count("count"); console.countReset("count"); console.count("count");
      console.time("timer"); console.timeLog("timer", "timing"); console.timeEnd("timer");
      console.group("group"); console.log("inside"); console.groupEnd();
      console.groupCollapsed("collapsed"); console.groupEnd();
      stdout.write("direct stdout"); stderr.write("direct stderr");
      for (const stream of [stdout, stderr]) {
        await new ReadableStream({ start(c) { c.enqueue("stream output"); c.close(); } }).pipeTo(stream.writable);
      }
      return "finished";
    }
  `);
  assert.deepEqual(result, { type: "done", result: "finished" });
  const logs = events.filter(e => e.type === "log");
  for (const name of ["log", "info", "warn", "error", "debug", "dir", "table", "trace", "assertion", "timing", "group", "inside", "collapsed"]) {
    assert.ok(logs.some(e => e.text.includes(name)), `Missing captured output: ${name}`);
  }
  assert.deepEqual(logs.filter(e => e.text.startsWith("count:")).map(e => e.text), ["count: 1", "count: 2", "count: 1"]);
  assert.ok(!logs.some(e => e.text.includes("should not appear")));
  for (const level of ["stdout", "stderr"]) {
    assert.ok(logs.some(e => e.level === level && e.text === `direct ${level}`));
    assert.ok(logs.some(e => e.level === level && e.text === "stream output"));
  }
});

test("runner reports syntax, export, execution and serialization failures", async () => {
  for (const [source, message] of [
    ["export default ;", /SyntaxError/],
    ["export const value = 1;", /Export a default async function/],
    ["throw new Error('module failed');", /module failed/],
    ["export default async () => { throw new Error('workflow failed'); };", /workflow failed/],
    ["export default () => 1n;", /TypeError/],
  ]) {
    const { result, events } = await runWorkflow(source);
    assert.equal(result.type, "failed");
    assert.match(result.error, message);
    assert.equal(events.filter(e => e.type === "failed").length, 1);
    assert.ok(!events.some(e => e.type === "done"));
  }
});

test("concurrent tool calls match out-of-order replies and ignore unknown IDs", async () => {
  const calls = [];
  const { result } = await runWorkflow(`
    export default async dash => Promise.all([
      dash.tools.call("first"),
      dash.tools.call("second"),
      dash.tools.call("third").catch(error => error.message),
    ]);
  `, async (message, send) => {
    calls.push(message);
    if (calls.length !== 3) return;
    await send({ type: "response", id: -1, ok: true, value: "ignored" });
    await send({ type: "response", id: calls[2].id, ok: false, error: "third failed" });
    await send({ type: "response", id: calls[1].id, ok: true, value: "second result" });
    await send({ type: "response", id: calls[0].id, ok: true, value: "first result" });
  });
  assert.deepEqual(result, { type: "done", result: ["first result", "second result", "third failed"] });
  assert.equal(new Set(calls.map(c => c.id)).size, 3);
});

test("runner exits when the host disconnects during a tool call", async () => {
  const child = spawn([execPath, runner], { stdin: "pipe" });
  try {
    await child.stdin.write(JSON.stringify({ type: "start", source: "export default dash => dash.tools.call('pending')" }) + "\n");
    const lines = child.stdout.lines();
    assert.equal(JSON.parse((await lines.next()).value).type, "call");
    await child.stdin.end();
    assert.equal((await child.exited).code, 0);
    assert.equal((await lines.next()).done, true);
    assert.equal(await child.stderr.text(), "");
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
});

test("harness observes rejections, late exceptions and live handles", async () => {
  const harness = JSON.stringify(join(import.meta.dirname, "harness.js"));
  for (const body of [
    "Promise.reject(new Error('background failure'))",
    "setTimeout(() => { throw new Error('background failure'); }, 10)",
  ]) {
    const result = await run([execPath, "-e", `import { test } from ${harness}; test('background', () => { ${body}; });`], { timeout: 2000 });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /background failure/);
  }
  const result = await run([execPath, "-e", `import { test } from ${harness}; test('live handle', () => { setInterval(() => {}, 1000); });`], { timeout: 100 });
  assert.equal(result.success, false, "A live interval must prevent successful natural shutdown");
});
