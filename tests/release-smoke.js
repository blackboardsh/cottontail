// Portable release acceptance: run with the target binary on each native runner.
// Requires only this checkout and cottontail, with no shell tools or network.
import { args, arch, env, execPath, exit, platform, run, spawn, versions } from "cottontail:process";
import { appendFile, makeTempDir, readFile, readText, realPath, remove, writeFile } from "cottontail:fs";
import { fromFileURL, join, toFileURL } from "cottontail:path";
import { evaluate } from "cottontail:module";

function assert(value, message) {
  if (!value) throw new Error(message);
}
function equal(actual, expected, message) {
  if (!Object.is(actual, expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function rejects(fn, text) {
  let caught;
  try { await fn(); } catch (error) { caught = error; }
  assert(caught && String(caught).includes(text), `Expected an error containing ${JSON.stringify(text)}`);
}
const normalized = value => platform === "win32" ? value.replace(/\\/g, "/") : value;
let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

const deadline = setTimeout(() => {
  console.error("Release smoke test exceeded 30 seconds");
  exit(1);
}, 30000);
const temporary = await makeTempDir("cottontail-release-");
try {
  await check("runtime and globals", async () => {
    assert(["darwin", "linux", "win32"].includes(platform), "Expected a supported release platform");
    assert(["x64", "arm64"].includes(arch), "Expected a supported release architecture");
    assert(versions.cottontail && versions.quickjs, "Expected runtime version information");
    if (args[0]) equal(`${platform}-${arch}`, args[0], "Native execution target");
    const text = "hello é 🌍";
    equal(new TextDecoder().decode(new TextEncoder().encode(text)), text, "UTF-8 round trip");
    const source = { values: [1, 2] };
    source.self = source;
    const copied = structuredClone(source);
    assert(copied !== source && copied.self === copied && copied.values !== source.values, "Clone preserves structure");
    let fired = false;
    await new Promise(resolve => setTimeout(() => { fired = true; resolve(); }, 5));
    assert(fired, "Timer fired");
  });

  await check("module evaluation and handled failures", async () => {
    const module = await evaluate("export default 42; await Promise.resolve();", { name: "smoke:module" });
    equal(module.default, 42, "Module export");
    await rejects(() => evaluate("throw new Error('handled-module-failure')"), "handled-module-failure");
    await rejects(() => evaluate("export const ="), "SyntaxError");
    await rejects(() => import(""), "Cannot find module");
  });

  await check("files, appends and escaped module paths", async () => {
    const path = join(temporary, "module with % and é.js");
    await writeFile(path, "export default 'loaded';");
    equal(normalized(fromFileURL(toFileURL(path))), normalized(path), "File URL round trip");
    equal((await import(toFileURL(path).href)).default, "loaded", "Escaped file import");
    const output = join(temporary, "append.txt");
    await writeFile(output, "");
    const records = Array.from({ length: 16 }, (_, i) => `record-${i}`);
    await Promise.all(records.map(record => appendFile(output, record + "\n")));
    equal((await readText(output)).trim().split("\n").sort().join(","), records.sort().join(","), "Concurrent append records");
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await writeFile(output, new DataView(bytes.buffer, 1, 2));
    equal([...await readFile(output)].join(","), "2,3", "DataView byte range");
  });

  await check("streams and local response bodies", async () => {
    const response = await fetch("data:text/plain,streamed%20body");
    const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
      transform(chunk, controller) { controller.enqueue(chunk.toUpperCase()); },
    }));
    let text = "";
    for await (const chunk of stream) text += chunk;
    equal(text, "STREAMED BODY", "Decoded transform pipeline");
  });

  await check("subprocess arguments, stdin, output and exit", async () => {
    const source = `import { args, cwd, env, stdin, stderr } from "cottontail:process";
      stderr.write("diagnostic\\n");
      console.log(JSON.stringify({ args, cwd: cwd(), marker: env.COTTONTAIL_SMOKE, input: await stdin.text() }));`;
    const result = await run([execPath, "-e", source, "argument with spaces", "é"], {
      cwd: temporary, env: { ...env, COTTONTAIL_SMOKE: "present" }, input: "one\ntwo\n", timeout: 5000,
    });
    assert(result.success && !result.timedOut, `Child failed: ${result.stderr}`);
    equal(result.stderr.trim(), "diagnostic", "Captured stderr");
    const value = JSON.parse(result.stdout);
    equal(value.args.join("|"), "argument with spaces|é", "Child arguments");
    equal(normalized(value.cwd), normalized(await realPath(temporary)), "Child cwd");
    equal(value.marker, "present", "Child environment");
    equal(value.input, "one\ntwo\n", "Child stdin");
    const failed = await run([execPath, "-e", "throw new Error('expected-child-failure')"], { timeout: 5000 });
    equal(failed.code, 1, "Uncaught failure exit code");
    assert(failed.stderr.includes("expected-child-failure"), "Uncaught error diagnostics");
  });

  await check("subprocess timeout finishes", async () => {
    const result = await run([execPath, "-e", "setTimeout(() => {}, 10000)"], { timeout: 100 });
    assert(result.timedOut && !result.success, "Expected a timed-out child");
  });

  const runner = join(import.meta.dirname, "../examples/dash-workflow-runner.js");
  const workflow = `export default async dash => {
    console.dir({ runner: true });
    dash.progress("working", 0, 1);
    const value = await dash.tools.call("smoke", { number: 21 });
    return { machine: dash.machineId, value };
  };`;
  const workflowPath = join(temporary, "workflow with spaces.js");
  await writeFile(workflowPath, workflow);
  for (const mode of ["file", "source"]) {
    await check(`workflow protocol (${mode})`, async () => {
      const child = spawn([execPath, runner], { stdin: "pipe" });
      const diagnostic = child.stderr.text();
      const send = value => child.stdin.write(JSON.stringify(value) + "\n");
      let result, sawLog = false, sawProgress = false, calls = 0;
      try {
        await send({ type: "start", machineId: "release-smoke", ...(mode === "file" ? { url: workflowPath } : { source: workflow, id: "release-smoke" }) });
        for await (const line of child.stdout.lines()) {
          const message = JSON.parse(line);
          if (message.type === "log") sawLog = true;
          if (message.type === "progress") sawProgress = true;
          if (message.type === "call") {
            equal(message.method, "call", "Host call method");
            equal(message.params.name, "smoke", "Host tool name");
            calls++;
            await send({ type: "response", id: message.id, ok: true, value: message.params.args.number * 2 });
          }
          if (message.type === "done" || message.type === "failed") { result = message; break; }
        }
        await child.stdin.end();
        equal((await child.exited).code, 0, "Runner exit code");
        equal(await diagnostic, "", "Runner stderr");
        assert(result?.type === "done", `Workflow failed: ${JSON.stringify(result)}`);
        equal(result.result.machine, "release-smoke", "Workflow machine");
        equal(result.result.value, 42, "Workflow tool result");
        assert(sawLog && sawProgress && calls === 1, "Expected log, progress and call packets");
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    });
  }
  console.log(`${passed} release smoke checks passed (${platform}-${arch}, cottontail ${versions.cottontail})`);
} finally {
  await remove(temporary, { recursive: true });
  clearTimeout(deadline);
}
