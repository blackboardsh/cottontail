import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { archiveName, assembleRelease, packageTarget, publish, sourceVersion, targets, validateBuildInfo, validateIdentity, validateReleaseDirectory, validateTag } from "./release.mjs";

const id = { version: "0.8.0-canary.1", revision: "0123456789abcdef0123456789abcdef01234567" };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "cottontail-release-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, "types"));
  await mkdir(path.join(directory, "vendors", "quickjs"), { recursive: true });
  await writeFile(path.join(directory, "types", "index.d.ts"), "declare const cottontail: string;\n");
  await writeFile(path.join(directory, "LICENSE"), "Cottontail fixture license\n");
  await writeFile(path.join(directory, "vendors", "quickjs", "LICENSE"), "QuickJS fixture license\n");
  const binary = path.join(directory, "binary");
  await writeFile(binary, Buffer.from([0, 127, 255, 1, 2, 3]));
  const output = path.join(directory, "artifacts");
  const packageOne = target => packageTarget({ directory, output, binary, ...id, target,
    buildInfo: { schemaVersion: 1, ...id, target, engine: "0.15.1" } });
  return { directory, output, binary, packageOne };
}

test("source version and tag must identify one release", async t => {
  const { directory } = await fixture(t);
  await writeFile(path.join(directory, "build.zig.zon"), '.{\n .version = "0.8.0-canary.1",\n}\n');
  assert.equal(await sourceVersion(directory), id.version);
  assert.deepEqual(validateIdentity(id), id);
  validateTag("v0.8.0-canary.1", id.version);
  assert.throws(() => validateTag("v0.8.0", id.version), /does not match/);
  assert.throws(() => validateIdentity({ ...id, revision: "0123456" }), /full Git/);
  for (const version of ["", "v0.8.0", "0.8", "01.8.0", "../latest", "0.8.0\n"]) {
    assert.throws(() => validateIdentity({ ...id, version }), /Invalid release version/);
  }
  await writeFile(path.join(directory, "build.zig.zon"), '.version = "0.8.0"\n.version = "0.9.0"\n');
  await assert.rejects(sourceVersion(directory), /one release version/);
});

test("packages are deterministic USTAR archives with the public flat layout", async t => {
  const f = await fixture(t);
  for (const target of ["macos-arm64", "windows-arm64"]) {
    const asset = await f.packageOne(target);
    assert.equal(asset.fileName, archiveName(id.version, target));
    const filename = path.join(f.output, asset.fileName);
    const bytes = await readFile(filename);
    assert.equal(asset.sha256, digest(bytes));
    assert.equal(asset.size, bytes.length);
    assert.deepEqual(await f.packageOne(target), asset, "retries produce identical bytes");
    const tar = gunzipSync(bytes);
    const members = [];
    for (let offset = 0; tar[offset] !== 0; ) {
      const header = tar.subarray(offset, offset + 512);
      const name = header.subarray(0, 100).toString().replace(/\0.*$/, "");
      const size = Number.parseInt(header.subarray(124, 136).toString(), 8);
      assert.equal(header.subarray(257, 263).toString(), "ustar\0");
      assert.equal(header[156], 48, "only ordinary USTAR files, no PAX entries");
      members.push(name);
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    assert.deepEqual(members, [asset.executable, "build.json", "LICENSE", "QUICKJS-LICENSE", "types/index.d.ts"]);
    const extracted = path.join(f.directory, target);
    await mkdir(extracted);
    execFileSync("tar", ["-xzf", filename, "-C", extracted]);
    assert.deepEqual(await readFile(path.join(extracted, asset.executable)), await readFile(f.binary));
    assert.equal(await readFile(path.join(extracted, "types", "index.d.ts"), "utf8"), "declare const cottontail: string;\n");
    assert.equal(await readFile(path.join(extracted, "QUICKJS-LICENSE"), "utf8"), "QuickJS fixture license\n");
    assert.equal((await stat(path.join(extracted, asset.executable))).mode & 0o777, 0o755);
    validateBuildInfo(JSON.parse(await readFile(path.join(extracted, "build.json"), "utf8")), { ...id, target });
  }
});

test("packaging rejects an executable from another version, revision, or target", async t => {
  const f = await fixture(t);
  const target = "linux-arm64";
  const buildInfo = { schemaVersion: 1, ...id, target };
  for (const change of [{ version: "0.7.0" }, { revision: "f".repeat(40) }, { target: "linux-x64" }, { schemaVersion: 2 }]) {
    await assert.rejects(packageTarget({ ...f, ...id, target, buildInfo: { ...buildInfo, ...change } }), /does not match/);
  }
  assert.throws(() => archiveName(id.version, "linux-riscv64"), /Unknown release target/);
});

test("assembly requires six matching archives and publishes exact checksums", async t => {
  const f = await fixture(t);
  await f.packageOne("macos-arm64");
  await assert.rejects(assembleRelease({ directory: f.output, ...id }), /ENOENT/);
  for (const target of Object.keys(targets)) await f.packageOne(target);
  const manifest = await assembleRelease({ directory: f.output, ...id });
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.version, id.version);
  assert.equal(manifest.revision, id.revision);
  assert.deepEqual(Object.keys(manifest.assets), Object.keys(targets));
  const { files } = await validateReleaseDirectory(f.output);
  assert.equal(files.length, 8);
  const checksumLines = (await readFile(path.join(f.output, "SHA256SUMS"), "utf8")).trim().split("\n");
  for (const line of checksumLines) {
    const [sha, name] = line.split("  ");
    assert.equal(sha, digest(await readFile(path.join(f.output, name))));
  }
  await writeFile(path.join(f.output, manifest.assets["windows-x64"].fileName), "incomplete archive");
  await assert.rejects(assembleRelease({ directory: f.output, ...id }), /Archive verification failed for windows-x64/);
  await assert.rejects(validateReleaseDirectory(f.output), /Archive verification failed for windows-x64/);
});

