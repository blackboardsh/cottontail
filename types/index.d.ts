// Cottontail public runtime APIs. Load with lib: ["ES2022"] and types: [].
// This file is standalone and does not require DOM, Node.js, or Bun declarations.
// ECMAScript built-ins come from TypeScript's standard library; declarations here
// cover Cottontail's host APIs, not every API from a browser or another runtime.

type BufferSource = ArrayBuffer | ArrayBufferView;

/** QuickJS error used for engine limits, such as stack exhaustion. */
declare class InternalError extends Error {
  constructor(message?: string, options?: ErrorOptions);
}

interface ImportMeta {
  readonly url: string;
  readonly filename: string;
  readonly dirname: string;
  readonly main: boolean;
}

declare function setTimeout<Args extends unknown[]>(callback: (...args: Args) => void, delay?: number, ...args: Args): number;
declare function setInterval<Args extends unknown[]>(callback: (...args: Args) => void, delay?: number, ...args: Args): number;
declare function setImmediate<Args extends unknown[]>(callback: (...args: Args) => void, ...args: Args): number;
declare function clearTimeout(handle?: number): void;
declare function clearInterval(handle?: number): void;
declare function clearImmediate(handle?: number): void;
declare function queueMicrotask(callback: () => void): void;
/** Clones data; transfer lists are not supported. */
declare function structuredClone<T>(value: T): T;

interface Console {
  log(...data: unknown[]): void;
  info(...data: unknown[]): void;
  debug(...data: unknown[]): void;
  warn(...data: unknown[]): void;
  error(...data: unknown[]): void;
  trace(...data: unknown[]): void;
  dir(value: unknown): void;
  assert(condition: unknown, ...data: unknown[]): void;
  count(label?: string): void;
  countReset(label?: string): void;
  time(label?: string): void;
  timeLog(label?: string, ...data: unknown[]): void;
  timeEnd(label?: string): void;
  group(...data: unknown[]): void;
  groupCollapsed(...data: unknown[]): void;
  groupEnd(): void;
  table(data: unknown): void;
}
declare var console: Console;
declare var performance: { now(): number; readonly timeOrigin: number };
declare var navigator: {
  readonly userAgent: string;
  readonly platform: string;
  readonly hardwareConcurrency: 1;
  readonly language: "en-US";
};

declare module "cottontail:fs" {
  export type FileType = "file" | "directory" | "symlink" | "other";
  export interface DirEntry { name: string; type: FileType; }
  export interface FileStat {
    type: FileType;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    atimeMs: number | null;
    mode: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymlink(): boolean;
  }
  export interface WriteOptions { mode?: number; }
  export interface RecursiveOptions { recursive?: boolean; }
  export function readFile(path: string): Promise<Uint8Array>;
  export function readText(path: string): Promise<string>;
  export function readJSON<T = unknown>(path: string): Promise<T>;
  export function writeFile(path: string, data: string | BufferSource, options?: WriteOptions): Promise<void>;
  export function writeJSON(path: string, value: unknown, options?: WriteOptions): Promise<void>;
  export function appendFile(path: string, data: string | BufferSource): Promise<void>;
  export function mkdir(path: string, options?: RecursiveOptions): Promise<void>;
  export function readDir(path: string): Promise<DirEntry[]>;
  export function stat(path: string): Promise<FileStat>;
  export function lstat(path: string): Promise<FileStat>;
  export function exists(path: string): Promise<boolean>;
  export function remove(path: string, options?: RecursiveOptions): Promise<void>;
  export function rename(from: string, to: string): Promise<void>;
  export function copyFile(from: string, to: string): Promise<void>;
  export function realPath(path: string): Promise<string>;
  export function chmod(path: string, mode: number): Promise<void>;
  export function makeTempDir(prefix?: string): Promise<string>;
  export function readFileSync(path: string): Uint8Array;
  export function readTextSync(path: string): string;
  export function writeFileSync(path: string, data: string | BufferSource, options?: WriteOptions): void;
  export function appendFileSync(path: string, data: string | BufferSource): void;
  export function mkdirSync(path: string, options?: RecursiveOptions): void;
  export function readDirSync(path: string): DirEntry[];
  export function statSync(path: string): FileStat;
  export function existsSync(path: string): boolean;
  export function removeSync(path: string, options?: RecursiveOptions): void;
  export function renameSync(from: string, to: string): void;
}

