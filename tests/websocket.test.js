import { test, assert } from "./harness.js";
import { startServer } from "./servers.js";
import { spawn, execPath } from "cottontail:process";
import { join } from "cottontail:path";

function nextEvent(target, type) {
  return new Promise((resolve, reject) => {
    target.addEventListener(type, resolve, { once: true });
    if (type !== "error") target.addEventListener("error", e => reject(e.error ?? new Error(e.message)), { once: true });
  });
}

test("WebSocket echo, fragmentation, ping and close", async () => {
  const server = await startServer("websocket");
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/chat?x=1`, ["chat"]);
    assert.equal(ws.readyState, WebSocket.CONNECTING);
    await nextEvent(ws, "open");
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(ws.protocol, "chat");

    ws.send("hello");
    assert.equal((await nextEvent(ws, "message")).data, "hello");

    ws.binaryType = "arraybuffer";
    ws.send(new Uint8Array([1, 2, 3]));
    const bin = (await nextEvent(ws, "message")).data;
    assert.ok(bin instanceof ArrayBuffer);
    assert.deepEqual([...new Uint8Array(bin)], [1, 2, 3]);

    const big = "x".repeat(70000);
    ws.send(big);
    assert.equal((await nextEvent(ws, "message")).data, big);

    ws.send("fragmented");
    assert.equal((await nextEvent(ws, "message")).data, "fragmented");

    const closed = nextEvent(ws, "close");
    ws.close(1000, "done");
    assert.equal(ws.readyState, WebSocket.CLOSING);
    const event = await closed;
    assert.equal(event.code, 1000);
    assert.equal(event.reason, "done");
    assert.equal(event.wasClean, true);
    assert.equal(ws.readyState, WebSocket.CLOSED);
  } finally {
    server.stop();
  }
});

test("server-initiated close and onX handlers", async () => {
  const server = await startServer("websocket");
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    const messages = [];
    ws.onmessage = e => messages.push(e.data);
    await new Promise(r => { ws.onopen = r; });
    ws.send("before");
    ws.send("bye");
    const event = await new Promise(r => { ws.onclose = r; });
    assert.deepEqual(messages, ["before"]);
    assert.equal(event.code, 4000);
    assert.equal(event.reason, "server bye");
    assert.equal(event.wasClean, true);
  } finally {
    server.stop();
  }
});

test("connection failures", async () => {
  assert.throws(() => new WebSocket("ftp://example.com"), /scheme/);
  const ws = new WebSocket("ws://127.0.0.1:1/");
  const [error, close] = await Promise.all([new Promise(r => { ws.onerror = r; }), new Promise(r => { ws.onclose = r; })]);
  assert.ok(error.message);
  assert.equal(close.code, 1006);
  assert.equal(close.wasClean, false);
});

for (const mode of ["upgrade", "handshake"]) test(`close during a stalled WebSocket ${mode} releases the connection`, async () => {
  const server = spawn(["python3", join(import.meta.dirname, "fixtures/websocket-stall.py"), mode]);
  const serverErrors = server.stderr.text();
  const serverLines = server.stdout.lines();
  let child, watchdog;
  let timedOut = false;
  try {
    const port = Number((await serverLines.next()).value);
    const url = `${mode === "handshake" ? "wss" : "ws"}://127.0.0.1:${port}/`;
    child = spawn([execPath, "-e", `
      import { stdin } from "cottontail:process";
      const ws = new WebSocket(${JSON.stringify(url)});
      const events = [];
      ws.onopen = () => events.push("open");
      ws.onerror = () => events.push("error");
      ws.onclose = e => {
        events.push("close");
        console.log(JSON.stringify({ state: ws.readyState, code: e.code, events }));
      };
      for await (const line of stdin.lines()) {
        if (line === "close") { ws.close(); break; }
      }
    `], { stdin: "pipe" });
    const output = child.stdout.text();
    const errors = child.stderr.text();
    watchdog = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      server.kill("SIGKILL");
    }, 3000);
    assert.equal((await serverLines.next()).value, "waiting");
    await child.stdin.write("close\n");
    await child.stdin.end();
    const status = await child.exited;
    assert.equal(timedOut, false, "closed WebSocket kept the child running");
    assert.equal(status.code, 0, await errors);
    assert.equal(await errors, "");
    assert.deepEqual(JSON.parse((await output).trim()), { state: WebSocket.CLOSED, code: 1006, events: ["error", "close"] });
    assert.equal((await serverLines.next()).value, "closed");
    assert.equal((await server.exited).code, 0, await serverErrors);
  } finally {
    clearTimeout(watchdog);
    child?.kill("SIGKILL");
    server.kill("SIGKILL");
    if (child) await child.exited;
    await server.exited;
    await serverLines.return();
  }
});
