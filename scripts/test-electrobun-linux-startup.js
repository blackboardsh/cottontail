#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'linux') {
  console.log('Linux native startup environment regression requires Linux.');
  process.exit(0);
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const binary = resolve(process.argv[2] || join(root, 'zig-out/bin/cottontail'));
assert.ok(existsSync(binary), `Cottontail binary is missing: ${binary}`);
const directory = mkdtempSync(join(tmpdir(), 'cottontail-linux-startup-'));
const core = join(directory, 'libElectrobunCore.so');
const probe = join(directory, 'startup-probe.so');
const fixture = join(root, 'tests/native/electrobun_linux_startup.c');
const script = join(directory, 'startup.js');
const workerScript = join(directory, 'worker.js');
const stateDirectory = join(directory, 'state');
const cacheDirectory = join(directory, 'cache');
// Source-directory entry names participate in launcher cache validation. Put
// changing markers below a directory that already exists before the cold run.
mkdirSync(stateDirectory);
mkdirSync(cacheDirectory);

function cacheSnapshot() {
  const cacheRoot = join(cacheDirectory, 'cottontail/cache');
  const names = readdirSync(cacheRoot).filter(name => name.endsWith('.manifest') || name.endsWith('.mjs.jsc')).sort();
  assert(names.some(name => name.endsWith('.manifest')), 'Cold run must publish a launcher manifest');
  assert(names.some(name => name.endsWith('.mjs.jsc')), 'Cold run must generate bytecode');
  return names.map(name => {
    const info = statSync(join(cacheRoot, name), { bigint: true });
    return { name, size: info.size, modified: info.mtimeNs };
  });
}

function requireStatus(result, expected) {
  assert.ifError(result.error);
  assert.equal(result.status, expected, `signal=${result.signal}\n${result.stdout}\n${result.stderr}`);
}

function environment(name, explicitOptions, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('JSC_') || key.startsWith('COTTONTAIL_ELECTROBUN_') ||
        key.startsWith('COTTONTAIL_TEST_') || key === 'COTTONTAIL_KEEP_TEMP' ||
        key === 'COTTONTAIL_RUNTIME_MODULES_DIR' || key === 'LD_PRELOAD') delete env[key];
  }
  return {
    ...env,
    COTTONTAIL_ELECTROBUN_DIST: directory,
    COTTONTAIL_TMP_DIR: cacheDirectory,
    COTTONTAIL_TEST_NATIVE_STARTED: join(stateDirectory, `${name}.native`),
    COTTONTAIL_TEST_SCRIPT_DONE: join(stateDirectory, `${name}.done`),
    ...(explicitOptions ? {
      COTTONTAIL_TEST_EXPLICIT_OPTIONS: '1',
      JSC_useExplicitResourceManagement: 'false',
      JSC_useAsyncStackTrace: 'false',
      JSC_useDFGJIT: 'false',
    } : {}),
    ...extra,
  };
}

async function instrumented(env) {
  const child = spawn(binary, [script], {
    cwd: directory, env: { ...env, LD_PRELOAD: probe },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '', events = '', released = false;
  let releaseTimer;
  child.stdout.on('data', chunk => stdout += chunk);
  child.stderr.on('data', chunk => stderr += chunk);
  child.stdio[4].on('error', () => {});
  child.stdio[3].on('data', chunk => {
    events += chunk;
    if (!released && events.includes('option-held\n')) {
      released = true;
      // Hold the real mutation while the main thread can reach the tiny Core
      // fixture. The event gate, not a delay, must prevent Core from entering.
      releaseTimer = setTimeout(() => child.stdio[4].end('x'), 250);
    }
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (status, signal) => resolve({ status, signal }));
    });
    return { ...result, stdout, stderr, events };
  } finally {
    clearTimeout(timeout);
    clearTimeout(releaseTimer);
  }
}

try {
  for (const [output, flags] of [[core, ['-DFIXTURE_CORE']], [probe, []]]) {
    requireStatus(spawnSync('cc', ['-shared', '-fPIC', '-pthread', ...flags, fixture, '-ldl', '-o', output],
      { encoding: 'utf8', timeout: 30_000 }), 0);
  }
  writeFileSync(workerScript, `import { parentPort } from 'node:worker_threads'; parentPort.postMessage('ready');`);
  writeFileSync(script, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { Worker } from 'node:worker_threads';
    try {
      const deadline = Date.now() + 15000;
      while (!existsSync(process.env.COTTONTAIL_TEST_NATIVE_STARTED)) {
        if (Date.now() > deadline) throw new Error('Native main thread never started');
        await Bun.sleep(5);
      }
      const worker = new Worker(${JSON.stringify(workerScript)});
      await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
      await worker.terminate();
      console.log('Linux native startup environment passed');
    } finally {
      writeFileSync(process.env.COTTONTAIL_TEST_SCRIPT_DONE, 'done');
    }
  `);

  for (const [explicitOptions, status] of [[false, 0], [true, 9]]) {
    // Prime the real launcher cache. Its warm path creates the first VM on the
    // script thread, which is exactly the restart path that previously crashed.
    requireStatus(spawnSync(binary, [script], { cwd: directory, env: environment(`prime-${status}`, explicitOptions),
      encoding: 'utf8', timeout: 30_000 }), 0);
    const primedCache = cacheSnapshot();
    const env = environment(`ordered-${status}`, explicitOptions, { COTTONTAIL_TEST_CORE_STATUS: String(status) });
    const result = await instrumented(env);
    requireStatus(result, status);
    assert.deepEqual(cacheSnapshot(), primedCache, 'Instrumented launch must reuse the primed bytecode and manifest');
    assert.match(result.stdout, /Linux native startup environment passed/);
    assert.match(result.events, /option-held\noption-released\nnative-start\n/,
      `Native startup overlapped the blocked option mutation:\n${result.events}`);
    assert.doesNotMatch(result.events, /late-option-mutation/,
      'Later Worker VM creation must not mutate JSC environment options');
    assert.equal(readFileSync(env.COTTONTAIL_TEST_SCRIPT_DONE, 'utf8'), 'done');
  }

  // Fail a real environment snapshot allocation during warm runtime creation.
  // The main thread must receive failure, skip native initialization, and join.
  const failedEnv = environment('init-failed', true, { COTTONTAIL_TEST_FAIL_OPTION_COPY: '1' });
  const failed = await instrumented(failedEnv);
  requireStatus(failed, 1);
  assert.match(failed.events, /option-copy-failed/);
  assert.doesNotMatch(failed.events, /native-start/);
  assert.match(failed.stderr, /failed to initialize the embedded JavaScriptCore runtime/);
  assert.equal(existsSync(failedEnv.COTTONTAIL_TEST_NATIVE_STARTED), false);
  assert.equal(existsSync(failedEnv.COTTONTAIL_TEST_SCRIPT_DONE), false);
  console.log('Linux native initialization waits for restored JSC options; Worker creation, explicit options, exit status, and initialization failure passed.');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
