import { test, assert } from "./harness.js";
import { connect } from "cottontail:net";
import { env } from "cottontail:process";
import { startServer } from "./servers.js";

test("TCP echo", async () => {
  const server = await startServer("echo");
  try {
    const socket = await connect({ hostname: "127.0.0.1", port: server.port });
    const reader = socket.readable.getReader();
    await socket.write("hello ");
    await socket.write(new TextEncoder().encode("world"));
    let text = "";
    while (text.length < 11) text += new TextDecoder().decode((await reader.read()).value);
    assert.equal(text, "hello world");
    socket.close();
    assert.deepEqual(await reader.read(), { value: undefined, done: true });
    await socket.closed;
  } finally {
    server.stop();
  }
});

test("connect errors", async () => {
  await assert.rejects(connect({ hostname: "127.0.0.1", port: 1 }));
  await assert.rejects(connect({ hostname: "127.0.0.1", port: 70000 }), /invalid port/);
});

(env.CT_SKIP_NETWORK === "1" ? test.skip : test)("TLS socket speaks HTTP/1.1", async () => {
  const socket = await connect({ hostname: "api.github.com", port: 443, tls: true });
  // Start reading before writing, so a read and a write are in flight at once.
  const response = socket.readable.text();
  await socket.write("GET /zen HTTP/1.1\r\nHost: api.github.com\r\nUser-Agent: cottontail-test\r\nConnection: close\r\n\r\n");
  assert.match(await response, /^HTTP\/1\.1 200/);
});

(env.CT_SKIP_NETWORK === "1" ? test.skip : test)("TLS keep-alive: interleaved reads and writes", async () => {
  const socket = await connect({ hostname: "api.github.com", port: 443, tls: true });
  const reader = socket.readable.getReader();
  const decoder = new TextDecoder();
  for (let i = 0; i < 3; i++) {
    const pending = reader.read();
    await socket.write("HEAD /zen HTTP/1.1\r\nHost: api.github.com\r\nUser-Agent: cottontail-test\r\n\r\n");
    let text = decoder.decode((await pending).value);
    while (!text.includes("\r\n\r\n")) text += decoder.decode((await reader.read()).value);
    assert.match(text, /^HTTP\/1\.1 200/);
  }
  socket.close();
});
