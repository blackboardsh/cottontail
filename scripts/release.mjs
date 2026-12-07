#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

export const repository = "blackboardsh/cottontail";
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const targets = Object.freeze({
  "macos-x64": { platform: "darwin", arch: "x64", zig: "x86_64-macos.14.0-none", executable: "cottontail" },
  "macos-arm64": { platform: "darwin", arch: "arm64", zig: "aarch64-macos.14.0-none", executable: "cottontail" },
  "linux-x64": { platform: "linux", arch: "x64", zig: "x86_64-linux-musl", executable: "cottontail" },
  "linux-arm64": { platform: "linux", arch: "arm64", zig: "aarch64-linux-musl", executable: "cottontail" },
  "windows-x64": { platform: "win32", arch: "x64", zig: "x86_64-windows-gnu", executable: "cottontail.exe" },
  "windows-arm64": { platform: "win32", arch: "arm64", zig: "aarch64-windows-gnu", executable: "cottontail.exe" },
});
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const json = value => JSON.stringify(value, null, 2) + "\n";

export function validateIdentity({ version, revision }) {
  if (typeof version !== "string" || !semver.test(version)) throw new Error(`Invalid release version: ${version}`);
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision)) throw new Error("Release revision must be a full Git commit hash");
  return { version, revision };
}

export async function sourceVersion(directory = root) {
  const source = await readFile(path.join(directory, "build.zig.zon"), "utf8");
  const matches = [...source.matchAll(/^\s*\.version\s*=\s*"([^"]+)"/gm)];
  if (matches.length !== 1 || !semver.test(matches[0][1])) throw new Error("Expected one release version in build.zig.zon");
  return matches[0][1];
}

export function validateTag(tag, version) {
  if (tag !== `v${version}`) throw new Error(`Release tag ${tag} does not match source version v${version}`);
}

export function targetInfo(target) {
  const info = targets[target];
  if (!info) throw new Error(`Unknown release target: ${target}`);
  return info;
}

