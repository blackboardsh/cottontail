// cottontail:module — evaluate module source held in memory.
//
//   import { evaluate } from "cottontail:module";
//   const mod = await evaluate(source, { name: "workflow:daily-report" });
//   await mod.default(context);
//
// The name appears in stack traces and import.meta.url and must be unique per
// evaluation. In-memory modules may import cottontail:* modules, absolute
// paths and packages, but not relative paths.
import { native } from "cottontail:internal";

let counter = 0;
const used = new Set();

export async function evaluate(source, { name } = {}) {
  let id = name ? String(name) : `module:${++counter}`;
  if (used.has(id)) id = `${id}#${++counter}`;
  used.add(id);
  const { promise, namespace } = native.moduleEvaluate(String(source), id);
  await promise;
  return namespace;
}
