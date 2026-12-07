import { test, assert } from "./harness.js";
import * as proc from "cottontail:process";

test("process info", () => {
  assert.ok(["darwin", "linux", "win32"].includes(proc.platform));
  assert.ok(proc.pid > 0);
  assert.equal(typeof proc.env.PATH, "string");
  assert.ok(proc.argv[1].endsWith("process.test.js"));
  assert.ok(proc.versions.quickjs);
  assert.ok(proc.versions.revision);
  assert.equal(proc.versions.cottontail, proc.version);
});

test("run collects output", async () => {
  const r = await proc.run(["sh", "-c", "echo out; echo err >&2; exit 3"]);
  assert.equal(r.stdout, "out\n");
  assert.equal(r.stderr, "err\n");
  assert.equal(r.code, 3);
  assert.equal(r.success, false);
  await assert.rejects(proc.run(["sh", "-c", "exit 1"], { check: true }), /Command failed/);
});

test("stdio accepts large concatenated strings", async () => {
  const source = `import { stdout, stderr } from "cottontail:process";
    stdout.write("prefix" + JSON.stringify("x".repeat(200000)) + "\\n");
    stderr.write("error:" + "y".repeat(200000) + "\\n");`;
  const result = await proc.run([proc.execPath, "-e", source]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "prefix" + JSON.stringify("x".repeat(200000)) + "\n");
  assert.equal(result.stderr, "error:" + "y".repeat(200000) + "\n");
});

test("run with input, env and cwd", async () => {
  const r = await proc.run(["sh", "-c", "cat; echo $FOO; pwd"], { input: "piped\n", env: { ...proc.env, FOO: "bar" }, cwd: "/" });
  assert.equal(r.stdout, "piped\nbar\n/\n");
});

test("spawn streams lines and kill", async () => {
  const child = proc.spawn(["sh", "-c", "for i in 1 2 3; do echo line$i; done; sleep 10"]);
  const seen = [];
  for await (const line of child.stdout.lines()) {
    seen.push(line);
    if (seen.length === 3) { child.kill(); break; }
  }
  const status = await child.exited;
  assert.deepEqual(seen, ["line1", "line2", "line3"]);
  assert.equal(status.signal, "SIGTERM");
});

test("spawn missing binary throws", () => {
  assert.throws(() => proc.spawn(["definitely-not-a-binary-xyz"]), /FileNotFound/);
});

test("stdin of a child cottontail", async () => {
  const code = `import { stdin } from "cottontail:process"; let n = 0; for await (const l of stdin.lines()) n += Number(l); console.log(n);`;
  const r = await proc.run([proc.execPath, "-e", code], { input: "1\n2\n3\n" });
  assert.equal(r.stdout, "6\n");
});

test("exit codes and uncaught errors", async () => {
  assert.equal((await proc.run([proc.execPath, "-e", `import { exit } from "cottontail:process"; exit(7)`])).code, 7);
  const thrown = await proc.run([proc.execPath, "-e", `throw new Error("boom")`]);
  assert.equal(thrown.code, 1);
  assert.match(thrown.stderr, /boom/);
  const rejected = await proc.run([proc.execPath, "-e", `Promise.reject(new Error("nope"))`]);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /nope/);
  const timerThrow = await proc.run([proc.execPath, "-e", `setTimeout(() => { throw new Error("late") }, 1)`]);
  assert.equal(timerThrow.code, 1);
  assert.match(timerThrow.stderr, /late/);
});

test("cancelling a child's output closes the pipe", async () => {
  const { spawn } = await import("cottontail:process");
  // `yes` writes forever; once the pipe is closed it dies of SIGPIPE.
  const child = spawn(["yes"]);
  for await (const line of child.stdout.lines()) { assert.equal(line, "y"); break; }
  const status = await child.exited;
  assert.equal(status.signal, "SIGPIPE");

  const quiet = spawn(["sh", "-c", "sleep 0.05; echo late"], { stdout: "pipe" });
  await quiet.stdout.cancel();
  assert.equal((await quiet.exited).signal, "SIGPIPE");
});

test("unread output does not block exit status", async () => {
  const { spawn } = await import("cottontail:process");
  const child = spawn(["echo", "ignored"]);
  assert.equal((await child.exited).code, 0);
  assert.equal(await child.stdout.text(), "ignored\n");
});

test("eval arguments exclude source text", async () => {
  for (const flag of ["-e", "eval"]) {
    const result = await proc.run([proc.execPath, flag,
      `import { args } from "cottontail:process"; console.log(JSON.stringify(args));`, "first", "second"]);
    assert.deepEqual(JSON.parse(result.stdout), ["first", "second"]);
  }
});

test("run timeout finishes when a descendant retains output pipes", async () => {
  // Exercise natural termination of a separate runtime, not only run()'s promise.
  const descendant = `setTimeout(() => {}, 1800);`;
  const command = `import { spawn, execPath } from "cottontail:process";
    spawn([execPath, "-e", ${JSON.stringify(descendant)}], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    console.log("started"); setTimeout(() => {}, 10000);`;
  const outer = `import { run, execPath } from "cottontail:process";
    const result = await run([execPath, "-e", ${JSON.stringify(command)}], { timeout: 150 });
    console.log(JSON.stringify(result));`;
  const start = performance.now();
  const result = await proc.run([proc.execPath, "-e", outer], { timeout: 5000 });
  assert.equal(result.code, 0, result.stderr);
  const captured = JSON.parse(result.stdout);
  assert.equal(captured.timedOut, true);
  assert.equal(captured.success, false);
  assert.equal(captured.stdout, "started\n");
  assert.ok(performance.now() - start < 1500, "timeout must close inherited capture pipes promptly");
});

test("timeout checks reject and normal exits clear their deadline", async () => {
  const err = await assert.rejects(proc.run([proc.execPath, "-e", "setTimeout(() => {}, 10000)"], { timeout: 20, check: true }), /timeout/);
  assert.equal(err.timedOut, true);
  const start = performance.now();
  const code = `import { run, execPath } from "cottontail:process";
    const result = await run([execPath, "-e", "console.log('done')"], { timeout: 5000 });
    console.log(result.timedOut);`;
  const result = await proc.run([proc.execPath, "-e", code], { timeout: 2500 });
  assert.equal(result.stdout, "false\n");
  assert.equal(result.code, 0, result.stderr);
  assert.ok(performance.now() - start < 1500, "successful run must clear its deadline timer");
});

test("canceling an active pipe read finishes before the child writes", async () => {
  const child = proc.spawn([proc.execPath, "-e", "setTimeout(() => console.log('late'), 5000)"]);
  const reader = child.stdout.getReader();
  const reading = reader.read();
  await new Promise(resolve => setTimeout(resolve, 20));
  await reader.cancel();
  assert.equal((await reading).done, true);
  reader.releaseLock();
  child.kill("SIGKILL");
  await child.exited;
});


test("stdio writable uses the configured writer", async () => {
  const code = `import { stdout } from "cottontail:process";
    const original = stdout.write.bind(stdout);
    stdout.write = chunk => original("captured:" + new TextDecoder().decode(chunk));
    await new Response("streamed").body.pipeTo(stdout.writable);`;
  const result = await proc.run([proc.execPath, "-e", code]);
  assert.equal(result.stdout, "captured:streamed");
  assert.equal(result.code, 0, result.stderr);
});
