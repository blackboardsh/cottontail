import { test, assert } from "./harness.js";
import { spawn, execPath } from "cottontail:process";
import { join } from "cottontail:path";

import { readText } from "cottontail:fs";

for (const mode of ["file", "source"]) test(`dash workflow runner protocol (${mode})`, async () => {
  const runner = join(import.meta.dirname, "../examples/dash-workflow-runner.js");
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
