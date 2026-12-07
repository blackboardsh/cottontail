// cottontail:process — process info, stdio and subprocesses.
import { native } from "cottontail:internal";
import { ByteStream, ByteSink, WritableStream } from "cottontail:_streams";

const info = native.info();

/** Full command line: [cottontail, script, ...args]. */
export const argv = Object.freeze(info.args);
/** Arguments after the script (or after `-e <code>`). */
export const args = Object.freeze(info.args.slice(info.args[1] === "-e" || info.args[1] === "eval" ? 3 : 2));
/** Mutable copy of the environment; used as the default env for spawn(). */
export const env = info.env;
export const platform = info.platform;
export const arch = info.arch;
export const pid = info.pid;
export const execPath = info.execPath;
export const version = info.version;
export const versions = Object.freeze({ cottontail: info.version, quickjs: info.engine, revision: info.revision });
export const cwd = () => info.cwd;
export const exit = (code = 0) => native.exit(code);

// ---------------------------------------------------------------- stdio

class Writer {
  #fd; #writable = null;
  constructor(fd) { this.#fd = fd; }
  get isTTY() { return native.isatty(this.#fd); }
  /** Synchronous write of a string or bytes. */
  write(data) { native.print(this.#fd, data); return true; }
  /** The same output as a WritableStream (for pipeTo / pipeThrough). */
  get writable() {
    return (this.#writable ??= new WritableStream({ write: chunk => { this.write(chunk); } }));
  }
}

/**
 * The runtime's stdin as a byte ReadableStream with `text()`, `bytes()`,
 * `json()` and `lines()`. Nothing is read until asked; reads keep the process
 * alive until EOF.
 */
export const stdin = new ByteStream(() => native.stdinRead());
Object.defineProperty(stdin, "isTTY", { get: () => native.isatty(0) });
export const stdout = new Writer(1);
export const stderr = new Writer(2);

// ---------------------------------------------------------------- spawn

// Pipes of streams that are dropped without being read or cancelled.
const childIds = new WeakMap();
const pipes = new FinalizationRegistry(([id, fd]) => native.childClosePipe(id, fd));

function pipeSource(id, fd) {
  const close = () => { pipes.unregister(token); native.childClosePipe(id, fd); };
  const token = {};
  const stream = new ByteStream(async () => {
    const chunk = await native.childRead(id, fd);
    if (chunk === null) pipes.unregister(token);
    return chunk;
  }, close);
  pipes.register(stream, [id, fd], token);
  return stream;
}

function pipeSink(id) {
  const close = () => { pipes.unregister(token); native.childClosePipe(id, 0); };
  const token = {};
  const sink = new ByteSink(bytes => native.childWrite(id, bytes), close, close);
  pipes.register(sink, [id, 0], token);
  return sink;
}

export class Subprocess {
  #id;
  constructor(id, pid, options) {
    this.#id = id;
    childIds.set(this, id);
    this.pid = pid;
    /** WritableStream with `write()` / `end()` shortcuts, or null. */
    this.stdin = options.stdin === "pipe" ? pipeSink(id) : null;
    /**
     * Byte ReadableStreams with `text()` / `bytes()` / `json()` / `lines()`, or
     * null. Cancelling one (or breaking out of a loop over it) closes the pipe.
     */
    this.stdout = options.stdout === "pipe" ? pipeSource(id, 1) : null;
    this.stderr = options.stderr === "pipe" ? pipeSource(id, 2) : null;
    /** Resolves to { code, signal, success } when the process exits. */
    this.exited = native.childWait(id).then(r => ({ ...r, success: r.code === 0 }));
  }
  kill(signal = "SIGTERM") { return native.childKill(this.#id, signal); }
}

function normalize(cmd, options) {
  if (!Array.isArray(cmd)) { options = cmd; cmd = options.cmd; }
  if (!Array.isArray(cmd) || cmd.length === 0) throw new TypeError("spawn: cmd must be a non-empty array of strings");
  return {
    cmd: cmd.map(String),
    cwd: options.cwd,
    env: options.env ?? env,
    stdin: options.stdin ?? "ignore",
    stdout: options.stdout ?? "pipe",
    stderr: options.stderr ?? "pipe",
  };
}

/**
 * spawn(["git", "status"], { cwd, env, stdin, stdout, stderr })
 * stdio modes: "pipe" | "inherit" | "ignore" (defaults: ignore, pipe, pipe).
 * Piped stdout/stderr must be consumed, or the child may block on a full pipe.
 */
export function spawn(cmd, options = {}) {
  const opts = normalize(cmd, options);
  const { id, pid } = native.spawn(opts);
  return new Subprocess(id, pid, opts);
}

/**
 * run(["ls", "-la"], { cwd, env, input, timeout, check })
 * Collects output as text. With `check: true`, rejects on failure.
 * A timeout kills the direct child and closes its capture pipes, returning
 * partial output with `timedOut: true`. Descendant supervision belongs to the host.
 */
export async function run(cmd, options = {}) {
  if (!Array.isArray(cmd)) { options = cmd; cmd = options.cmd; }
  const input = options.input;
  const child = spawn(cmd, { ...options, stdin: input !== undefined ? "pipe" : "ignore", stdout: options.stdout ?? "pipe", stderr: options.stderr ?? "pipe" });
  let timer, timedOut = false;
  if (options.timeout) timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
    for (let fd = 0; fd < 3; fd++) native.childClosePipe(childIds.get(child), fd);
  }, options.timeout);
  if (input !== undefined) {
    child.stdin.write(input).catch(() => {});
    child.stdin.end().catch(() => {});
  }
  let stdoutText, stderrText, status;
  try {
    [stdoutText, stderrText, status] = await Promise.all([
      child.stdout ? child.stdout.text() : "",
      child.stderr ? child.stderr.text() : "",
      child.exited,
    ]);
  } finally {
    clearTimeout(timer);
  }
  const result = { ...status, success: status.success && !timedOut, stdout: stdoutText, stderr: stderrText, timedOut };
  if (options.check && !result.success) {
    const err = new Error(`Command failed (${timedOut ? "timeout" : status.signal ?? `exit ${status.code}`}): ${cmd.join(" ")}\n${stderrText}`.trimEnd());
    Object.assign(err, result);
    throw err;
  }
  return result;
}
