// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The client: one tunnel to one VPC, reconnecting until stopped.
 *
 * @module
 */

import { addAbortListener, EventEmitter } from 'node:events';
import { inspect } from 'node:util';
import koffi from 'koffi';
import { CredentialSource, releaseSource, retainSource } from './credential.ts';
import { attachDevice, type Device, detachDevice } from './device.ts';
import {
  AlreadyRunningError,
  type ConnectError,
  errorFor,
  InvalidArgumentError,
  NotRunningError,
  Status,
} from './errors.ts';
import { Handle } from './ffi/handle.ts';
import { call, EventFn, installFirstEventCallback, offMain, type Ptr } from './ffi/lib.ts';
import { check, errorOf } from './ffi/strings.ts';
import {
  buildConfig,
  type Config,
  type Event,
  isTerminal,
  type Network,
  readEvent,
  readStats,
  type State,
  type Stats,
  stateOf,
  takeNetwork,
} from './model.ts';

// How often a running client checks whether its run ended, and how often
// once it has been asked to stop or reported a terminal state. The check
// never waits: a wait on the main thread could deadlock with a library
// thread parked in a callback.
const POLL_MS = 500;
const FAST_POLL_MS = 20;
// How long the end of a run waits for the event that reports it, which
// arrives on another path.
const EVENT_GRACE_MS = 1000;

// Clients with a run in progress, so none is collected mid-run.
const running = new Set<Client>();

/** Internal: the number of {@link Client.wait} calls waiting on the current run. */
export const pendingWaiters = Symbol('pending waiters');

type Waiter = (error: ConnectError | undefined) => void;

interface Run {
  readonly device: Device;
  ended: boolean;
  finishing: boolean;
  fast: boolean;
  timer: NodeJS.Timeout | undefined;
  finalEvent?: Event;
  onFinalEvent?: (event: Event) => void;
  readonly outcome: Promise<ConnectError | undefined>;
  resolve: (error: ConnectError | undefined) => void;
  // The wait() calls in progress. The run's end settles each one; an abort
  // removes its own, so a canceled wait holds nothing until the run ends.
  readonly waiters: Set<Waiter>;
}

/** Options for {@link Client.run} and {@link Client.wait}. */
export interface RunOptions {
  /** Aborting it stops the client (`run`) or stops waiting (`wait`). */
  signal?: AbortSignal;
}

/** Options for {@link Client.events}. */
export interface EventsOptions {
  /** Aborting it ends the iteration. */
  signal?: AbortSignal;
  /** How many events wait for a slow reader before the oldest is dropped. Default 16. */
  capacity?: number;
}

/** The events a {@link Client} emits. */
export interface ClientEvents {
  event: [Event];
}

/**
 * Keeps one tunnel to one VPC up, until stopped or a terminal error.
 *
 * Create it from a {@link Config} and a credential source. A missing or
 * malformed field throws `InvalidConfigError`.
 *
 * Start it on a device with {@link start}, or run it to the end with
 * {@link run}. Watch it with `on('event')` or {@link events}, and read its
 * {@link state}, {@link network} and {@link stats} while the client is open.
 *
 * Close it with {@link close}, or `await using`. Closing stops it and waits
 * for the run to end; the device stays open.
 */
export class Client extends EventEmitter<ClientEvents> {
  readonly #config: Readonly<Config>;
  readonly #handle: Handle;
  readonly #credential: CredentialSource;
  readonly #streams = new Set<ClientEventStream>();
  #run: Run | undefined;
  #ref = true;
  #closing: Promise<void> | undefined;