test("assembly rejects mixed source revisions and manifest checksum drift", async t => {
  const f = await fixture(t);
  for (const target of Object.keys(targets)) await f.packageOne(target);
  const metadataPath = path.join(f.output, "linux-x64.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  await writeFile(metadataPath, JSON.stringify({ ...metadata, revision: "a".repeat(40) }));
  await assert.rejects(assembleRelease({ directory: f.output, ...id }), /Mismatched release metadata for linux-x64/);
  await writeFile(metadataPath, JSON.stringify(metadata));
  await assembleRelease({ directory: f.output, ...id });
  await writeFile(path.join(f.output, "SHA256SUMS"), "stale checksums\n");
  await assert.rejects(validateReleaseDirectory(f.output), /checksum list does not match/);
});

test("publishing completes a draft once, verifies retries, and preserves existing assets", async t => {
  const f = await fixture(t);
  for (const target of Object.keys(targets)) await f.packageOne(target);
  await assembleRelease({ directory: f.output, ...id });
  const remote = path.join(f.directory, "remote");
  await mkdir(remote);
  const gh = path.join(f.directory, "gh");
  await writeFile(gh, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const remote = process.env.RELEASE_TEST_REMOTE;
const stateFile = path.join(remote, 'state.json');
const option = key => args[args.indexOf(key) + 1];
fs.appendFileSync(path.join(remote, 'calls.jsonl'), JSON.stringify(args) + '\\n');
let state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : null;
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
if (args[0] !== 'release') throw Error('Expected release command');
switch (args[1]) {
 case 'view':
   if (!state) { console.error('release not found'); process.exit(1); }
   console.log(JSON.stringify(state)); break;
 case 'create':
   if (state) throw Error('release already exists');
   state = { tagName: args[2], isDraft: true, assets: [] }; save(); break;
 case 'upload': {
   if (!state.isDraft) throw Error('Cannot upload to a published release');
   const name = path.basename(args[3]);
   if (state.assets.some(asset => asset.name === name)) throw Error('Cannot replace an asset');
   fs.copyFileSync(args[3], path.join(remote, name)); state.assets.push({ name }); save(); break;
 }
 case 'download': fs.copyFileSync(path.join(remote, option('--pattern')), path.join(option('--dir'), option('--pattern'))); break;
 case 'edit': state.isDraft = false; save(); break;
 default: throw Error('Unexpected command: ' + args.join(' '));
}
`);
  await chmod(gh, 0o755);
  const options = { gh, environment: { ...process.env, RELEASE_TEST_REMOTE: remote,
    GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: `v${id.version}` } };
  await publish(f.output, id, options);
  let calls = (await readFile(path.join(remote, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  const create = calls.find(args => args[1] === "create");
  for (const flag of ["--verify-tag", "--draft", "--latest=false", "--prerelease"]) assert.ok(create.includes(flag));
  assert.equal(calls.filter(args => args[1] === "upload").length, 8);
  assert.ok(calls.at(-1).includes("--draft=false"));
  const initialCalls = calls.length;
  await publish(f.output, id, options);
  calls = (await readFile(path.join(remote, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse).slice(initialCalls);
  assert.equal(calls.filter(args => args[1] === "download").length, 8);
  assert.ok(calls.every(args => ["view", "download"].includes(args[1])));
  await writeFile(path.join(remote, "release.json"), "different existing manifest");
  await assert.rejects(publish(f.output, id, options), /Existing release asset differs: release.json/);
  await assert.rejects(publish(f.output, id, { ...options, environment: { ...options.environment, GITHUB_REF_TYPE: "branch" } }), /requires a release tag/);
  await writeFile(path.join(remote, "state.json"), JSON.stringify({ isDraft: false, assets: [] }));
  await assert.rejects(publish(f.output, id, options), /Published release is missing release.json/);
});
