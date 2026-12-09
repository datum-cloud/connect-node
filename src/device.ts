// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Devices: the host side of a tunnel.
 *
 * A device belongs to the caller. A client never closes it, and stopping a
 * client leaves it open. Close a device after the clients using it stopped;
 * closing one earlier frees it once their runs end.
 *
 * @module
 */

import koffi from 'koffi';
import { InvalidArgumentError, NotRunningError } from './errors.ts';
import { Handle } from './ffi/handle.ts';
import { call, PacketFn, type Ptr } from './ffi/lib.ts';
import { check, copyString, utf8 } from './ffi/strings.ts';
import { INNER_MTU } from './model.ts';

const deviceKey = Symbol('device');
const deviceHandle = Symbol('device handle');
const openDevice = Symbol('open device');
export const attachDevice = Symbol('attach device');
export const detachDevice = Symbol('detach device');

/** Options for {@link Device.tun}. */
export interface TunOptions {
  /** The interface name. Default: one the system picks. */
  name?: string;
  /** The interface's MTU. Default {@link INNER_MTU}. */
  mtu?: number;
}

/** A device. Create one with {@link Device.tun}, {@link Device.fromFd} or {@link PacketDevice}. */
export class Device {
  /** @internal */
  readonly [deviceHandle]: Handle;
  // Clients whose runs use this device. The library may call its packet
  // callback until each of those runs has ended.
  readonly #runs = new Set<object>();
  #closeRequested = false;

  protected constructor(key: typeof deviceKey, ptr: Ptr) {
    if (key !== deviceKey) throw new InvalidArgumentError('create a device with a Device factory or PacketDevice');
    this[deviceHandle] = new Handle(ptr, 'datum_connect_device_free', 'device', this);
  }

  /**
   * Creates a TUN interface. Needs the privileges the platform asks for
   * (`CAP_NET_ADMIN` on Linux, root on macOS); without them it throws
   * `DeviceError`.
   */
  static tun(options: TunOptions = {}): Device {
    const name = utf8(options.name ?? '');
    const mtu = options.mtu ?? INNER_MTU;
    if (!Number.isInteger(mtu) || mtu < 1280 || mtu > 65535) {
      throw new InvalidArgumentError('mtu must be an integer from 1280 to 65535');
    }
    const out = [null];
    check(call('datum_connect_device_tun_create', name, name.length, mtu, out));
    return new Device(deviceKey, out[0]);
  }

  /**
   * Uses a TUN file descriptor an OS VPN framework handed over. The library
   * duplicates it, so the caller keeps and closes its own. The duplicate is
   * set non-blocking, which also affects the caller's. Unix only.
   */
  static fromFd(fd: number): Device {
    if (!Number.isInteger(fd) || fd < 0 || fd > 2147483647) {
      throw new InvalidArgumentError('fd must be an integer from 0 to 2147483647');
    }
    const out = [null];
    check(call('datum_connect_device_from_fd', fd, out));
    return new Device(deviceKey, out[0]);
  }

  /** A TUN device's interface name, `undefined` for other devices. */
  get name(): string | undefined {
    const [s, name] = copyString('datum_connect_device_name', this[deviceHandle].ptr);
    return s === 0 ? name : undefined;
  }

  /** Whether {@link close} was called. */
  get closed(): boolean {
    return this.#closeRequested || this[deviceHandle].closed;
  }

  /** @internal A client's run starts using the device. */
  [attachDevice](run: object): Ptr {
    this[openDevice]();
    const p = this[deviceHandle].ptr;
    this.#runs.add(run);
    return p;
  }

  /** @internal Throws when the device is closed, or closing. */
  [openDevice](): void {
    if (this.closed) throw new NotRunningError('the device is closed');
  }

  /** @internal A client's run has ended: the library calls the device no more for it. */
  [detachDevice](run: object): void {
    this.#runs.delete(run);
    this.#maybeFree();
  }

  /**
   * Frees the device and closes what the library opened for it. While a
   * client still runs on it, that happens when the run ends.
   */
  close(): void {
    this.#closeRequested = true;
    this.#maybeFree();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #maybeFree(): void {
    if (this.#closeRequested && this.#runs.size === 0) this[deviceHandle].close();
  }
}

/** Receives each IPv6 packet from the tunnel. */
export type PacketHandler = (packet: Buffer) => void;

/** Options for {@link PacketDevice}. */
export interface PacketDeviceOptions {
  /** How many packets {@link PacketDevice.send} queues at most. Default 256. */
  queue?: number;
}

/**
 * A device where the application hands packets in and takes them out.
 *
 * `onPacket` receives each IPv6 packet from the tunnel as a `Buffer` the
 * application owns. It runs on the main thread, and the library waits for
 * it to return, so it must return quickly. {@link send} queues packets for
 * the tunnel.
 */
export class PacketDevice extends Device {
  constructor(onPacket: PacketHandler, options: PacketDeviceOptions = {}) {
    if (typeof onPacket !== 'function') throw new InvalidArgumentError('onPacket must be a function');
    const queue = options.queue ?? 256;
    if (!Number.isSafeInteger(queue) || queue < 1) throw new InvalidArgumentError('queue must be a positive integer');
    // The trampoline holds the handler, not the device, so an unused
    // device can still be collected.
    const cb = koffi.register((_ud: unknown, packet: unknown, len: number | bigint) => {
      try {
        const bytes = koffi.decode(packet, koffi.array('uint8_t', Number(len))) as Uint8Array;
        onPacket(Buffer.from(bytes));
      } catch (e) {
        // Nothing may unwind into the library.
        process.emitWarning(`datum-connect: the packet handler threw: ${e instanceof Error ? e.message : String(e)}`, {
          code: 'DATUM_CONNECT_PACKET_HANDLER',
        });
      }
    }, koffi.pointer(PacketFn));
    const out = [null];
    try {
      check(call('datum_connect_device_packets_new', cb, null, queue, out));
    } catch (e) {
      koffi.unregister(cb);
      throw e;
    }
    super(deviceKey, out[0]);
    this[deviceHandle].holdCallback(cb);
  }

  /**
   * Queues a copy of `packet` for the tunnel without blocking. Throws
   * `QueueFullError` when the queue is full; the packet is then not queued.
   */
  send(packet: Uint8Array): void {
    this[openDevice]();
    check(call('datum_connect_device_packets_send', this[deviceHandle].ptr, packet, packet.length));
  }
}
