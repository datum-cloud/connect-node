// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// One owned library pointer, freed exactly once.

import koffi from 'koffi';
import { NotRunningError } from '../errors.ts';
import { call, type Ptr } from './lib.ts';

interface State {
  ptr: Ptr;
  free: string | undefined;
  closed: boolean;
  /** Registered callbacks to release once the pointer is freed. */
  callbacks: bigint[];
}

// Frees what an owner dropped without closing. Only for frees that never
// wait: a client is never registered here.
const finalizer = new FinalizationRegistry<State>((s) => {
  if (s.closed) return;
  s.closed = true;
  if (s.free) call(s.free, s.ptr);
  for (const cb of s.callbacks) koffi.unregister(cb);
});

/** One owned pointer from the library. */
export class Handle {
  readonly #state: State;
  readonly what: string;

  /**
   * @param ptr The pointer.
   * @param free The library function that frees it, or undefined when the
   *   owner frees it itself (a client, whose free waits).
   * @param what What it is, for error messages.
   * @param owner The object whose collection frees it, when the free never
   *   waits.
   */
  constructor(ptr: Ptr, free: string | undefined, what: string, owner?: object) {
    this.#state = { ptr, free, closed: false, callbacks: [] };
    this.what = what;
    if (owner && free) finalizer.register(owner, this.#state, this);
  }

  get closed(): boolean {
    return this.#state.closed;
  }

  /** The pointer, for a call. Throws when the handle is closed. */
  get ptr(): Ptr {
    if (this.#state.closed) throw new NotRunningError(`the ${this.what} is closed`);
    return this.#state.ptr;
  }

  /** Releases a registered callback once the pointer is freed, also by the finalizer. */
  holdCallback(cb: bigint): void {
    this.#state.callbacks.push(cb);
  }

  /** Marks the handle closed and hands over the pointer, for an owner that frees it itself. */
  take(): Ptr | undefined {
    if (this.#state.closed) return undefined;
    this.#state.closed = true;
    finalizer.unregister(this);
    return this.#state.ptr;
  }

  /** Frees the pointer and releases its callbacks. Closing twice does nothing. */
  close(): void {
    const p = this.take();
    if (p === undefined) return;
    if (this.#state.free) call(this.#state.free, p);
    this.releaseCallbacks();
  }

  /** Releases the registered callbacks. Only once the library can't call them. */
  releaseCallbacks(): void {
    for (const cb of this.#state.callbacks.splice(0)) koffi.unregister(cb);
  }
}
