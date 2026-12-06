import { test, assert } from "./harness.js";
import * as path from "cottontail:path";
import { cwd, platform } from "cottontail:process";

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

test("file URLs preserve escaped names and reject invalid inputs", () => {
  const filename = path.join(cwd(), "name with % # ? é.txt");
  const url = path.toFileURL(filename);
  assert.ok(url.href.includes("%25%20%23%20%3F%20%C3%A9.txt"));
  const normalizeSeparators = value => platform === "win32" ? value.replace(/\\/g, "/") : value;
  assert.equal(normalizeSeparators(path.fromFileURL(url)), normalizeSeparators(filename));
  assert.equal(normalizeSeparators(path.fromFileURL(path.toFileURL("./x/../file.txt"))), path.join(normalizeSeparators(cwd()), "file.txt"));
  for (const value of ["https://example.com/file", "file:///tmp/%", "file:///tmp/%2Fname", "file:///tmp/%00name"]) {
    assert.throws(() => path.fromFileURL(value), TypeError);
  }
  if (platform === "win32") {
    assert.equal(path.toFileURL("C:\\folder\\a b.js").href, "file:///C:/folder/a%20b.js");
    assert.equal(path.fromFileURL("file:///C:/folder/a%20b.js"), "C:\\folder\\a b.js");
  }
});
