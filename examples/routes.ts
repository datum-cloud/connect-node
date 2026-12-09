// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// The client forwards a packet only when its destination is inside one of
// the routes the provider assigned, and drops any other packet locally,
// counting it in stats.dropped. These helpers let a program refuse such a
// destination up front instead. They need no native library.

import { isIPv4, isIPv6 } from 'node:net';

/** A prefix as the SDK reports it, such as one of `Network.routes`. */
export interface RoutePrefix {
  readonly address: string;
  readonly length: number;
}

/**
 * Parses an IPv4 address into 4 bytes or an unscoped IPv6 address,
 * including one ending in dotted IPv4, into 16. Anything else is undefined.
 */
export function addressBytes(address: string): Buffer | undefined {
  if (isIPv4(address)) return Buffer.from(address.split('.').map(Number));
  if (!isIPv6(address) || address.includes('%')) return undefined;

  let text = address;
  const colon = text.lastIndexOf(':');
  if (text.includes('.')) {
    const v4 = text.slice(colon + 1).split('.').map(Number);
    const hi = ((v4[0] ?? 0) << 8) | (v4[1] ?? 0);
    const lo = ((v4[2] ?? 0) << 8) | (v4[3] ?? 0);
    text = `${text.slice(0, colon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  const bytes = Buffer.alloc(16);
  for (const [index, group] of groups.entries()) bytes.writeUInt16BE(Number.parseInt(group, 16), index * 2);
  return bytes;
}

/**
 * Whether `address` is inside `prefix`. An address and a prefix of different
 * families never match, and neither does a malformed one.
 */
export function inPrefix(address: string, prefix: RoutePrefix): boolean {
  const a = addressBytes(address);
  const p = addressBytes(prefix.address);
  if (!a || !p || a.length !== p.length) return false;
  if (!Number.isInteger(prefix.length) || prefix.length < 0 || prefix.length > a.length * 8) return false;
  const whole = prefix.length >>> 3;
  if (!a.subarray(0, whole).equals(p.subarray(0, whole))) return false;
  const bits = prefix.length & 7;
  if (bits === 0) return true;
  const mask = (0xff << (8 - bits)) & 0xff;
  return ((a[whole] ?? 0) & mask) === ((p[whole] ?? 0) & mask);
}

/**
 * Returns why the client would drop a packet to `address`, naming the
 * address and the routes, or undefined when one of `routes` contains it.
 */
export function outsideRoutes(address: string, routes: readonly RoutePrefix[]): string | undefined {
  if (routes.some((r) => inPrefix(address, r))) return undefined;
  const list = routes.map((r) => `${r.address}/${r.length}`).join(', ') || 'none';
  return `${address} is outside the assigned routes (${list}), so the client would drop every packet to it`;
}
