// A workflow in the shape Dash Scripts expects.
export default async function (dash) {
  dash.progress("Listing tools", 0, 2);
  const tools = await dash.tools.list();
  console.log("tools:", tools.map(t => t.name));
  const files = await dash.tools.call("dash_files_search", { query: "TODO" });
  dash.progress("Counting", 1, 2);
  const count = new Set(files.matches).size;
  let failedCall = null;
  try { await dash.tools.call("missing_tool"); } catch (e) { failedCall = e.message; }
  dash.progress("Done", 2, 2);
  return { machine: dash.machineId, toolCount: tools.length, count, failedCall };
}
