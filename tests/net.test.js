import { test, assert } from "./harness.js";
import { connect } from "cottontail:net";
import { env, spawn } from "cottontail:process";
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

// The peer resets after a command on stdin (read test), or after receiving the
// first byte (write test). A small receive window keeps the large write pending.
async function resetPeer(mode) {
  const child = spawn(["python3", "-c", `
import socket, struct, sys
server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1024)
server.bind(("127.0.0.1", 0))
server.listen(1)
print(server.getsockname()[1], flush=True)
conn, _ = server.accept()
if sys.argv[1] == "read":
    sys.stdin.readline()
else:
    conn.recv(1)
conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("hh" if sys.platform == "win32" else "ii", 1, 0))
conn.close()
server.close()
`, mode], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const lines = child.stdout.lines();
  const port = Number((await lines.next()).value);
  return { child, lines, port };
}

async function expectClosed(socket) {
  let timer;
  try {
    await Promise.race([
      socket.closed,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("socket.closed did not settle after I/O failure")), 1000); }),
    ]);
  } finally { clearTimeout(timer); }
}

test("TCP read reset closes the socket and settles closed", async () => {
  const peer = await resetPeer("read");
  let socket;
  try {
    socket = await connect({ hostname: "127.0.0.1", port: peer.port });
    const reader = socket.readable.getReader();
    const failedRead = assert.rejects(reader.read(), Error);
    await peer.child.stdin.write("reset\n");
    await failedRead;
    await expectClosed(socket);
    // Closing on the read error must also prevent further native writes.
    await assert.rejects(socket.write("after reset"), { code: "ERR_SOCKET_CLOSED" });
  } finally {
    socket?.close();
    peer.child.kill("SIGKILL");
    await peer.child.stdin.end().catch(() => {});
    await peer.lines.return();
    await peer.child.exited;
  }
});

test("TCP write reset closes the socket and settles closed", async () => {
  const peer = await resetPeer("write");
  let socket;
  try {
    socket = await connect({ hostname: "127.0.0.1", port: peer.port });
    await assert.rejects(socket.write(new Uint8Array(4 * 1024 * 1024)), Error);
    await expectClosed(socket);
    assert.deepEqual(await socket.readable.getReader().read(), { value: undefined, done: true });
  } finally {
    socket?.close();
    peer.child.kill("SIGKILL");
    await peer.child.stdin.end().catch(() => {});
    await peer.lines.return();
    await peer.child.exited;
  }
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
