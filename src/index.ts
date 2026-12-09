// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Datum Connect SDK for Node.js.
 *
 * It connects an application or a device outside Datum's platform to a
 * Galactic VPC (gVPC) through a MASQUE CONNECT-IP tunnel, over HTTP/3 with
 * fallback to HTTP/2. It keeps the tunnel up, reports its state, and hands
 * the caller the network to apply.
 *
 * It is a binding to `libdatum_connect`, the SDK's C library, which it
 * loads on first use from `DATUM_CONNECT_LIBRARY`, from the platform
 * package installed with it, or from the system library path.
 *
 * @see {@link https://github.com/datum-cloud/connect-node/blob/main/README.md#join-a-vpc-on-linux | Linux quickstart}
 *
 * @module
 */

import koffi from 'koffi';
import { InvalidArgumentError } from './errors.ts';
import { call, InitOptions as InitOptionsStruct } from './ffi/lib.ts';
import { check } from './ffi/strings.ts';

export { Client, type ClientEvents, type EventStream, type EventsOptions, type RunOptions } from './client.ts';
export {
  CallbackSource,
  Credential,
  type CredentialCallback,
  type CredentialResult,
  CredentialSource,
  EnvSource,
  FileSource,
  GrantSource,
  grantVpc,
  StaticSource,
} from './credential.ts';
export { Device, PacketDevice, type PacketDeviceOptions, type PacketHandler, type TunOptions } from './device.ts';
export {
  AlreadyRunningError,
  ConnectError,
  CredentialRefusedError,
  DeviceError,
  type ErrorKind,
  InCallbackError,
  IncompatibleContractError,
  InternalError,
  InvalidArgumentError,
  InvalidConfigError,
  LibraryError,
  NetworkChangedError,
  NoAssignmentError,
  NotRunningError,
  ProviderStatusError,
  QueueFullError,
  ReplacedError,
  RevokedError,
  TransientError,
  UnsupportedError,
} from './errors.ts';
export { disableLogging, type Logger, type LogLevel, setLogger } from './log.ts';
export {
  type Backoff,
  type Config,
  Event,
  INNER_MTU,
  isForwarding,
  isTerminal,
  Network,
  type Path,
  Prefix,
  State,
  type Stats,
  type Transport,
  type TransportMode,
} from './model.ts';

/** This package's version. */
export const version = '0.1.0';

/** The contract version the SDK meets, such as `"0.1"`. The client sends it with every request. */
export function contractVersion(): string {
  return String(call('datum_connect_contract_version') ?? '');
}

/** The C library's build version, which the client sends to the provider for diagnostics. */
export function sdkVersion(): string {
  return String(call('datum_connect_sdk_version') ?? '');
}

/** Options for {@link init}. */
export interface InitOptions {
  /** The library's runtime threads. 0, the default, means the library's default, 2; the most is 256. */
  workerThreads?: number;
}

/**
 * Sets the library's options. Call it before anything else, or not at all.
 *
 * Throws `AlreadyRunningError` once the library has started, and
 * `InvalidArgumentError` unless `workerThreads` is an integer from 0 to 256.
 */
export function init(options: InitOptions = {}): void {
  const workerThreads = options.workerThreads ?? 0;
  if (!Number.isInteger(workerThreads) || workerThreads < 0 || workerThreads > 256) {
    throw new InvalidArgumentError('workerThreads must be an integer from 0 to 256');
  }
  check(call('datum_connect_init', { size: koffi.sizeof(InitOptionsStruct), worker_threads: workerThreads }));
}