declare module "cottontail:path" {
  export const sep: "/";
  export const delimiter: ":" | ";";
  export interface ParsedPath { root: string; dir: string; base: string; ext: string; name: string; }
  export function isAbsolute(path: string): boolean;
  export function normalize(path: string): string;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function dirname(path: string): string;
  export function basename(path: string, ext?: string): string;
  export function extname(path: string): string;
  export function relative(from: string, to: string): string;
  export function parse(path: string): ParsedPath;
  export function format(path: Partial<ParsedPath>): string;
  export function toFileURL(path: string): URL;
  export function fromFileURL(url: string | URL): string;
}

declare module "cottontail:process" {
  /** Full command line, including executable and script. */
  export const argv: readonly string[];
  /** Arguments after the script, or after the eval source. */
  export const args: readonly string[];
  /** Mutable environment used by default for newly spawned processes. */
  export const env: Record<string, string | undefined>;
  export const platform: "darwin" | "linux" | "win32";
  export const arch: "arm64" | "x64";
  export const pid: number;
  export const execPath: string;
  export const version: string;
  export const versions: Readonly<{ cottontail: string; quickjs: string; revision: string }>;
  export function cwd(): string;
  export function exit(code?: number): never;
  export interface StandardOutput {
    readonly isTTY: boolean;
    write(data: string | BufferSource): boolean;
    readonly writable: WritableStream<string | BufferSource>;
  }
  export const stdin: Cottontail.ByteStream & { readonly isTTY: boolean };
  export const stdout: StandardOutput;
  export const stderr: StandardOutput;
  export type StdioMode = "pipe" | "inherit" | "ignore";
  export interface SpawnOptions {
    cwd?: string;
    env?: Record<string, string | undefined>;
    stdin?: StdioMode;
    stdout?: StdioMode;
    stderr?: StdioMode;
  }
  export interface ExitStatus { code: number | null; signal: string | null; success: boolean; }
  export class Subprocess {
    private constructor();
    readonly pid: number;
    readonly stdin: Cottontail.ByteSink | null;
    readonly stdout: Cottontail.ByteStream | null;
    readonly stderr: Cottontail.ByteStream | null;
    readonly exited: Promise<ExitStatus>;
    kill(signal?: string): boolean;
  }
  type Pipe<Mode, Default extends StdioMode, Stream> = Mode extends "pipe" ? Stream
    : Mode extends undefined ? Default extends "pipe" ? Stream : null : null;
  type ModeOf<Options, Key extends PropertyKey> = Key extends keyof Options ? Options[Key] : undefined;
  export type Spawned<Options extends SpawnOptions> = Subprocess & {
    readonly stdin: Pipe<ModeOf<Options, "stdin">, "ignore", Cottontail.ByteSink>;
    readonly stdout: Pipe<ModeOf<Options, "stdout">, "pipe", Cottontail.ByteStream>;
    readonly stderr: Pipe<ModeOf<Options, "stderr">, "pipe", Cottontail.ByteStream>;
  };
  /** Defaults to stdin: ignore, stdout/stderr: pipe. Consume or cancel piped output. */
  export function spawn<const Options extends SpawnOptions = {}>(cmd: readonly string[], options?: Options): Spawned<Options>;
  export function spawn<const Options extends SpawnOptions>(options: Options & { cmd: readonly string[] }): Spawned<Options>;
  export interface RunOptions extends Omit<SpawnOptions, "stdin"> {
    input?: string | BufferSource;
    timeout?: number;
    check?: boolean;
  }
  export interface RunResult extends ExitStatus { stdout: string; stderr: string; timedOut: boolean; }
  /** Collects output as text; check rejects with an Error carrying the result fields. */
  export function run(cmd: readonly string[], options?: RunOptions): Promise<RunResult>;
  export function run(options: RunOptions & { cmd: readonly string[] }): Promise<RunResult>;
}

declare module "cottontail:net" {
  export interface ConnectOptions { hostname: string; port: number; tls?: boolean; signal?: AbortSignal; }
  export class Socket {
    private constructor();
    readonly hostname: string;
    readonly port: number;
    readonly tls: boolean;
    readonly closed: Promise<void>;
    readonly readable: Cottontail.ByteStream;
    readonly writable: Cottontail.ByteSink;
    write(data: string | BufferSource): Promise<void>;
    close(): void;
  }
  export function connect(options: ConnectOptions): Promise<Socket>;
}

declare module "cottontail:module" {
  export interface EvaluateOptions { name?: string; }
  /** Evaluate ESM source. Names are made unique; relative imports are unsupported. */
  export function evaluate<T = Record<string, unknown>>(source: string, options?: EvaluateOptions): Promise<T>;
}

