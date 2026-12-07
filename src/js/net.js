// cottontail:net — outbound TCP and TLS sockets (no listeners).
import { native } from "cottontail:internal";
import { ByteStream, ByteSink } from "cottontail:_streams";
import { DOMException } from "cottontail:_events";

const settledNull = promise => promise.catch(e => { if (e === null) return null; throw e; });
const abortReason = signal => signal.reason === undefined ? new DOMException("This operation was aborted", "AbortError") : signal.reason;

export class Socket {
  #id; #closed = false; #closedSignal;
  constructor(id, hostname, port, tls) {
    this.#id = id;
    this.hostname = hostname;
    this.port = port;
    this.tls = tls;
    let resolveClosed;
    /** Resolves once the socket is closed (by either side). */
    this.closed = new Promise(r => { resolveClosed = r; });
    this.#closedSignal = resolveClosed;
    /** Incoming bytes. Ends when the peer closes the connection. */
    this.readable = new ByteStream(async () => {
      if (this.#closed) return null;
      try {
        const chunk = await settledNull(native.socketRead(id));
        if (chunk === null) this.close();
        return chunk;
      } catch (error) {
        this.close();
        throw error;
      }
    }, () => this.close());
    /**
     * Outgoing bytes or strings. Closing it closes the whole socket once
     * pending writes are flushed (TCP half-close is not supported).
     */
    this.writable = new ByteSink(async bytes => {
      try { await native.socketWrite(id, bytes); }
      catch (error) { this.close(); throw error; }
    }, () => this.close(), () => this.close());
  }
  /** Writes bytes or a string; resolves once handed to the OS. */
  write(data) { return this.writable.write(data); }
  /** Closes both directions immediately. A pending read resolves to end of stream. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    native.socketClose(this.#id);
    this.#closedSignal();
  }
}

/**
 * connect({ hostname, port, tls = false, signal }) → Promise<Socket>
 * TLS uses Zig's implementation and the system root certificates.
 */
export async function connect({ hostname, port, tls = false, signal } = {}) {
  if (!hostname) throw new TypeError("connect: hostname is required");
  port = Number(port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new TypeError(`connect: invalid port ${port}`);
  if (signal?.aborted) throw abortReason(signal);
  const { id: connectionId, promise: pending } = native.tcpConnect(String(hostname), port, !!tls);
  if (!signal) return new Socket(await pending, hostname, port, !!tls);
  return new Promise((resolve, reject) => {
    const onAbort = () => { native.tcpCancel(connectionId); reject(abortReason(signal)); };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    pending.then(id => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) return native.socketClose(id);
      resolve(new Socket(id, hostname, port, !!tls));
    }, err => { signal.removeEventListener("abort", onAbort); reject(err); });
  });
}
