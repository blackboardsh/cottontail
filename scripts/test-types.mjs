// Requires TypeScript 5.9.3 or newer. TYPESCRIPT_PATH may name its package
// directory or lib/typescript.js; no package install is needed in this repository.
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let ts;
try {
  ts = require(process.env.TYPESCRIPT_PATH ? resolve(process.env.TYPESCRIPT_PATH) : "typescript");
} catch (error) {
  console.error("TypeScript is required. Install typescript@5.9.3 and set TYPESCRIPT_PATH to its package directory.");
  process.exit(1);
}

const configPath = resolve(root, "tests/types/tsconfig.json");
const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
const config = ts.parseJsonConfigFileContent(configFile.config ?? {}, ts.sys, dirname(configPath));
const program = ts.createProgram(config.fileNames, config.options);
const diagnostics = [
  ...(configFile.error ? [configFile.error] : []),
  ...config.errors,
  ...ts.getPreEmitDiagnostics(program),
];
if (diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: name => name,
    getCurrentDirectory: () => root,
    getNewLine: () => "\n",
  }));
  process.exit(1);
}
console.log(`Cottontail public API declarations passed (TypeScript ${ts.version}, ES2022, no DOM/Node/Bun ambient types).`);