// Events and cancellation. Capture/bubbling phases are not implemented.
interface EventInit {
  bubbles?: boolean;
  cancelable?: boolean;
}
interface CustomEventInit<T = unknown> extends EventInit { detail?: T; }
interface EventListener { (event: Event): void; }
interface EventListenerObject { handleEvent(event: Event): void; }
type EventListenerOrEventListenerObject = EventListener | EventListenerObject;
/** capture is accepted but ignored; events do not traverse a DOM tree. */
interface EventListenerOptions { capture?: boolean; }
interface AddEventListenerOptions extends EventListenerOptions { once?: boolean; signal?: AbortSignal; }

declare class DOMException extends Error {
  constructor(message?: string, name?: string);
  readonly code: number;
}
declare class Event {
  constructor(type: string, eventInitDict?: EventInit);
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly defaultPrevented: boolean;
  readonly timeStamp: number;
  readonly target: EventTarget | null;
  readonly currentTarget: EventTarget | null;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}
declare class CustomEvent<T = unknown> extends Event {
  constructor(type: string, eventInitDict?: CustomEventInit<T>);
  readonly detail: T | null;
}
declare class EventTarget {
  constructor();
  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions): void;
  dispatchEvent(event: Event): boolean;
}
declare class AbortSignal extends EventTarget {
  private constructor();
  readonly aborted: boolean;
  readonly reason: unknown;
  onabort: ((this: AbortSignal, event: Event) => unknown) | null;
  throwIfAborted(): void;
  static abort(reason?: unknown): AbortSignal;
  static timeout(milliseconds: number): AbortSignal;
  static any(signals: Iterable<AbortSignal>): AbortSignal;
}
declare class AbortController {
  constructor();
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}
declare function reportError(error: unknown): void;
/** Returning true prevents reportError from rethrowing this callback error. */
declare var onerror: ((error: unknown) => boolean | void) | undefined;

// UTF-8 only; these declarations intentionally omit other decoder encodings.
type TextDecoderEncoding = "utf-8" | "utf8" | "unicode-1-1-utf-8";
interface TextDecoderOptions { fatal?: boolean; ignoreBOM?: boolean; }
interface TextDecodeOptions { stream?: boolean; }
interface TextEncoderEncodeIntoResult { read: number; written: number; }
declare class TextEncoder {
  constructor();
  readonly encoding: "utf-8";
  encode(input?: string): Uint8Array;
  encodeInto(input: string, destination: Uint8Array): TextEncoderEncodeIntoResult;
}
declare class TextDecoder {
  constructor(label?: TextDecoderEncoding, options?: TextDecoderOptions);
  readonly encoding: "utf-8";
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;
  decode(input?: BufferSource, options?: TextDecodeOptions): string;
}
declare function atob(data: string): string;
declare function btoa(data: string): string;

// Default streams of values. BYOB readers and byte-stream controllers are absent.
interface QueuingStrategy<T = unknown> {
  highWaterMark?: number;
  size?: (chunk: T) => number;
}
interface QueuingStrategyInit { highWaterMark: number; }
declare class CountQueuingStrategy {
  constructor(init: QueuingStrategyInit);
  highWaterMark: number;
  size(chunk?: unknown): number;
}
declare class ByteLengthQueuingStrategy {
  constructor(init: QueuingStrategyInit);
  highWaterMark: number;
  size(chunk: { byteLength: number }): number;
}
interface UnderlyingSource<T = unknown> {
  start?(controller: ReadableStreamDefaultController<T>): unknown;
  pull?(controller: ReadableStreamDefaultController<T>): unknown;
  cancel?(reason: unknown): unknown;
}
interface UnderlyingSink<T = unknown> {
  start?(controller: WritableStreamDefaultController): unknown;
  write?(chunk: T, controller: WritableStreamDefaultController): unknown;
  close?(): unknown;
  abort?(reason: unknown): unknown;
}
interface StreamPipeOptions {
  preventClose?: boolean;
  preventAbort?: boolean;
  preventCancel?: boolean;
  signal?: AbortSignal;
}
interface ReadableStreamIteratorOptions { preventCancel?: boolean; }
interface ReadableStreamReadValueResult<T> { done: false; value: T; }
interface ReadableStreamReadDoneResult { done: true; value: undefined; }
type ReadableStreamReadResult<T> = ReadableStreamReadValueResult<T> | ReadableStreamReadDoneResult;
interface ReadableWritablePair<R = unknown, W = unknown> {
  readable: ReadableStream<R>;
  writable: WritableStream<W>;
}

