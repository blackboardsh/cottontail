// Starts a fixture server (tests/fixtures/servers.py) and returns { port, stop }.
import { spawn } from "cottontail:process";

export async function startServer(mode) {
  const script = new URL("./fixtures/servers.py", import.meta.url).pathname;
  const child = spawn(["python3", script, mode], { stdout: "pipe", stderr: "inherit" });
  const lines = child.stdout.lines();
  const port = Number((await lines.next()).value);
  return { port, stop: () => child.kill("SIGKILL") };
}
