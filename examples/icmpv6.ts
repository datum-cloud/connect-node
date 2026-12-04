// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

import { isIPv6 } from 'node:net';

const IPV6_HEADER_SIZE = 40;
const ICMPV6 = 58;
const ECHO_REQUEST = 128;
const ECHO_REPLY = 129;
const ECHO_HEADER_SIZE = 8;
const PAYLOAD = Buffer.from('datum-connect probe');

/** Parses an unscoped IPv6 address in hexadecimal notation. */
export function ipv6Bytes(address: string): Buffer | undefined {
  if (!isIPv6(address) || /[.%]/.test(address)) return undefined;

  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  const bytes = Buffer.alloc(16);
  for (const [index, group] of groups.entries()) bytes.writeUInt16BE(Number.parseInt(group, 16), index * 2);
  return bytes;
}

/** The ICMPv6 checksum covers the IPv6 pseudo-header and the ICMPv6 message. */
function checksum(src: Buffer, dst: Buffer, body: Buffer): number {
  const pseudo = Buffer.alloc(IPV6_HEADER_SIZE);
  src.copy(pseudo, 0);
  dst.copy(pseudo, 16);
  pseudo.writeUInt32BE(body.length, 32);
  pseudo[39] = ICMPV6;
  const data = Buffer.concat([pseudo, body, Buffer.alloc(body.length % 2)]);
  let sum = 0;
  for (let i = 0; i < data.length; i += 2) sum += data.readUInt16BE(i);
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  return ~sum & 0xffff;
}

/** An IPv6 packet holding an ICMPv6 Echo Request. */
export function echoRequest(src: Buffer, dst: Buffer, identifier: number, sequence: number): Buffer {
  const body = Buffer.concat([Buffer.alloc(ECHO_HEADER_SIZE), PAYLOAD]);
  body[0] = ECHO_REQUEST;
  body.writeUInt16BE(identifier, 4);
  body.writeUInt16BE(sequence, 6);
  body.writeUInt16BE(checksum(src, dst, body), 2);

  const header = Buffer.alloc(IPV6_HEADER_SIZE);
  header[0] = 0x60;
  header.writeUInt16BE(body.length, 4);
  header[6] = ICMPV6;
  header[7] = 64;
  src.copy(header, 8);
  dst.copy(header, 24);
  return Buffer.concat([header, body]);
}

/**
 * Returns the sequence of an Echo Reply from the target to the assigned address.
 * The probe handles direct ICMPv6 packets without IPv6 extension headers.
 */
export function echoReplySequence(
  packet: Buffer,
  target: Buffer,
  assigned: Buffer,
  identifier: number,
): number | undefined {
  if (packet.length !== IPV6_HEADER_SIZE + ECHO_HEADER_SIZE + PAYLOAD.length) return undefined;
  if (packet.readUInt8(0) >>> 4 !== 6 || packet[6] !== ICMPV6) return undefined;
  if (packet.readUInt16BE(4) !== packet.length - IPV6_HEADER_SIZE) return undefined;
  if (!packet.subarray(8, 24).equals(target) || !packet.subarray(24, 40).equals(assigned)) return undefined;

  const body = packet.subarray(IPV6_HEADER_SIZE);
  if (body[0] !== ECHO_REPLY || body[1] !== 0 || body.readUInt16BE(4) !== identifier) return undefined;
  if (!body.subarray(ECHO_HEADER_SIZE).equals(PAYLOAD) || checksum(target, assigned, body) !== 0) return undefined;
  return body.readUInt16BE(6);
}