declare class ReadableStreamDefaultController<T = unknown> {
  private constructor();
  readonly desiredSize: number | null;
  enqueue(chunk: T): void;
  close(): void;
  error(error?: unknown): void;
}
declare class ReadableStream<T = unknown> implements AsyncIterable<T> {
  constructor(underlyingSource?: UnderlyingSource<T>, strategy?: QueuingStrategy<T>);
  readonly locked: boolean;
  getReader(): ReadableStreamDefaultReader<T>;
  cancel(reason?: unknown): Promise<void>;
  tee(): [ReadableStream<T>, ReadableStream<T>];
  pipeTo(destination: WritableStream<T>, options?: StreamPipeOptions): Promise<void>;
  pipeThrough<R>(transform: ReadableWritablePair<R, T>, options?: StreamPipeOptions): ReadableStream<R>;
  values(options?: ReadableStreamIteratorOptions): AsyncIterableIterator<T>;
  [Symbol.asyncIterator](options?: ReadableStreamIteratorOptions): AsyncIterableIterator<T>;
  static from<T>(iterable: Iterable<T> | AsyncIterable<T>): ReadableStream<T>;
}
declare class ReadableStreamDefaultReader<T = unknown> {
  constructor(stream: ReadableStream<T>);
  readonly closed: Promise<void>;
  read(): Promise<ReadableStreamReadResult<T>>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock(): void;
}
declare class WritableStreamDefaultController {
  private constructor();
  readonly signal: AbortSignal;
  error(error?: unknown): void;
}
declare class WritableStream<T = unknown> {
  constructor(underlyingSink?: UnderlyingSink<T>, strategy?: QueuingStrategy<T>);
  readonly locked: boolean;
  getWriter(): WritableStreamDefaultWriter<T>;
  abort(reason?: unknown): Promise<void>;
  close(): Promise<void>;
}
declare class WritableStreamDefaultWriter<T = unknown> {
  constructor(stream: WritableStream<T>);
  readonly closed: Promise<void>;
  readonly ready: Promise<void>;
  readonly desiredSize: number | null;
  write(chunk: T): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
  releaseLock(): void;
}
interface TransformStreamDefaultController<T = unknown> {
  readonly desiredSize: number | null;
  enqueue(chunk: T): void;
  error(reason?: unknown): void;
  terminate(): void;
}
interface Transformer<I = unknown, O = unknown> {
  start?(controller: TransformStreamDefaultController<O>): unknown;
  transform?(chunk: I, controller: TransformStreamDefaultController<O>): unknown;
  flush?(controller: TransformStreamDefaultController<O>): unknown;
  cancel?(reason: unknown): unknown;
}
declare class TransformStream<I = unknown, O = unknown> {
  constructor(transformer?: Transformer<I, O>, writableStrategy?: QueuingStrategy<I>, readableStrategy?: QueuingStrategy<O>);
  readonly readable: ReadableStream<O>;
  readonly writable: WritableStream<I>;
}
declare class TextEncoderStream extends TransformStream<string, Uint8Array> {
  constructor();
  readonly encoding: "utf-8";
}
declare class TextDecoderStream extends TransformStream<BufferSource, string> {
  constructor(label?: TextDecoderEncoding, options?: TextDecoderOptions);
  readonly encoding: "utf-8";
}

// Convenience streams returned by the public file/process/socket APIs.
// These interfaces describe returned objects; they do not add global constructors.
declare namespace Cottontail {
  interface ByteStream extends ReadableStream<Uint8Array> {
    bytes(): Promise<Uint8Array>;
    text(): Promise<string>;
    json(): Promise<unknown>;
    /** Lines exclude newline delimiters (LF and CRLF). */
    lines(): AsyncIterableIterator<string>;
  }
  interface ByteSink extends WritableStream<string | BufferSource> {
    write(chunk: string | BufferSource): Promise<void>;
    /** Closes after pending writes. Repeated calls return the same promise. */
    end(): Promise<void>;
  }
}

/** URL parsing supports the runtime's URL subset; no object-URL APIs are exposed. */
declare class URL {
  constructor(url: string | URL, base?: string | URL);
  static canParse(url: string | URL, base?: string | URL): boolean;
  static parse(url: string | URL, base?: string | URL): URL | null;
  href: string;
  protocol: string;
  username: string;
  password: string;
  host: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;
  readonly origin: string;
  readonly searchParams: URLSearchParams;
  toString(): string;
  toJSON(): string;
}

