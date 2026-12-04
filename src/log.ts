// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Forwarding the library's logs to a JavaScript logger.
 *
 * The library never logs credentials, grants or authorization headers, at
 * any level.
 *
 * @module
 */

import koffi from 'koffi';
import { errorFor, InvalidArgumentError, Status } from './errors.ts';
import { LogFn, offMain } from './ffi/lib.ts';

/** A log level, from the least to the most detailed. */
export type LogLevel = 'off' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

const LEVELS: readonly LogLevel[] = ['off', 'error', 'warn', 'info', 'debug', 'trace'];

/** Where the library's records go: `console`, or any object with these methods. */
export interface Logger {
  error(message: string): void;
  warn(message: string): void;
  info(message: string): void;
  debug(message: string): void;
  trace?(message: string): void;
}

// The installed callback, so it can be unregistered once replaced.
let installed: bigint | undefined;
// Calls run one at a time, in order.
let queue: Promise<void> = Promise.resolve();

function serialize(task: () => Promise<void>): Promise<void> {
  const next = queue.then(task);
  queue = next.catch(() => {});
  return next;
}

async function install(level: number, cb: bigint | null): Promise<void> {
  try {
    const s: number = await offMain('datum_connect_set_log_callback', level, cb, null);
    if (s !== Status.DATUM_CONNECT_OK) throw errorFor(s, 'set the library logger');
  } catch (e) {
    if (cb !== null) koffi.unregister(cb);
    throw e;
  }
  // Setting the callback waited for any call of the old one in progress,
  // so the library calls the old one no more.
  if (installed !== undefined) koffi.unregister(installed);
  installed = cb ?? undefined;
}

/**
 * Sends the library's records at `level` and more severe to `logger`, as
 * `logger[level]("<target>: <message>")`. The target names the library
 * module that wrote the record, such as `datum_connect::client`. It applies
 * to the whole process; call {@link disableLogging} to stop.
 *
 * Records run on the main thread, and the library thread that wrote one
 * waits for the logger to return, so a logger must be quick.
 *
 * Rejects with `UnsupportedError` when another logger in the same copy of
 * the library got there first.
 */
export function setLogger(logger: Logger = console, level: LogLevel = 'warn'): Promise<void> {
  const n = LEVELS.indexOf(level);
  if (n < 0) return Promise.reject(new InvalidArgumentError(`unknown log level ${String(level)}`));
  if (n === 0) return disableLogging();
  return serialize(() => {
    const cb = koffi.register(
      (_ud: unknown, lvl: number, target: unknown, tlen: number | bigint, message: unknown, mlen: number | bigint) => {
        try {
          const t = decode(target, tlen);
          const m = decode(message, mlen);
          const name = LEVELS[lvl] ?? 'debug';
          const sink = (
            name === 'trace' ? (logger.trace ?? logger.debug) : logger[name as Exclude<LogLevel, 'off' | 'trace'>]
          ) as (s: string) => void;
          sink.call(logger, `${t}: ${m}`);
        } catch {
          // Nothing may unwind into the library.
        }
      },
      koffi.pointer(LogFn),
    );
    return install(n, cb);
  });
}

/** Stops sending the library's records to JavaScript. */
export function disableLogging(): Promise<void> {
  return serialize(async () => {
    if (installed === undefined) return;
    await install(0, null);
  });
}

function decode(ptr: unknown, len: number | bigint): string {
  const n = Number(len);
  if (n === 0 || ptr === null) return '';
  return Buffer.from(koffi.decode(ptr, koffi.array('uint8_t', n)) as Uint8Array).toString('utf8');
}