export function archiveName(version, target) {
  targetInfo(target);
  if (!semver.test(version)) throw new Error("Invalid release version");
  return `cottontail-${version}-${target}.tar.gz`;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed (${result.signal ?? result.status})`);
}

async function identity() {
  const version = await sourceVersion();
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  validateIdentity({ version, revision });
  if (process.env.GITHUB_REF_TYPE === "tag") {
    validateTag(process.env.GITHUB_REF_NAME, version);
    run("git", ["merge-base", "--is-ancestor", revision, "origin/main"]);
  }
  return { version, revision };
}

function buildPrefix(target) { return path.join(root, "zig-out", "targets", target); }
function binaryPath(target) { return path.join(buildPrefix(target), "bin", targetInfo(target).executable); }
const releaseDirectory = path.join(root, "zig-out", "releases");

export function validateBuildInfo(info, { version, revision, target }) {
  validateIdentity({ version, revision });
  targetInfo(target);
  if (info?.schemaVersion !== 1 || info.version !== version || info.revision !== revision || info.target !== target) {
    throw new Error(`Built executable does not match ${version}/${revision}/${target}`);
  }
}

// Fixed USTAR headers and gzip timestamps make retries produce identical archives.
// The small, fixed file set needs no platform-specific tar command or PAX records.
function tarEntry(name, bytes, mode = 0o644) {
  const header = Buffer.alloc(512);
  const octal = (value, width) => value.toString(8).padStart(width - 1, "0") + "\0";
  header.write(name, 0, 100, "utf8");
  header.write(octal(mode, 8), 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii");
  header.write(octal(0, 8), 116, 8, "ascii");
  header.write(octal(bytes.length, 12), 124, 12, "ascii");
  header.write(octal(0, 12), 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return [header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512)];
}

export async function packageTarget({ directory = root, output = releaseDirectory, binary, version, revision, target, buildInfo }) {
  const info = targetInfo(target);
  validateBuildInfo(buildInfo, { version, revision, target });
  await mkdir(output, { recursive: true });
  const [executable, declarations, license, quickjsLicense] = await Promise.all([
    readFile(binary), readFile(path.join(directory, "types", "index.d.ts")),
    readFile(path.join(directory, "LICENSE")), readFile(path.join(directory, "vendors", "quickjs", "LICENSE")),
  ]);
  const bytes = gzipSync(Buffer.concat([
    ...tarEntry(info.executable, executable, 0o755),
    ...tarEntry("build.json", Buffer.from(json(buildInfo))),
    ...tarEntry("LICENSE", license),
    ...tarEntry("QUICKJS-LICENSE", quickjsLicense),
    ...tarEntry("types/index.d.ts", declarations),
    Buffer.alloc(1024),
  ]), { level: 9 });
  const fileName = archiveName(version, target);
  await writeFile(path.join(output, fileName), bytes);
  const asset = { fileName, sha256: sha256(bytes), size: bytes.length, executable: info.executable };
  await writeFile(path.join(output, `${target}.json`), json({ schemaVersion: 1, version, revision, target, ...asset }));
  return asset;
}

export async function assembleRelease({ directory = releaseDirectory, version, revision }) {
  validateIdentity({ version, revision });
  const assets = {};
  for (const target of Object.keys(targets)) {
    const metadata = JSON.parse(await readFile(path.join(directory, `${target}.json`), "utf8"));
    const expectedName = archiveName(version, target);
    if (metadata.schemaVersion !== 1 || metadata.version !== version || metadata.revision !== revision || metadata.target !== target ||
        metadata.fileName !== expectedName || metadata.executable !== targets[target].executable) {
      throw new Error(`Mismatched release metadata for ${target}`);
    }
    const bytes = await readFile(path.join(directory, expectedName));
    const digest = sha256(bytes);
    if (metadata.sha256 !== digest || metadata.size !== bytes.length) throw new Error(`Archive verification failed for ${target}`);
    assets[target] = { fileName: expectedName, sha256: digest, size: bytes.length, executable: metadata.executable };
  }
  const manifest = { schemaVersion: 1, version, revision, assets };
  await writeFile(path.join(directory, "release.json"), json(manifest));
  const manifestBytes = await readFile(path.join(directory, "release.json"));
  const sums = Object.values(assets).map(asset => `${asset.sha256}  ${asset.fileName}`);
  sums.push(`${sha256(manifestBytes)}  release.json`);
  await writeFile(path.join(directory, "SHA256SUMS"), sums.join("\n") + "\n");
  return manifest;
}

export async function validateReleaseDirectory(directory) {
  const manifest = JSON.parse(await readFile(path.join(directory, "release.json"), "utf8"));
  validateIdentity(manifest);
  if (manifest.schemaVersion !== 1 || JSON.stringify(Object.keys(manifest.assets).sort()) !== JSON.stringify(Object.keys(targets).sort())) {
    throw new Error("Release manifest must contain all six targets");
  }
  const files = ["release.json", "SHA256SUMS"];
  for (const [target, asset] of Object.entries(manifest.assets)) {
    if (asset.fileName !== archiveName(manifest.version, target) || asset.executable !== targets[target].executable) throw new Error(`Invalid asset for ${target}`);
    const data = await readFile(path.join(directory, asset.fileName));
    if (data.length !== asset.size || sha256(data) !== asset.sha256) throw new Error(`Archive verification failed for ${target}`);
    files.push(asset.fileName);
  }
  const sums = await readFile(path.join(directory, "SHA256SUMS"), "utf8");
  const expectedSums = Object.values(manifest.assets).map(asset => `${asset.sha256}  ${asset.fileName}`);
  expectedSums.push(`${sha256(await readFile(path.join(directory, "release.json")))}  release.json`);
  if (sums !== expectedSums.join("\n") + "\n") throw new Error("Release checksum list does not match the manifest");
  return { manifest, files };
}

export async function publish(directory, expected, { gh = "gh", environment = process.env } = {}) {
  const { manifest, files } = await validateReleaseDirectory(directory);
  if (manifest.version !== expected.version || manifest.revision !== expected.revision) throw new Error("Release identity differs from the checkout");
  const tag = `v${manifest.version}`;
  validateTag(environment.GITHUB_REF_NAME, manifest.version);
  if (environment.GITHUB_REF_TYPE !== "tag") throw new Error("Publishing requires a release tag workflow");
  const viewArgs = ["release", "view", tag, "--repo", repository, "--json", "isDraft,assets,tagName"];
  const query = spawnSync(gh, viewArgs, { encoding: "utf8", cwd: root, env: environment });
  if (query.error) throw query.error;
  let release;
  if (query.status === 0) release = JSON.parse(query.stdout);
  else if (query.status !== 1 || query.stderr.trim() !== "release not found") throw new Error(query.stderr || "Cannot read existing release");
  if (!release) {
    const notesFile = path.join(directory, "release-notes.txt");
    await writeFile(notesFile, `QuickJS workflow runtime ${manifest.version}.\n\nSource revision: ${manifest.revision}\n\nSix native targets include the executable, runtime declarations, licenses, and build metadata. Download release.json or SHA256SUMS to verify the archives. Legacy Cottontail artifacts and channels are unchanged.\n`);
    run(gh, ["release", "create", tag, "--repo", repository, "--verify-tag", "--draft", "--latest=false",
      ...(manifest.version.includes("-") ? ["--prerelease"] : []), "--title", `Cottontail ${manifest.version}`, "--notes-file", notesFile], { env: environment });
    release = JSON.parse(execFileSync(gh, viewArgs, { encoding: "utf8", cwd: root, env: environment }));
  }
  const remoteNames = new Set(release.assets.map(asset => asset.name));
  const download = await mkdtemp(path.join(tmpdir(), "cottontail-existing-release-"));
  try {
    for (const name of files) {
      if (remoteNames.has(name)) {
        run(gh, ["release", "download", tag, "--repo", repository, "--pattern", name, "--dir", download], { env: environment });
        const [local, remote] = await Promise.all([readFile(path.join(directory, name)), readFile(path.join(download, name))]);
        if (!local.equals(remote)) throw new Error(`Existing release asset differs: ${name}`);
      } else {
        if (!release.isDraft) throw new Error(`Published release is missing ${name}; refusing to modify it`);
        run(gh, ["release", "upload", tag, path.join(directory, name), "--repo", repository], { env: environment });
      }
    }
    if (release.isDraft) run(gh, ["release", "edit", tag, "--repo", repository, "--draft=false", "--latest=false"], { env: environment });
  } finally {
    await rm(download, { recursive: true, force: true });
  }
  console.log(`Published https://github.com/${repository}/releases/tag/${tag}`);
}

