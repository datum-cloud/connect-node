// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The contract's value objects: states, configuration, network, path,
 * stats and events.
 *
 * @module
 */

import { inspect } from 'node:util';
import koffi from 'koffi';
import { type ConnectError, errorFor, InvalidArgumentError, InvalidConfigError, Status } from './errors.ts';
import { Handle } from './ffi/handle.ts';
import { call, offMain, PREFIX_SIZE, type Ptr, Stats as StatsStruct } from './ffi/lib.ts';
import { check, copyString, formatAddress, formatPrefix, utf8 } from './ffi/strings.ts';

/** The inner MTU the provider assigns. */
export const INNER_MTU = 1280;

/** The client's states, with the contract's names. */
export const State = Object.freeze({
  Down: 'down',
  Connecting: 'connecting',
  Up: 'up',
  Fallback: 'fallback',
  Revoked: 'revoked',
  Replaced: 'replaced',
  Incompatible: 'incompatible',
} as const);

/** One of the client's states, by the contract's name. */
export type State = (typeof State)[keyof typeof State];

// datum_connect_state values, in order.
const STATES: readonly State[] = ['down', 'connecting', 'up', 'fallback', 'revoked', 'replaced', 'incompatible'];

/** The state for a `datum_connect_state` value. */
export function stateOf(code: number): State {
  return STATES[code] ?? 'down';
}

/** Whether a state ends the run and stays after it. */
export function isTerminal(state: State): boolean {
  return state === 'revoked' || state === 'replaced' || state === 'incompatible';
}

/** Whether a tunnel is up in this state, so the client has a network. */
export function isForwarding(state: State): boolean {
  return state === 'up' || state === 'fallback';
}

/** How a tunnel reached the provider. */
export type Transport = 'h3' | 'h2';

/** Which HTTP versions the client may use: HTTP/3 falling back to HTTP/2 (the default), or one only. */
export type TransportMode = 'auto' | 'h3' | 'h2';

const MODE_CODES: Readonly<Record<TransportMode, number>> = { auto: 0, h3: 1, h2: 2 };

function transportOf(code: number): Transport | undefined {
  return code === 1 ? 'h3' : code === 2 ? 'h2' : undefined;
}

/** The wait between reconnect attempts, in milliseconds. */
export interface Backoff {
  /** The first wait. Default 1000. */
  initial: number;
  /** The longest wait. Default 30000. */
  max: number;
}

/** A client's tunnel configuration. Durations are in milliseconds. */
export interface Config {
  /** Required. The provider's authority, `host` or `host:port`, sent exactly as the provider expects it. */
  authority: string;
  /** Required. The VPC to join, as `namespace/name`. */
  vpc: string;
  /** Where to connect, `host:port`, when it differs from `authority`. */
  endpoint?: string;
  /** The TLS server name to verify, when it differs from the authority's host. */
  serverName?: string;
  /** PEM certificates that verify the provider, instead of the system's trust store. */
  rootCAs?: string | Uint8Array;
  /** Which HTTP versions to use. Default `'auto'`. */
  transport?: TransportMode;
  /** How long a tunnel on HTTP/2 waits before trying to move back to HTTP/3. `null` never moves back. Default 30000. */
  h3Retry?: number | null;
  /** How long one connection attempt may take. Default 15000. */
  dialTimeout?: number;
  /** The reconnect backoff. Default 1000 doubling to 30000. */
  backoff?: Backoff;
}

function ms(value: number, name: string): number {
  const rounded = Math.round(value);
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(rounded))
    throw new InvalidConfigError(`${name} must be a duration from 0 to ${Number.MAX_SAFE_INTEGER} ms`);
  return rounded;
}

function setString(setter: string, cfg: Ptr, value: string | Uint8Array): void {
  const b = utf8(value);
  check(call(setter, cfg, b, b.length));
}

/** A new `datum_connect_config` holding `config`. The caller frees it. */
export function buildConfig(config: Config): Ptr {
  const out = [null];
  check(call('datum_connect_config_new', out));
  const cfg = out[0];
  try {
    setString('datum_connect_config_set_authority', cfg, config.authority ?? '');
    setString('datum_connect_config_set_vpc', cfg, config.vpc ?? '');
    if (config.endpoint) setString('datum_connect_config_set_endpoint', cfg, config.endpoint);
    if (config.serverName) setString('datum_connect_config_set_server_name', cfg, config.serverName);
    if (config.rootCAs && config.rootCAs.length > 0)
      setString('datum_connect_config_set_root_ca_pem', cfg, config.rootCAs);
    const mode = config.transport ?? 'auto';
    if (!Object.hasOwn(MODE_CODES, mode))
      throw new InvalidConfigError(`transport must be auto, h3 or h2, not ${String(mode)}`);
    check(call('datum_connect_config_set_transport', cfg, MODE_CODES[mode]));
    const h3Retry = config.h3Retry === undefined ? 30_000 : config.h3Retry === null ? 0 : ms(config.h3Retry, 'h3Retry');
    check(call('datum_connect_config_set_h3_retry_ms', cfg, h3Retry));
    check(call('datum_connect_config_set_dial_timeout_ms', cfg, ms(config.dialTimeout ?? 15_000, 'dialTimeout')));
    const backoff = config.backoff ?? { initial: 1000, max: 30_000 };
    check(
      call(
        'datum_connect_config_set_backoff_ms',
        cfg,
        ms(backoff.initial, 'backoff.initial'),
        ms(backoff.max, 'backoff.max'),
      ),
    );
  } catch (e) {
    call('datum_connect_config_free', cfg);
    throw e;
  }
  return cfg;
}