type URLSearchParamsInit = string | URLSearchParams | Record<string, string> | Iterable<readonly [string, string]>;
declare class URLSearchParams implements Iterable<[string, string]> {
  constructor(init?: URLSearchParamsInit);
  readonly size: number;
  append(name: string, value: string): void;
  delete(name: string, value?: string): void;
  get(name: string): string | null;
  getAll(name: string): string[];
  has(name: string, value?: string): boolean;
  set(name: string, value: string): void;
  sort(): void;
  forEach(callback: (value: string, key: string, parent: URLSearchParams) => void, thisArg?: any): void;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  entries(): IterableIterator<[string, string]>;
  [Symbol.iterator](): IterableIterator<[string, string]>;
  toString(): string;
}

type HeadersInit = Headers | Record<string, string> | Iterable<readonly [string, string]>;
declare class Headers implements Iterable<[string, string]> {
  constructor(init?: HeadersInit);
  append(name: string, value: string): void;
  delete(name: string): void;
  get(name: string): string | null;
  getSetCookie(): string[];
  has(name: string): boolean;
  set(name: string, value: string): void;
  forEach(callback: (value: string, key: string, parent: Headers) => void, thisArg?: any): void;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  entries(): IterableIterator<[string, string]>;
  [Symbol.iterator](): IterableIterator<[string, string]>;
}

type BlobPart = Blob | BufferSource | string;
interface BlobPropertyBag {
  type?: string;
}
interface FilePropertyBag extends BlobPropertyBag {
  lastModified?: number;
}
/** Buffered blob data. Blob.stream() is not currently implemented. */
declare class Blob {
  constructor(parts?: Iterable<BlobPart>, options?: BlobPropertyBag);
  readonly size: number;
  readonly type: string;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  slice(start?: number, end?: number, contentType?: string): Blob;
}
declare class File extends Blob {
  constructor(parts: Iterable<BlobPart>, name: string, options?: FilePropertyBag);
  readonly name: string;
  readonly lastModified: number;
}

type FormDataEntryValue = string | File;
declare class FormData implements Iterable<[string, FormDataEntryValue]> {
  constructor();
  append(name: string, value: string): void;
  append(name: string, value: Blob, filename?: string): void;
  set(name: string, value: string): void;
  set(name: string, value: Blob, filename?: string): void;
  delete(name: string): void;
  get(name: string): FormDataEntryValue | null;
  getAll(name: string): FormDataEntryValue[];
  has(name: string): boolean;
  forEach(callback: (value: FormDataEntryValue, key: string, parent: FormData) => void, thisArg?: any): void;
  keys(): IterableIterator<string>;
  values(): IterableIterator<FormDataEntryValue>;
  entries(): IterableIterator<[string, FormDataEntryValue]>;
  [Symbol.iterator](): IterableIterator<[string, FormDataEntryValue]>;
}

type BodyInit = string | BufferSource | Blob | URLSearchParams | FormData | ReadableStream<Uint8Array>;
interface Body {
  readonly body: ReadableStream<Uint8Array> | null;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json(): Promise<any>;
  blob(): Promise<Blob>;
  formData(): Promise<FormData>;
}
type RequestRedirect = "follow" | "error" | "manual";
interface RequestInit {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  signal?: AbortSignal | null;
  redirect?: RequestRedirect;
}
type RequestInfo = Request | string | URL;
declare class Request implements Body {
  constructor(input: RequestInfo, init?: RequestInit);
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  /** Null when neither this request nor its source was given a signal. */
  readonly signal: AbortSignal | null;
  readonly redirect: RequestRedirect;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json(): Promise<any>;
  blob(): Promise<Blob>;
  formData(): Promise<FormData>;
  clone(): Request;
}
interface ResponseInit {
  status?: number;
  statusText?: string;
  headers?: HeadersInit;
}
type ResponseType = "default" | "error";
declare class Response implements Body {
  constructor(body?: BodyInit | null, init?: ResponseInit);
  static json(data: any, init?: ResponseInit): Response;
  static error(): Response;
  static redirect(url: string | URL, status?: number): Response;
  readonly status: number;
  readonly statusText: string;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly url: string;
  readonly redirected: boolean;
  readonly type: ResponseType;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json(): Promise<any>;
  blob(): Promise<Blob>;
  formData(): Promise<FormData>;
  clone(): Response;
}
/** Request streams are buffered before sending; response bodies can be streamed. */
declare function fetch(input: RequestInfo, init?: RequestInit): Promise<Response>;

