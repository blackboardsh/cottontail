// Runs every tests/*.test.js file in its own cottontail process.
import { readDir } from "cottontail:fs";
import { run, execPath, args, exit } from "cottontail:process";
import { join } from "cottontail:path";

const dir = import.meta.dirname;
const filter = args[0];
const files = (await readDir(dir))
  .filter(e => e.type === "file" && e.name.endsWith(".test.js") && (!filter || e.name.includes(filter)))
  .map(e => e.name)
  .sort();

if (files.length === 0) {
  console.error(`No test files matched${filter ? ` ${JSON.stringify(filter)}` : ""}.`);
  exit(1);
}

let failed = 0;
for (const name of files) {
  console.log(`\n${name}`);
  const result = await run([execPath, join(dir, name)], { cwd: dir, timeout: 60000 });
  console.log(result.stdout.trimEnd());
  if (result.stderr.trim()) console.log(result.stderr.trimEnd());
  if (!result.success) {
    failed++;
    console.error(`${name}: ${result.signal ? `terminated by ${result.signal} (file timeout: 60s)` : `exited with code ${result.code}`}`);
  }
}
console.log(`\n${files.length - failed}/${files.length} test files passed`);
if (failed) exit(1);
