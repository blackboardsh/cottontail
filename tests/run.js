// Runs every tests/*.test.js file in its own cottontail process.
import { readDir } from "cottontail:fs";
import { run, execPath, args } from "cottontail:process";
import { join } from "cottontail:path";

const dir = import.meta.dirname;
const filter = args[0];
const files = (await readDir(dir))
  .filter(e => e.type === "file" && e.name.endsWith(".test.js") && (!filter || e.name.includes(filter)))
  .map(e => e.name)
  .sort();

let failed = 0;
for (const name of files) {
  console.log(`\n${name}`);
  const result = await run([execPath, join(dir, name)], { cwd: dir, timeout: 60000 });
  console.log(result.stdout.trimEnd());
  if (result.stderr.trim()) console.log(result.stderr.trimEnd());
  if (!result.success) failed++;
}
console.log(`\n${files.length - failed}/${files.length} test files passed`);
if (failed) (await import("cottontail:process")).exit(1);