interface MessageEventInit<T = any> extends EventInit {
  data?: T;
  origin?: string;
  lastEventId?: string;
}
declare class MessageEvent<T = any> extends Event {
  constructor(type: string, init?: MessageEventInit<T>);
  readonly data: T;
  readonly origin: string;
  readonly lastEventId: string;
}
interface CloseEventInit extends EventInit {
  code?: number;
  reason?: string;
  wasClean?: boolean;
}
declare class CloseEvent extends Event {
  constructor(type: string, init?: CloseEventInit);
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
}
interface ErrorEventInit extends EventInit {
  message?: string;
  error?: any;
}
declare class ErrorEvent extends Event {
  constructor(type: string, init?: ErrorEventInit);
  readonly message: string;
  readonly error: any;
}
interface WebSocketEventMap {
  open: Event;
  message: MessageEvent<string | ArrayBuffer | Blob>;
  error: ErrorEvent;
  close: CloseEvent;
}
type BinaryType = "blob" | "arraybuffer";
/** WebSocket client only; extension negotiation is not implemented. */
declare class WebSocket extends EventTarget {
  constructor(url: string | URL, protocols?: string | Iterable<string>);
  static readonly CONNECTING: 0;
  static readonly OPEN: 1;
  static readonly CLOSING: 2;
  static readonly CLOSED: 3;
  readonly CONNECTING: 0;
  readonly OPEN: 1;
  readonly CLOSING: 2;
  readonly CLOSED: 3;
  readonly url: string;
  readonly readyState: 0 | 1 | 2 | 3;
  readonly protocol: string;
  readonly extensions: "";
  readonly bufferedAmount: number;
  binaryType: BinaryType;
  onopen: ((this: WebSocket, event: Event) => any) | null;
  onmessage: ((this: WebSocket, event: MessageEvent<string | ArrayBuffer | Blob>) => any) | null;
  onerror: ((this: WebSocket, event: ErrorEvent) => any) | null;
  onclose: ((this: WebSocket, event: CloseEvent) => any) | null;
  send(data: string | Blob | BufferSource): void;
  close(code?: number, reason?: string): void;
  addEventListener<K extends keyof WebSocketEventMap>(type: K, callback: ((this: WebSocket, event: WebSocketEventMap[K]) => any) | null, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, callback: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void;
  removeEventListener<K extends keyof WebSocketEventMap>(type: K, callback: ((this: WebSocket, event: WebSocketEventMap[K]) => any) | null, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, callback: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions): void;
}

// Cottontail's supported crypto API. Algorithm names below use canonical spelling.
type HashAlgorithmName = "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512";
type HashAlgorithmIdentifier = HashAlgorithmName | { name: HashAlgorithmName };
type NamedCurve = "P-256" | "P-384";
type RsaAlgorithmName = "RSASSA-PKCS1-v1_5" | "RSA-PSS" | "RSA-OAEP";
type MlDsaAlgorithmName = "ML-DSA-44" | "ML-DSA-65" | "ML-DSA-87";
type MlKemAlgorithmName = "ML-KEM-512" | "ML-KEM-768" | "ML-KEM-1024";
type SimpleKeyPairAlgorithmName = "Ed25519" | "X25519" | MlDsaAlgorithmName | MlKemAlgorithmName;
type CryptoAlgorithmName = "HMAC" | "AES-GCM" | "HKDF" | "PBKDF2" | "ECDSA" | "ECDH" | RsaAlgorithmName | SimpleKeyPairAlgorithmName;
type KeyType = "secret" | "private" | "public";
type KeyFormat = "raw" | "raw-secret" | "raw-public" | "raw-seed" | "pkcs8" | "spki" | "jwk";
type KeyUsage = "encrypt" | "decrypt" | "sign" | "verify" | "deriveKey" | "deriveBits" | "wrapKey" | "unwrapKey" | "encapsulateBits" | "encapsulateKey" | "decapsulateBits" | "decapsulateKey";

interface AesKeyAlgorithm { readonly name: "AES-GCM"; readonly length: 128 | 256; }
interface HmacKeyAlgorithm { readonly name: "HMAC"; readonly hash: Readonly<{ name: HashAlgorithmName }>; readonly length: number; }
interface RsaHashedKeyAlgorithm { readonly name: RsaAlgorithmName; readonly hash: Readonly<{ name: HashAlgorithmName }>; readonly modulusLength: number; readonly publicExponent: Uint8Array; }
interface EcKeyAlgorithm { readonly name: "ECDSA" | "ECDH"; readonly namedCurve: NamedCurve; }
interface NamedKeyAlgorithm { readonly name: "HKDF" | "PBKDF2" | SimpleKeyPairAlgorithmName; }
type KeyAlgorithm = AesKeyAlgorithm | HmacKeyAlgorithm | RsaHashedKeyAlgorithm | EcKeyAlgorithm | NamedKeyAlgorithm;

declare class CryptoKey {
  private constructor();
  readonly type: KeyType;
  readonly extractable: boolean;
  readonly algorithm: KeyAlgorithm;
  readonly usages: readonly KeyUsage[];
}
interface CryptoKeyPair { publicKey: CryptoKey; privateKey: CryptoKey; }

interface AesKeyGenParams { name: "AES-GCM"; length?: 128 | 256; }
interface HmacKeyGenParams { name: "HMAC"; hash: HashAlgorithmIdentifier; length?: number; }
interface RsaHashedKeyGenParams {
  name: RsaAlgorithmName;
  modulusLength: number;
  /** Defaults to 65537. */
  publicExponent?: BufferSource;
  hash: HashAlgorithmIdentifier;
}
interface EcKeyGenParams { name: "ECDSA" | "ECDH"; namedCurve: NamedCurve; }
interface RsaHashedImportParams { name: RsaAlgorithmName; hash: HashAlgorithmIdentifier; }
interface EcKeyImportParams { name: "ECDSA" | "ECDH"; namedCurve: NamedCurve; }
interface HmacImportParams { name: "HMAC"; hash: HashAlgorithmIdentifier; }
interface EcdsaParams { name: "ECDSA"; hash: HashAlgorithmIdentifier; }
interface RsaPssParams { name: "RSA-PSS"; saltLength?: number; }
interface MlDsaParams { name: MlDsaAlgorithmName; context?: BufferSource; }
interface AesGcmParams {
  name: "AES-GCM";
  iv: BufferSource;
  additionalData?: BufferSource;
  /** Only a 128-bit authentication tag is supported. */
  tagLength?: 128;
}
interface RsaOaepParams { name: "RSA-OAEP"; label?: BufferSource; }
interface EcdhKeyDeriveParams { name: "ECDH" | "X25519"; public: CryptoKey; }
interface HkdfParams { name: "HKDF"; hash: HashAlgorithmIdentifier; salt: BufferSource; info: BufferSource; }
interface Pbkdf2Params { name: "PBKDF2"; hash: HashAlgorithmIdentifier; salt: BufferSource; iterations: number; }

type SimpleKeyPairAlgorithm = SimpleKeyPairAlgorithmName | { name: SimpleKeyPairAlgorithmName };
type SecretKeyImportAlgorithm = "AES-GCM" | "HKDF" | "PBKDF2" | { name: "AES-GCM" | "HKDF" | "PBKDF2" } | HmacImportParams;
type KeyImportAlgorithm = SecretKeyImportAlgorithm | SimpleKeyPairAlgorithm | RsaHashedImportParams | EcKeyImportParams;
type KeyGenerateAlgorithm = "AES-GCM" | AesKeyGenParams | HmacKeyGenParams | RsaHashedKeyGenParams | EcKeyGenParams | SimpleKeyPairAlgorithm;
type SignAlgorithm = "HMAC" | "Ed25519" | "RSASSA-PKCS1-v1_5" | "RSA-PSS" | MlDsaAlgorithmName
  | { name: "HMAC" | "Ed25519" | "RSASSA-PKCS1-v1_5" }
  | EcdsaParams | RsaPssParams | MlDsaParams;
type EncryptAlgorithm = AesGcmParams | "RSA-OAEP" | RsaOaepParams;
type DeriveAlgorithm = EcdhKeyDeriveParams | HkdfParams | Pbkdf2Params;
type DerivedKeyAlgorithm = "AES-GCM" | AesKeyGenParams | HmacKeyGenParams;
type KemAlgorithm = MlKemAlgorithmName | { name: MlKemAlgorithmName };

interface JsonWebKey {
  kty?: "RSA" | "EC" | "OKP" | "oct" | "AKP";
  alg?: string;
  use?: string;
  key_ops?: readonly KeyUsage[];
  ext?: boolean;
  crv?: NamedCurve | "Ed25519" | "X25519";
  k?: string;
  n?: string;
  e?: string;
  d?: string;
  p?: string;
  q?: string;
  dp?: string;
  dq?: string;
  qi?: string;
  x?: string;
  y?: string;
  pub?: string;
  priv?: string;
}
interface EncapsulatedBits { sharedKey: ArrayBuffer; ciphertext: ArrayBuffer; }
interface EncapsulatedKey { sharedKey: CryptoKey; ciphertext: ArrayBuffer; }

interface SubtleCrypto {
  digest(algorithm: HashAlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer>;
  importKey(format: "jwk", keyData: JsonWebKey, algorithm: KeyImportAlgorithm, extractable: boolean, keyUsages: readonly KeyUsage[]): Promise<CryptoKey>;
  importKey(format: Exclude<KeyFormat, "jwk">, keyData: BufferSource, algorithm: KeyImportAlgorithm, extractable: boolean, keyUsages: readonly KeyUsage[]): Promise<CryptoKey>;
  exportKey(format: "jwk", key: CryptoKey): Promise<JsonWebKey>;
  exportKey(format: Exclude<KeyFormat, "jwk">, key: CryptoKey): Promise<ArrayBuffer>;
  exportKey(format: KeyFormat, key: CryptoKey): Promise<ArrayBuffer | JsonWebKey>;
  generateKey(algorithm: "AES-GCM" | AesKeyGenParams | HmacKeyGenParams, extractable: boolean, keyUsages: readonly KeyUsage[]): Promise<CryptoKey>;
  generateKey(algorithm: RsaHashedKeyGenParams | EcKeyGenParams | SimpleKeyPairAlgorithm, extractable: boolean, keyUsages: readonly KeyUsage[]): Promise<CryptoKeyPair>;
  generateKey(algorithm: KeyGenerateAlgorithm, extractable: boolean, keyUsages: readonly KeyUsage[]): Promise<CryptoKey | CryptoKeyPair>;
  sign(algorithm: SignAlgorithm, key: CryptoKey, data: BufferSource): Promise<ArrayBuffer>;
  verify(algorithm: SignAlgorithm, key: CryptoKey, signature: BufferSource, data: BufferSource): Promise<boolean>;
  encrypt(algorithm: EncryptAlgorithm, key: CryptoKey, data: BufferSource): Promise<ArrayBuffer>;
  decrypt(algorithm: EncryptAlgorithm, key: CryptoKey, data: BufferSource): Promise<ArrayBuffer>;
  deriveBits(algorithm: EcdhKeyDeriveParams, baseKey: CryptoKey, length?: number | null): Promise<ArrayBuffer>;
  deriveBits(algorithm: DeriveAlgorithm, baseKey: CryptoKey, length: number): Promise<ArrayBuffer>;
  deriveKey(algorithm: DeriveAlgorithm, baseKey: CryptoKey, derivedKeyType: DerivedKeyAlgorithm, extractable: boolean, keyUsages: readonly KeyUsage[]): Promise<CryptoKey>;
  wrapKey(format: KeyFormat, key: CryptoKey, wrappingKey: CryptoKey, wrapAlgorithm: EncryptAlgorithm): Promise<ArrayBuffer>;
  unwrapKey(format: KeyFormat, wrappedKey: BufferSource, unwrappingKey: CryptoKey, unwrapAlgorithm: EncryptAlgorithm, unwrappedKeyAlgorithm: KeyImportAlgorithm, extractable: boolean, keyUsages: readonly KeyUsage[]): Promise<CryptoKey>;
  getPublicKey(privateKey: CryptoKey, keyUsages: readonly KeyUsage[]): Promise<CryptoKey>;
  encapsulateBits(algorithm: KemAlgorithm, publicKey: CryptoKey): Promise<EncapsulatedBits>;
  encapsulateKey(algorithm: KemAlgorithm, publicKey: CryptoKey, sharedKeyAlgorithm: SecretKeyImportAlgorithm, extractable: boolean, keyUsages: readonly KeyUsage[]): Promise<EncapsulatedKey>;
  decapsulateBits(algorithm: KemAlgorithm, privateKey: CryptoKey, ciphertext: BufferSource): Promise<ArrayBuffer>;
  decapsulateKey(algorithm: KemAlgorithm, privateKey: CryptoKey, ciphertext: BufferSource, sharedKeyAlgorithm: SecretKeyImportAlgorithm, extractable: boolean, keyUsages: readonly KeyUsage[]): Promise<CryptoKey>;
}
type IntegerTypedArray = Int8Array | Uint8Array | Uint8ClampedArray | Int16Array | Uint16Array | Int32Array | Uint32Array | BigInt64Array | BigUint64Array;
interface Crypto {
  readonly subtle: SubtleCrypto;
  getRandomValues<T extends IntegerTypedArray>(array: T): T;
  randomUUID(): `${string}-${string}-${string}-${string}-${string}`;
}
declare const crypto: Crypto;
