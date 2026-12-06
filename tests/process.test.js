import { test, assert } from "./harness.js";
import * as proc from "cottontail:process";

test("process info", () => {
  assert.ok(["darwin", "linux", "win32"].includes(proc.platform));
  assert.ok(proc.pid > 0);
  assert.equal(typeof proc.env.PATH, "string");
  assert.ok(proc.argv[1].endsWith("process.test.js"));
  assert.ok(proc.versions.quickjs);
});

test("run collects output", async () => {
  const r = await proc.run(["sh", "-c", "echo out; echo err >&2; exit 3"]);
  assert.equal(r.stdout, "out\n");
  assert.equal(r.stderr, "err\n");
  assert.equal(r.code, 3);
  assert.equal(r.success, false);
  await assert.rejects(proc.run(["sh", "-c", "exit 1"], { check: true }), /Command failed/);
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
