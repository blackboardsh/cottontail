// cottontail:fs — promise-based file system API with *Sync variants.
import { native } from "cottontail:internal";

const op = kind => (path, arg, options) => native.fsAsync(kind, String(path), arg, options);
const sync = kind => (path, arg, options) => native.fsSync(kind, String(path), arg, options);

const toStat = s => ({
  ...s,
  isFile: () => s.type === "file",
  isDirectory: () => s.type === "directory",
  isSymlink: () => s.type === "symlink",
});

/** Reads a file as bytes. */
export const readFile = path => op("readFile")(path);
/** Reads a file as UTF-8 text. */
export const readText = path => op("readText")(path);
export const readJSON = async path => JSON.parse(await readText(path));
/** Writes string or bytes, replacing the file. Options: { mode }. */
export const writeFile = (path, data, options) => op("writeFile")(path, data, options);
export const writeJSON = (path, value, options) => writeFile(path, JSON.stringify(value, null, 2) + "\n", options);
export const appendFile = (path, data) => op("appendFile")(path, data);
/** Creates a directory. Options: { recursive }. */
export const mkdir = (path, options) => op("mkdir")(path, undefined, options);
/** Lists a directory: [{ name, type: "file" | "directory" | "symlink" | "other" }]. */
export const readDir = path => op("readDir")(path);
export const stat = async path => toStat(await op("stat")(path));
export const lstat = async path => toStat(await op("lstat")(path));
export const exists = path => op("exists")(path);
/** Removes a file or empty directory. Options: { recursive } removes trees. */
export const remove = (path, options) => op("remove")(path, undefined, options);
export const rename = (from, to) => op("rename")(from, String(to));
export const copyFile = (from, to) => op("copyFile")(from, String(to));
export const realPath = path => op("realPath")(path);
export const chmod = (path, mode) => op("chmod")(path, undefined, { mode });
/** Creates a fresh private directory under the system temp dir. */
export const makeTempDir = (prefix = "cottontail-") => op("makeTempDir")(prefix);

export const readFileSync = path => sync("readFile")(path);
export const readTextSync = path => sync("readText")(path);
export const writeFileSync = (path, data, options) => sync("writeFile")(path, data, options);
export const appendFileSync = (path, data) => sync("appendFile")(path, data);
export const mkdirSync = (path, options) => sync("mkdir")(path, undefined, options);
export const readDirSync = path => sync("readDir")(path);
export const statSync = path => toStat(sync("stat")(path));
export const existsSync = path => sync("exists")(path);
export const removeSync = (path, options) => sync("remove")(path, undefined, options);
export const renameSync = (from, to) => sync("rename")(from, String(to));