async function main() {
  const [command, target] = process.argv.slice(2);
  const id = await identity();
  switch (command) {
    case "validate": {
      console.log(json(id).trim());
      if (process.env.GITHUB_OUTPUT) await writeFile(process.env.GITHUB_OUTPUT, `version=${id.version}\nrevision=${id.revision}\n`, { flag: "a" });
      break;
    }
    case "build": {
      const info = targetInfo(target);
      if (process.platform !== info.platform || process.arch !== info.arch) throw new Error(`Expected native ${info.platform}-${info.arch}, got ${process.platform}-${process.arch}`);
      const zig = path.join(root, "vendors", "zig", process.platform === "win32" ? "zig.exe" : "zig");
      run(zig, ["build", "-Drelease", `-Dtarget=${info.zig}`, `-Dversion=${id.version}`, `-Drevision=${id.revision}`, "--prefix", buildPrefix(target)]);
      break;
    }
    case "test": {
      const info = targetInfo(target);
      const binary = binaryPath(target);
      run(binary, ["tests/release-smoke.js", `${info.platform}-${info.arch}`], { timeout: 60000 });
      if (info.platform !== "win32") run(binary, ["tests/run.js"], { env: { ...process.env, CT_SKIP_NETWORK: "1" }, timeout: 180000 });
      break;
    }
    case "package": {
      const binary = binaryPath(target);
      const buildInfo = JSON.parse(execFileSync(binary, ["--build-info"], { cwd: root, encoding: "utf8", timeout: 10000 }));
      console.log(json(await packageTarget({ binary, ...id, target, buildInfo })).trim());
      break;
    }
    case "assemble": console.log(json(await assembleRelease({ ...id })).trim()); break;
    case "publish": await publish(releaseDirectory, id); break;
    default: throw new Error("Usage: node scripts/release.mjs validate|build <target>|test <target>|package <target>|assemble|publish");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
