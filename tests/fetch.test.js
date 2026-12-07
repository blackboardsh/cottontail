import { test, assert } from "./harness.js";

test("Headers, Request, Response", async () => {
  const h = new Headers({ "Content-Type": "text/plain" });
  h.append("X-A", "1"); h.append("x-a", "2");
  assert.equal(h.get("x-a"), "1, 2");
  assert.deepEqual([...h.keys()], ["content-type", "x-a"]);
  const res = Response.json({ ok: true }, { status: 201 });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("content-type"), "application/json");
  assert.deepEqual(await res.json(), { ok: true });
  await assert.rejects(res.text(), /consumed/);
  const req = new Request("https://example.com/x", { method: "post", body: "hi" });
  assert.equal(req.method, "POST");
  assert.equal(await req.text(), "hi");
  assert.equal(await new Blob(["a", new Uint8Array([98])]).text(), "ab");
});

test("data: and file: URLs", async () => {
  assert.equal(await (await fetch("data:text/plain;base64,aGVsbG8=")).text(), "hello");
  const res = await fetch(new URL("./fixtures/data.json", import.meta.url));
  assert.deepEqual(await res.json(), { value: [1, 2, 3] });
});

test("local HTTP server round trip", async () => {
  // A tiny HTTP server implemented with a child process, so the test needs no network.
  const { spawn } = await import("cottontail:process");
  const py = spawn(["python3", "-c", `
import http.server, json, socketserver
class LocalHTTPServer(http.server.HTTPServer):
    def server_bind(self):
        # HTTPServer normally resolves the bound address with getfqdn().
        # This loopback fixture needs no DNS, including during startup.
        socketserver.TCPServer.server_bind(self)
        self.server_name = "localhost"
        self.server_port = self.server_address[1]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == "/redirect":
            self.send_response(302); self.send_header("Location", "/json"); self.end_headers(); return
        body = json.dumps({"path": self.path, "ua": self.headers.get("user-agent")}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        n = int(self.headers.get("content-length", 0)); data = self.rfile.read(n)
        self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
s = LocalHTTPServer(("127.0.0.1", 0), H)
print(s.server_address[1], flush=True)
s.serve_forever()
`], { stdout: "pipe", stderr: "inherit" });
  const reader = py.stdout.lines();
  let startupTimer;
  try {
    const ready = await Promise.race([
      reader.next(),
      new Promise((_, reject) => {
        startupTimer = setTimeout(() => reject(new Error("HTTP fixture did not start within 3000ms")), 3000);
      }),
    ]);
    clearTimeout(startupTimer);
    const port = Number(ready.value);
    assert.ok(!ready.done && Number.isInteger(port) && port > 0 && port <= 65535, "HTTP fixture did not report a valid port");
    const res = await fetch(`http://127.0.0.1:${port}/redirect`);
    assert.equal(res.status, 200);
    assert.equal(res.redirected, true);
    assert.ok(res.url.endsWith("/json"));
    const body = await res.json();
    assert.equal(body.path, "/json");
    assert.match(body.ua, /^cottontail\//);
    const echo = await fetch(`http://127.0.0.1:${port}/echo`, { method: "POST", body: JSON.stringify({ x: 1 }) });
    assert.deepEqual(await echo.json(), { x: 1 });
    const manual = await fetch(`http://127.0.0.1:${port}/redirect`, { redirect: "manual" });
    assert.equal(manual.status, 302);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(fetch(`http://127.0.0.1:${port}/json`, { signal: controller.signal }), { name: "AbortError" });
  } finally {
    clearTimeout(startupTimer);
    py.kill("SIGKILL");
    await py.exited;
    await reader.return();
  }
});

test("https (network; set CT_SKIP_NETWORK=1 to skip)", async () => {
  const { env } = await import("cottontail:process");
  if (env.CT_SKIP_NETWORK) return;
  const res = await fetch("https://api.github.com/zen");
  assert.equal(res.status, 200);
  assert.ok((await res.text()).length > 0);
  assert.match(res.headers.get("content-type"), /text\/plain/);
}, { timeout: 20000 });

test("streaming response bodies and abort mid-body", async () => {
  const { startServer } = await import("./servers.js");
  const server = await startServer("http-stream");
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/stream`);
    const chunks = [];
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) chunks.push(chunk);
    assert.equal(chunks.join(""), "chunk 0\nchunk 1\nchunk 2\n");
    assert.ok(chunks.length >= 2, `expected chunks to arrive separately, got ${chunks.length}`);

    // An endless body: read one chunk, then cancel.
    const endless = await fetch(`http://127.0.0.1:${server.port}/endless`);
    const reader = endless.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /^chunk 0/);
    await reader.cancel();

    // Aborting after the headers errors the body stream.
    const controller = new AbortController();
    const aborted = await fetch(`http://127.0.0.1:${server.port}/endless`, { signal: controller.signal });
    const r2 = aborted.body.getReader();
    await r2.read();
    controller.abort();
    await assert.rejects(r2.read(), { name: "AbortError" });
  } finally {
    server.stop();
  }
});