  constructor(config: Config, credential: CredentialSource) {
    super();
    if (!(credential instanceof CredentialSource)) {
      throw new InvalidArgumentError('credential must be a CredentialSource');
    }
    this.#config = snapshot(config);
    this.#credential = credential;
    const cfg = buildConfig(this.#config);
    const out = [null];
    let cb: bigint | undefined;
    try {
      const source = credential[retainSource]();
      try {
        cb = koffi.register((_ud: unknown, event: Ptr) => this.#onEvent(event), koffi.pointer(EventFn));
        check(call('datum_connect_client_new', cfg, source, out));
      } catch (e) {
        try {
          if (cb !== undefined) koffi.unregister(cb);
        } finally {
          credential[releaseSource]();
        }
        throw e;
      }
    } finally {
      call('datum_connect_config_free', cfg);
    }
    // A client's free waits for its run to end, so the finalizer never
    // frees one: close() does.
    this.#handle = new Handle(out[0], undefined, 'client');
    this.#handle.holdCallback(cb);
    try {
      check(installFirstEventCallback(this.#handle.ptr, cb));
    } catch (e) {
      void this.#free().catch((err: unknown) => {
        process.emitWarning(`datum-connect: could not free an unstarted client: ${String(err)}`, {
          code: 'DATUM_CONNECT_CLIENT_FREE',
        });
      });
      throw e;
    }
  }

  /**
   * The configuration the client was created with, frozen. Changing the
   * object passed to the constructor does not change it. Byte `rootCAs`
   * cannot be frozen, so each read returns a fresh copy of them.
   */
  get config(): Readonly<Config> {
    const ca = this.#config.rootCAs;
    return ca instanceof Uint8Array ? Object.freeze({ ...this.#config, rootCAs: new Uint8Array(ca) }) : this.#config;
  }

  // Lifecycle.

  /**
   * Starts the client on `device` and returns at once.
   *
   * The run goes on until {@link stop} or a terminal error; {@link wait}
   * gives its outcome. Throws `AlreadyRunningError` while a run is going on,
   * or while the device serves another client's run. The device must stay
   * open for the run. A client whose run ended can be started again.
   */
  start(device: Device): void {
    const p = this.#openPtr;
    if (this.#run && !this.#run.ended) throw new AlreadyRunningError('the client is already running');
    let resolve: (error: ConnectError | undefined) => void = () => {};
    const outcome = new Promise<ConnectError | undefined>((r) => {
      resolve = r;
    });
    const run: Run = {
      device,
      ended: false,
      finishing: false,
      fast: false,
      timer: undefined,
      outcome,
      resolve,
      waiters: new Set(),
    };
    const d = device[attachDevice](run);
    try {
      check(call('datum_connect_client_start', p, d));
    } catch (e) {
      device[detachDevice](run);
      throw e;
    }
    this.#run = run;
    running.add(this);
    this.#schedule(run, POLL_MS);
  }

  /** Asks the run to end and returns at once. The device stays open. */
  stop(): void {
    check(call('datum_connect_client_stop', this.#openPtr));
    this.#speedUp();
  }

  /**
   * Waits for the run to end.
   *
   * Resolves after {@link stop}, and rejects with the terminal error
   * (`RevokedError`, `ReplacedError` or `IncompatibleContractError`) when
   * the run ended with one. Rejects with `NotRunningError` if the client
   * never started. Aborting `signal` rejects with its reason, and leaves the
   * client running.
   */
  async wait(options: RunOptions = {}): Promise<void> {
    const run = this.#run;
    if (!run) {
      this.#handle.ptr; // a closed client throws that
      throw new NotRunningError('the client never started');
    }
    options.signal?.throwIfAborted();
    const error = run.ended ? await run.outcome : await waitFor(run, options.signal);
    if (error) throw error;
  }

  /** Internal: the number of {@link wait} calls waiting on the current run. */
  get [pendingWaiters](): number {
    return this.#run?.waiters.size ?? 0;
  }

  /**
   * Starts the client on `device` and waits for the run to end.
   *
   * Resolves after {@link stop}, and rejects with the terminal error
   * otherwise. Aborting `signal` stops the client, waits for the run to
   * end, and rejects with the signal's reason.
   */
  async run(device: Device, options: RunOptions = {}): Promise<void> {
    const { signal } = options;
    signal?.throwIfAborted();
    this.start(device);
    const run = this.#run as Run;
    const onAbort = () => {
      try {
        this.stop();
      } catch {
        // Closed meanwhile: the run ends anyway.
      }
    };
    const abort = signal ? addAbortListener(signal, onAbort) : undefined;
    try {
      const error = await run.outcome;
      if (signal?.aborted) throw signal.reason;
      if (error) throw error;
    } finally {
      abort?.[Symbol.dispose]();
    }
  }

  /**
   * Tells the client the host's network changed, such as Wi-Fi to cellular.
   *
   * It ends the tunnel, or any backoff wait, and reconnects at once. Never
   * blocks. Several calls before the client acts count as one; while it
   * isn't running, it does nothing.
   */
  networkChanged(): void {
    check(call('datum_connect_client_network_changed', this.#openPtr));
  }

  /**
   * Lets the process exit while the client runs, as `unref` does on a
   * server. A started client otherwise keeps the process alive until its
   * run ends.
   */
  unref(): this {
    this.#ref = false;
    this.#run?.timer?.unref();
    return this;
  }

  /** Undoes {@link unref}. */
  ref(): this {
    this.#ref = true;
    this.#run?.timer?.ref();
    return this;
  }

  // Snapshots.

  /** The current state: always the state of the most recent event. */
  get state(): State {
    const st = [0];
    check(call('datum_connect_client_state', this.#openPtr, st));
    return stateOf(Number(st[0]));
  }

  /** The current network while `up` or `fallback`, else `undefined`. */
  get network(): Network | undefined {
    const out = [null];
    const s: number = call('datum_connect_client_network', this.#openPtr, out);
    if (s === Status.DATUM_CONNECT_ERR_NOT_FOUND) return undefined;
    check(s);
    return takeNetwork(out[0]);
  }

  /** The client's counters. */
  get stats(): Stats {
    return readStats(this.#openPtr);
  }

  /** Whether the client is closed, or closing. */
  get closed(): boolean {
    return this.#closing !== undefined || this.#handle.closed;
  }

  get #openPtr(): Ptr {
    // A close retains the handle for rollback, but cannot let application
    // calls race the worker that is freeing it.
    if (this.#closing && !this.#handle.closed) throw new NotRunningError('the client is closing');
    return this.#handle.ptr;
  }

  // Events.

  /**
   * Iterates over the client's events until the run ends.
   *
   * Each iterator has its own queue. A reader that falls behind loses the
   * oldest events, never the newest, and `missed` counts them. Before the
   * client starts, it waits for the first event; once the run has ended,
   * it ends.
   */
  events(options: EventsOptions = {}): EventStream {
    const capacity = options.capacity ?? 16;
    if (!Number.isInteger(capacity) || capacity < 1) throw new InvalidArgumentError('capacity must be at least 1');
    const stream = new ClientEventStream(capacity, (s) => this.#streams.delete(s), options.signal);
    if (this.closed || this.#run?.ended || options.signal?.aborted) {
      stream._end();
    } else {
      this.#streams.add(stream);
    }
    return stream;
  }

  #onEvent(ptr: Ptr): void {
    let e: Event;
    try {
      e = readEvent(ptr);
    } catch (err) {
      // Nothing may unwind into the library.
      process.emitWarning(`datum-connect: reading an event failed: ${String(err)}`, { code: 'DATUM_CONNECT_EVENT' });
      return;
    }
    const run = this.#run;
    if (run && !run.ended) {
      if (isTerminal(e.state) || e.state === 'down') {
        run.finalEvent = e;
        run.onFinalEvent?.(e);
      } else {
        // A connecting event after a transient down starts a new attempt.
        run.finalEvent = undefined;
      }
      if (isTerminal(e.state)) this.#speedUp();
      for (const s of this.#streams) s._push(e);
    }
    for (const listener of this.rawListeners('event')) {
      try {
        (listener as (e: Event) => void).call(this, e);
      } catch (err) {
        process.emitWarning(
          `datum-connect: an event listener threw: ${err instanceof Error ? err.message : String(err)}`,
          {
            code: 'DATUM_CONNECT_EVENT_LISTENER',
          },
        );
      }
    }
  }

  #endStreams(): void {
    for (const s of this.#streams) s._end();
  }

  // The end of a run.

  #schedule(run: Run, ms: number): void {
    clearInterval(run.timer);
    run.timer = setInterval(() => this.#poll(run), ms);
    if (!this.#ref) run.timer.unref();
  }

  #speedUp(): void {
    const run = this.#run;
    if (!run || run.finishing || run.ended || run.fast) return;
    run.fast = true;
    this.#schedule(run, FAST_POLL_MS);
  }

  #poll(run: Run): void {
    if (run.finishing || run.ended || this.#handle.closed) return;
    const result = [0];
    const s: number = call('datum_connect_client_wait', this.#handle.ptr, 0, result);
    if (s === Status.DATUM_CONNECT_ERR_TIMEOUT) return;
    let error: ConnectError | undefined;
    if (s !== Status.DATUM_CONNECT_OK) error = errorOf(s);
    else if (Number(result[0]) !== Status.DATUM_CONNECT_OK) error = errorOf(Number(result[0]));
    void this.#finish(run, error);
  }

  async #finish(run: Run, error: ConnectError | undefined): Promise<void> {
    run.finishing = true;
    clearInterval(run.timer);
    // The library calls the device's packet callback no more for this run.
    run.device[detachDevice](run);
    // Native wait and events are delivered separately. Close this run's
    // streams before settling wait() and allowing an immediate restart.
    // The final event also carries details absent from the native status.
    const final = await this.#waitFinalEvent(run, error);
    this.#endStreams();
    run.ended = true;
    running.delete(this);
    const outcome = final?.error ?? error;
    run.resolve(outcome);
    for (const waiter of run.waiters) waiter(outcome);
    run.waiters.clear();
  }

  #waitFinalEvent(run: Run, error: ConnectError | undefined): Promise<Event | undefined> {
    const matches = (event: Event) => event.error?.status === error?.status;
    if (run.finalEvent && matches(run.finalEvent)) return Promise.resolve(run.finalEvent);
    return new Promise((resolve) => {
      const finish = (event?: Event) => {
        clearTimeout(run.timer);
        run.onFinalEvent = undefined;
        resolve(event);
      };
      run.timer = setTimeout(finish, EVENT_GRACE_MS);
      if (!this.#ref) run.timer.unref();
      run.onFinalEvent = (event) => {
        if (matches(event)) finish(event);
      };
    });
  }

  // Closing.

  /**
   * Stops the client, waits for the run to end, and frees it. The device
   * and the credential source stay open. Closing twice does nothing.
   */
  close(): Promise<void> {
    this.#closing ??= this.#close().catch((e: unknown) => {
      this.#closing = undefined;
      throw e;
    });
    return this.#closing;
  }

  async #close(): Promise<void> {
    const run = this.#run;
    if (run && !run.ended && !this.#handle.closed) {
      if (!run.finishing) {
        check(call('datum_connect_client_stop', this.#handle.ptr));
        this.#speedUp();
      }
      await run.outcome;
    }
    this.#endStreams();
    if (!this.#handle.closed) await this.#free();
  }

  async #free(): Promise<void> {
    // On a worker: the free waits for an event callback in progress, which
    // needs this thread free to run.
    const s: number = await offMain('datum_connect_client_free', this.#handle.ptr);
    if (s !== Status.DATUM_CONNECT_OK) throw errorFor(s, 'free the client');
    // The library calls the event callback no more.
    this.#handle.take();
    try {
      this.#handle.releaseCallbacks();
    } finally {
      this.#credential[releaseSource]();
    }
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  [inspect.custom](): string {
    if (this.closed) return 'Client(closed)';
    return `Client(${this.#config.vpc} via ${this.#config.authority}: ${this.state})`;
  }
}

/**
 * A frozen copy of `config` that shares nothing mutable with it, so what
 * the client reports stays what it gave the C library. Byte `rootCAs` are
 * copied and kept private; the `config` getter hands out copies of them.
 */
function snapshot(config: Config): Readonly<Config> {
  const copy = { ...config };
  if (copy.backoff) copy.backoff = Object.freeze({ ...copy.backoff });
  if (copy.rootCAs instanceof Uint8Array) copy.rootCAs = new Uint8Array(copy.rootCAs);
  return Object.freeze(copy);
}

// Waits for a run that has not ended. Aborting `signal` drops the waiter
// and its abort listener at once, and rejects with the signal's reason.
function waitFor(run: Run, signal: AbortSignal | undefined): Promise<ConnectError | undefined> {
  return new Promise((resolve, reject) => {
    let abort: Disposable | undefined;
    const waiter: Waiter = (error) => {
      abort?.[Symbol.dispose]();
      resolve(error);
    };
    run.waiters.add(waiter);
    if (signal) {
      abort = addAbortListener(signal, () => {
        run.waiters.delete(waiter);
        reject(signal.reason);
      });
    }
  });
}

/**
 * An async iterator over a client's events, from {@link Client.events}. It
 * keeps up to its capacity; when the reader falls behind, the oldest event
 * is dropped and {@link missed} counts it.
 */
export interface EventStream extends AsyncIterableIterator<Event> {
  /** How many events this iterator dropped because its reader fell behind. */
  readonly missed: number;
  return(): Promise<IteratorResult<Event>>;
  [Symbol.asyncIterator](): this;
}

class ClientEventStream implements EventStream {
  #queue: Event[] = [];
  #waiters: ((r: IteratorResult<Event>) => void)[] = [];
  #ending = false;
  #missed = 0;
  readonly #capacity: number;
  #onEnd: ((stream: ClientEventStream) => void) | undefined;
  readonly #abort: Disposable | undefined;

  constructor(capacity: number, onEnd: (stream: ClientEventStream) => void, signal: AbortSignal | undefined) {
    this.#capacity = capacity;
    this.#onEnd = onEnd;
    if (signal && !signal.aborted) this.#abort = addAbortListener(signal, () => void this.return());
  }

  /** How many events this iterator dropped because its reader fell behind. */
  get missed(): number {
    return this.#missed;
  }

  _push(e: Event): void {
    if (this.#ending) return;
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ value: e, done: false });
    } else {
      this.#queue.push(e);
      if (this.#queue.length > this.#capacity) {
        this.#queue.shift();
        this.#missed++;
      }
    }
    if (isTerminal(e.state)) this._end();
  }

  /** Ends the iteration once the queued events are read. */
  _end(): void {
    if (this.#ending) return;
    this.#ending = true;
    this.#abort?.[Symbol.dispose]();
    this.#onEnd?.(this);
    this.#onEnd = undefined;
    for (const w of this.#waiters.splice(0)) w({ value: undefined, done: true });
  }

  next(): Promise<IteratorResult<Event>> {
    const e = this.#queue.shift();
    if (e) return Promise.resolve({ value: e, done: false });
    if (this.#ending) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  return(): Promise<IteratorResult<Event>> {
    this.#queue = [];
    this._end();
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): this {
    return this;
  }
}