/** An IPv6 prefix. */
export class Prefix {
  /** The address, in canonical text form, such as `"2001:db8:1::"`. */
  readonly address: string;
  /** The prefix length, 0 to 128. */
  readonly length: number;

  constructor(address: string, length: number) {
    this.address = address;
    this.length = length;
    Object.freeze(this);
  }

  equals(other: Prefix): boolean {
    return this.address === other.address && this.length === other.length;
  }

  toString(): string {
    return `${this.address}/${this.length}`;
  }

  toJSON(): string {
    return this.toString();
  }

  [inspect.custom](): string {
    return `Prefix(${this.toString()})`;
  }
}

function readPrefix(bytes: Buffer): Prefix {
  const text = formatPrefix(bytes);
  const slash = text.lastIndexOf('/');
  return new Prefix(text.slice(0, slash), Number(text.slice(slash + 1)));
}

const networkHandles = new WeakMap<Network, Handle>();
// Each outstanding native call holds its owner, even when the caller drops
// the Network before the worker completes. Separate leases allow concurrent calls.
const networkApplications = new Set<{ owner: Network }>();

/** What the provider assigned. */
export class Network {
  /** The connector's delegated IPv6 prefix, such as a /96. */
  readonly prefix: Prefix;
  /** The IPv6 address the client sends from. */
  readonly address: string;
  /** The IPv6 destinations the client may reach through the tunnel. */
  readonly routes: readonly Prefix[];
  /** The inner packet size to configure on the device. */
  readonly mtu: number;

  constructor(prefix: Prefix, address: string, routes: readonly Prefix[], mtu: number) {
    this.prefix = prefix;
    this.address = address;
    this.routes = Object.freeze([...routes]);
    this.mtu = mtu;
    Object.freeze(this);
  }

  /** Whether two networks assign the same prefix, address, routes and MTU. */
  equals(other: Network | undefined | null): boolean {
    return (
      !!other &&
      this.prefix.equals(other.prefix) &&
      this.address === other.address &&
      this.mtu === other.mtu &&
      this.routes.length === other.routes.length &&
      this.routes.every((r, i) => other.routes[i]?.equals(r))
    );
  }

  /**
   * Applies this network to the interface named `ifname`.
   *
   * It sets the interface's MTU, assigns the address, brings it up and
   * routes each of the network's routes through it, removing what an
   * earlier network added that this one doesn't have. Applying the same
   * network again changes nothing. The client never does this itself.
   *
   * Needs Linux and `CAP_NET_ADMIN`. Rejects with `DeviceError` without
   * the privilege, for an unknown interface, or when the system refuses a
   * change; with `InvalidArgumentError` for a malformed name; and with
   * `UnsupportedError` on other platforms, before changing anything. Only a
   * network the client reported can be applied.
   */
  async apply(ifname: string): Promise<void> {
    const h = networkHandles.get(this);
    if (!h) throw new InvalidArgumentError('only a network the client reported can be applied');
    const name = utf8(ifname);
    // The library keeps the failure's message on the worker's thread, out
    // of reach here: the error says what the status means.
    const lease = { owner: this };
    networkApplications.add(lease);
    let s: number;
    try {
      s = await offMain('datum_connect_network_apply', name, name.length, h.ptr);
    } finally {
      networkApplications.delete(lease);
    }
    if (s === Status.DATUM_CONNECT_OK) return;
    const reason: Record<number, string> = {
      [Status.DATUM_CONNECT_ERR_INVALID_ARGUMENT]: `${JSON.stringify(ifname)} is not an interface name`,
      [Status.DATUM_CONNECT_ERR_DEVICE]: `apply the network to ${ifname}: no such interface, no CAP_NET_ADMIN, or the system refused a change`,
      [Status.DATUM_CONNECT_ERR_UNSUPPORTED]: 'applying a network is not supported on this platform or library build',
    };
    throw errorFor(s, reason[s] ?? `apply the network to ${ifname}`);
  }

  toString(): string {
    const routes = this.routes.map(String).join(', ') || 'none';
    return `${this.address} in ${this.prefix}, routes ${routes}, mtu ${this.mtu}`;
  }

  toJSON(): object {
    return { prefix: String(this.prefix), address: this.address, routes: this.routes.map(String), mtu: this.mtu };
  }

  [inspect.custom](): string {
    return `Network(${this.toString()})`;
  }
}

