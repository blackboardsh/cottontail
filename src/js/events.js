// EventTarget, Event, AbortController and DOMException (web-standard subset).
import { native } from "cottontail:internal";

export class DOMException extends Error {
  constructor(message = "", name = "Error") {
    super(message);
    Object.defineProperty(this, "name", { value: name, configurable: true, writable: true });
  }
  get code() {
    const codes = { IndexSizeError: 1, NotFoundError: 8, NotSupportedError: 9, InvalidStateError: 11, SyntaxError: 12, InvalidAccessError: 15, TypeMismatchError: 17, SecurityError: 18, NetworkError: 19, AbortError: 20, QuotaExceededError: 22, TimeoutError: 23, DataCloneError: 25 };
    return codes[this.name] ?? 0;
  }
}

export class Event {
  #type; #cancelable; #defaultPrevented = false; #stop = false;
  constructor(type, init = {}) {
    if (arguments.length === 0) throw new TypeError("Event type is required");
    this.#type = String(type);
    this.#cancelable = !!init.cancelable;
    this.bubbles = !!init.bubbles;
    this.timeStamp = performance.now();
    this.target = null;
    this.currentTarget = null;
  }
  get type() { return this.#type; }
  get cancelable() { return this.#cancelable; }
  get defaultPrevented() { return this.#defaultPrevented; }
  preventDefault() { if (this.#cancelable) this.#defaultPrevented = true; }
  stopPropagation() {}
  stopImmediatePropagation() { this.#stop = true; }
  get _stopped() { return this.#stop; }
}

export class CustomEvent extends Event {
  constructor(type, init = {}) {
    super(type, init);
    this.detail = init.detail ?? null;
  }
}

export class EventTarget {
  #listeners = new Map();
  addEventListener(type, listener, options) {
    if (!listener) return;
    const once = typeof options === "object" && !!options?.once;
    const signal = typeof options === "object" ? options?.signal : undefined;
    if (signal?.aborted) return;
    let list = this.#listeners.get(type);
    if (!list) this.#listeners.set(type, list = []);
    if (list.some(l => l.listener === listener)) return;
    list.push({ listener, once });
    signal?.addEventListener("abort", () => this.removeEventListener(type, listener));
  }
  removeEventListener(type, listener) {
    const list = this.#listeners.get(type);
    if (!list) return;
    const i = list.findIndex(l => l.listener === listener);
    if (i >= 0) list.splice(i, 1);
  }
  dispatchEvent(event) {
    if (!(event instanceof Event)) throw new TypeError("dispatchEvent expects an Event");
    event.target = this;
    event.currentTarget = this;
    const handler = this[`on${event.type}`];
    const list = [...(this.#listeners.get(event.type) ?? [])];
    if (typeof handler === "function") list.unshift({ listener: handler, once: false });
    for (const entry of list) {
      if (entry.once) this.removeEventListener(event.type, entry.listener);
      try {
        if (typeof entry.listener === "function") entry.listener.call(this, event);
        else entry.listener.handleEvent(event);
      } catch (err) {
        reportError(err);
      }
      if (event._stopped) break;
    }
    event.currentTarget = null;
    return !event.defaultPrevented;
  }
}

export class AbortSignal extends EventTarget {
  #aborted = false; #reason = undefined;
  constructor(key) {
    super();
    if (key !== internal) throw new TypeError("Illegal constructor");
    this.onabort = null;
  }
  get aborted() { return this.#aborted; }
  get reason() { return this.#reason; }
  throwIfAborted() { if (this.#aborted) throw this.#reason; }
  _abort(reason) {
    if (this.#aborted) return;
    this.#aborted = true;
    this.#reason = reason === undefined ? new DOMException("This operation was aborted", "AbortError") : reason;
    this.dispatchEvent(new Event("abort"));
  }
  static abort(reason) {
    const signal = new AbortSignal(internal);
    signal._abort(reason);
    return signal;
  }
  static timeout(ms) {
    const signal = new AbortSignal(internal);
    const timer = setTimeout(() => signal._abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
    native.timerUnref(timer);
    return signal;
  }
  static any(signals) {
    const signal = new AbortSignal(internal);
    for (const s of signals) {
      if (s.aborted) { signal._abort(s.reason); return signal; }
    }
    for (const s of signals) s.addEventListener("abort", () => signal._abort(s.reason), { once: true });
    return signal;
  }
}

const internal = Symbol("internal");

export class AbortController {
  #signal = new AbortSignal(internal);
  get signal() { return this.#signal; }
  abort(reason) { this.#signal._abort(reason); }
}

// Reports an error from a callback without unwinding the caller.
export function reportError(err) {
  const handler = globalThis.onerror;
  if (typeof handler === "function") {
    try { if (handler(err) === true) return; } catch {}
  }
  queueMicrotask(() => { throw err; });
}
