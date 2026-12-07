import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runGitApply } from "./patch-zig-hostname-connect.js";

test("toolchain patches apply and reverse-check with LF or CRLF checkout text", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "cottontail-setup-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root]);
  execFileSync("git", ["config", "core.autocrlf", "true"], { cwd: root });
  const relative = "vendors/zig/lib/std/example.zig";
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  const patchPath = path.join(root, "example.patch");
  const patch = `diff --git a/${relative} b/${relative}\n--- a/${relative}\n+++ b/${relative}\n@@ -2 +2 @@\n-old line\n+new line\n`;
  for (const lineEnding of ["\n", "\r\n"]) {
    await writeFile(target, "first line\nold line\nlast line\n");
    await writeFile(patchPath, patch.replace(/\n/g, lineEnding));
    await runGitApply(["--check"], root, patchPath);
    assert.equal(await readFile(target, "utf8"), "first line\nold line\nlast line\n");
    await runGitApply([], root, patchPath);
    assert.equal(await readFile(target, "utf8"), "first line\nnew line\nlast line\n");
    await runGitApply(["--reverse", "--check"], root, patchPath);
    await runGitApply(["--reverse"], root, patchPath);
    assert.equal(await readFile(target, "utf8"), "first line\nold line\nlast line\n");
  }
});