/** Reads a `datum_connect_network` and takes ownership of it: it is freed when the network is collected. */
export function takeNetwork(ptr: Ptr): Network {
  let n: Network;
  try {
    const prefix = Buffer.alloc(PREFIX_SIZE);
    check(call('datum_connect_network_prefix', ptr, prefix));
    const addr = Buffer.alloc(16);
    check(call('datum_connect_network_address', ptr, addr));
    const mtu = [0];
    check(call('datum_connect_network_mtu', ptr, mtu));
    const count = [0];
    check(call('datum_connect_network_route_count', ptr, count));
    const routes: Prefix[] = [];
    for (let i = 0; i < Number(count[0]); i++) {
      const r = Buffer.alloc(PREFIX_SIZE);
      check(call('datum_connect_network_route', ptr, i, r));
      routes.push(readPrefix(r));
    }
    n = new Network(readPrefix(prefix), formatAddress(addr), routes, Number(mtu[0]));
  } catch (e) {
    call('datum_connect_network_free', ptr);
    throw e;
  }
  networkHandles.set(n, new Handle(ptr, 'datum_connect_network_free', 'network', n));
  return n;
}

/** How the tunnel reached the provider. */
export interface Path {
  /** HTTP/3 or HTTP/2. */
  readonly transport: Transport;
  /** True when the preferred path failed, or was skipped, and this one was used instead. */
  readonly fallback: boolean;
}

/** Counters of what the client forwarded. They never reset while the client exists. */
export interface Stats {
  /** Packets sent into the tunnel. */
  readonly packetsOut: number;
  /** Bytes sent into the tunnel. */
  readonly bytesOut: number;
  /** Packets delivered to the device. */
  readonly packetsIn: number;
  /** Bytes delivered to the device. */
  readonly bytesIn: number;
  /** Tunnels that came up and later went down. */
  readonly reconnects: number;
  /** Packets dropped: outbound ones the packet rules refused, and inbound ones the device didn't take. */
  readonly dropped: number;
  /** The current tunnel's path, `null` while down. */
  readonly path: Path | null;
}

/** Reads `datum_connect_client_stats` for a client pointer. */
export function readStats(client: Ptr): Stats {
  const s: Record<string, number | bigint | boolean> = { size: koffi.sizeof(StatsStruct) };
  check(call('datum_connect_client_stats', client, s));
  const n = (k: string) => Number(s[k] ?? 0);
  const transport = transportOf(n('transport'));
  return Object.freeze({
    packetsOut: n('packets_out'),
    bytesOut: n('bytes_out'),
    packetsIn: n('packets_in'),
    bytesIn: n('bytes_in'),
    reconnects: n('reconnects'),
    dropped: n('dropped'),
    path: transport ? Object.freeze({ transport, fallback: Boolean(s.fallback) }) : null,
  });
}

/** One state change. */
export class Event {
  /** The state the client entered. */
  readonly state: State;
  /** The network, for `up` and `fallback`. */
  readonly network: Network | undefined;
  /** The path, for `up` and `fallback`. */
  readonly path: Path | undefined;
  /** Why, for `down` and the terminal states. A `down` with no error is the client stopping. */
  readonly error: ConnectError | undefined;

  constructor(state: State, network?: Network, path?: Path, error?: ConnectError) {
    this.state = state;
    this.network = network;
    this.path = path;
    this.error = error;
    Object.freeze(this);
  }

  toString(): string {
    if (this.network && this.path) return `${this.state} (${this.path.transport}): ${this.network}`;
    if (this.error) return `${this.state}: ${this.error.message}`;
    return this.state;
  }

  [inspect.custom](): string {
    return `Event(${this.toString()})`;
  }
}

/** Reads a `datum_connect_event`. It doesn't free it. */
export function readEvent(ptr: Ptr): Event {
  const st = [0];
  check(call('datum_connect_event_state', ptr, st));
  const state = stateOf(Number(st[0]));

  let network: Network | undefined;
  const nh = [null];
  if (call('datum_connect_event_network', ptr, nh) === Status.DATUM_CONNECT_OK && nh[0]) {
    network = takeNetwork(nh[0]);
  }

  let path: Path | undefined;
  const t = [0];
  const fb = [false];
  if (call('datum_connect_event_path', ptr, t, fb) === Status.DATUM_CONNECT_OK) {
    const transport = transportOf(Number(t[0]));
    if (transport) path = Object.freeze({ transport, fallback: Boolean(fb[0]) });
  }

  let error: ConnectError | undefined;
  const es = [0];
  const http = [0];
  if (call('datum_connect_event_error', ptr, es, http) === Status.DATUM_CONNECT_OK) {
    const [, message] = copyString('datum_connect_event_error_message', ptr);
    const [vs, versions] = copyString('datum_connect_event_supported_versions', ptr);
    error = errorFor(Number(es[0]), message, {
      httpStatus: Number(http[0]),
      supportedVersions: vs === Status.DATUM_CONNECT_OK ? versions.split(',').filter(Boolean) : [],
    });
  }
  return new Event(state, network, path, error);
}
