import { test, assert } from "./harness.js";
import * as path from "cottontail:path";

test("path helpers", () => {
  assert.equal(path.join("a", "b/../c", "./d"), "a/c/d");
  assert.equal(path.normalize("/a//b/../c/"), "/a/c/");
  assert.equal(path.dirname("/a/b/c.txt"), "/a/b");
  assert.equal(path.basename("/a/b/c.txt", ".txt"), "c");
  assert.equal(path.extname("x.tar.gz"), ".gz");
  assert.equal(path.relative("/a/b/c", "/a/d"), "../../d");
  assert.equal(path.resolve("/x", "y", "../z"), "/x/z");
  assert.ok(path.isAbsolute(path.resolve("rel")));
  assert.deepEqual(path.parse("/home/u/file.txt"), { root: "/", dir: "/home/u", base: "file.txt", ext: ".txt", name: "file" });
  assert.equal(path.fromFileURL(path.toFileURL("/tmp/a b")), "/tmp/a b");
});
