import { test, assert } from "./harness.js";
import { startServer } from "./servers.js";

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
