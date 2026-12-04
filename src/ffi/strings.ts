// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Strings across the boundary, and turning a status into an error.

import { type ConnectError, type ErrorDetails, errorFor, Status } from '../errors.ts';
import { call, PREFIX_SIZE } from './lib.ts';

/** UTF-8 bytes of a string, or the bytes themselves. */
export function utf8(value: string | Uint8Array): Buffer {
  return typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
}

/** The text before the first NUL. The library writes no NUL inside a string. */
function cString(buf: Buffer): string {
  const end = buf.indexOf(0);
  return buf.toString('utf8', 0, end < 0 ? buf.length : end);
}

/**
 * Calls a function that copies a string out, `fn(...args, buf, len, &needed)`,
 * growing the buffer once when the library asks for more. Returns the status
 * and the string.
 */
export function copyString(name: string, ...args: unknown[]): [number, string] {
  let buf = Buffer.alloc(256);
  const needed = [0];
  let s: number = call(name, ...args, buf, buf.length, needed);
  if (s === Status.DATUM_CONNECT_ERR_BUFFER_TOO_SMALL) {
    buf = Buffer.alloc(Number(needed[0]));
    s = call(name, ...args, buf, buf.length, needed);
  }
  return [s, s === Status.DATUM_CONNECT_OK ? cString(buf) : ''];
}

/** The calling thread's most recent error message. */
export function lastErrorMessage(): string {
  const [s, message] = copyString('datum_connect_last_error_message');
  return s === Status.DATUM_CONNECT_OK ? message : '';
}

/** The error for a failed call on this thread, with its message. */
export function errorOf(status: number, details?: ErrorDetails): ConnectError {
  return errorFor(status, lastErrorMessage(), details);
}

/** Throws the error for a failed call on this thread. */
export function check(status: number): void {
  if (status !== Status.DATUM_CONNECT_OK) throw errorOf(status);
}

/** A `datum_connect_ip6_prefix` as text, such as `"2001:db8:1::/96"`. */
export function formatPrefix(prefix: Buffer): string {
  const [s, text] = copyString('datum_connect_ip6_prefix_format', prefix);
  check(s);
  return text;
}

/** 16 address bytes as text, such as `"2001:db8:1::1"`. */
export function formatAddress(addr: Uint8Array): string {
  const p = Buffer.alloc(PREFIX_SIZE);
  p.set(addr.subarray(0, 16));
  p[16] = 128;
  return formatPrefix(p).replace(/\/128$/, '');
}