test("FormData: multipart encoding and parsing", async () => {
  const form = new FormData();
  form.append("name", "cottontail");
  form.append("note", "line 1\nline 2");
  form.append("file", new Blob(["{\"ok\":true}"], { type: "application/json" }), "data.json");
  form.append("file", new File(["raw"], "raw.bin"));
  form.set("name", "rabbit");
  assert.deepEqual(form.getAll("file").map(f => f.name), ["data.json", "raw.bin"]);
  assert.equal(form.get("name"), "rabbit");

  const req = new Request("https://example.com/upload", { method: "POST", body: form });
  assert.match(req.headers.get("content-type"), /^multipart\/form-data; boundary=/);
  const parsed = await req.formData();
  assert.equal(parsed.get("name"), "rabbit");
  assert.equal(parsed.get("note"), "line 1\r\nline 2");
  const file = parsed.get("file");
  assert.ok(file instanceof File);
  assert.equal(file.name, "data.json");
  assert.equal(file.type, "application/json");
  assert.deepEqual(JSON.parse(await file.text()), { ok: true });
  assert.equal(parsed.getAll("file")[1].type, "application/octet-stream");

  // A body in the shape browsers and curl send.
  const body = [
    "--XyZ", 'Content-Disposition: form-data; name="title"', "", "Hello",
    "--XyZ", 'Content-Disposition: form-data; name="upload"; filename="a.txt"', "Content-Type: text/plain", "", "abc",
    "--XyZ--", "",
  ].join("\r\n");
  const fromCurl = await new Response(body, { headers: { "content-type": 'multipart/form-data; boundary="XyZ"' } }).formData();
  assert.equal(fromCurl.get("title"), "Hello");
  assert.equal(await fromCurl.get("upload").text(), "abc");

  const urlencoded = await new Response("a=1&b=x+y", { headers: { "content-type": "application/x-www-form-urlencoded" } }).formData();
  assert.equal(urlencoded.get("b"), "x y");
});

test("aborted HTTP operations allow the process to exit", async () => {
  const { startServer } = await import("./servers.js");
  const { run, execPath } = await import("cottontail:process");
  const server = await startServer("http-stall");
  try {
    for (const path of ["headers", "body"]) {
      const result = await run([execPath, "-e", `
        const controller = new AbortController();
        ${path === "headers" ? "setTimeout(() => controller.abort(), 80);" : ""}
        try {
          const response = await fetch("http://127.0.0.1:${server.port}/${path}", { signal: controller.signal });
          ${path === "body" ? "setTimeout(() => controller.abort(), 80);" : ""}
          await response.text();
          throw new Error("expected abort");
        } catch (error) {
          if (error.name !== "AbortError") throw error;
          console.log("aborted ${path}");
        }
        const next = await fetch("http://127.0.0.1:${server.port}/ok");
        if (await next.text() !== "ok") throw new Error("next request failed");
      `], { timeout: 2000 });
      assert.equal(result.code, 0, `${path}: ${result.stderr || "process did not exit after abort"}`);
      assert.equal(result.stdout.trim(), `aborted ${path}`);
    }
  } finally {
    server.stop();
  }
});

test("cancelling a pending HTTP body read releases the exchange", async () => {
  const { startServer } = await import("./servers.js");
  const { run, execPath } = await import("cottontail:process");
  const server = await startServer("http-stall");
  try {
    const result = await run([execPath, "-e", `
      const response = await fetch("http://127.0.0.1:${server.port}/body");
      const reader = response.body.getReader();
      setTimeout(() => reader.cancel(), 80);
      const result = await reader.read();
      if (!result.done) throw new Error("expected closed body");
      console.log("cancelled");
    `], { timeout: 2000 });
    assert.equal(result.code, 0, result.stderr || "process did not exit after body cancellation");
    assert.equal(result.stdout.trim(), "cancelled");
  } finally {
    server.stop();
  }
});
