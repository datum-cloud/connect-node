// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The SDK's errors.
 *
 * Every error is a {@link ConnectError}. Its `kind` names the contract's
 * error kind, and each kind has its own subclass, so callers can catch the
 * ones they handle with `instanceof`.
 *
 * @module
 */

/** `datum_connect_status` values. They mirror `datum_connect.h`. */
export const Status = Object.freeze({
  DATUM_CONNECT_OK: 0,
  DATUM_CONNECT_ERR_INVALID_CONFIG: 1,
  DATUM_CONNECT_ERR_CREDENTIAL_REFUSED: 2,
  DATUM_CONNECT_ERR_REVOKED: 3,
  DATUM_CONNECT_ERR_REPLACED: 4,
  DATUM_CONNECT_ERR_INCOMPATIBLE_CONTRACT: 5,
  DATUM_CONNECT_ERR_NETWORK_CHANGED: 6,
  DATUM_CONNECT_ERR_NO_ASSIGNMENT: 7,
  DATUM_CONNECT_ERR_PROVIDER_STATUS: 8,
  DATUM_CONNECT_ERR_DEVICE: 9,
  DATUM_CONNECT_ERR_TRANSIENT: 10,
  DATUM_CONNECT_ERR_UNSUPPORTED: 11,
  DATUM_CONNECT_ERR_ALREADY_RUNNING: 12,
  DATUM_CONNECT_ERR_NULL: 100,
  DATUM_CONNECT_ERR_UTF8: 101,
  DATUM_CONNECT_ERR_BUFFER_TOO_SMALL: 102,
  DATUM_CONNECT_ERR_TIMEOUT: 103,
  DATUM_CONNECT_ERR_FULL: 104,
  DATUM_CONNECT_ERR_INVALID_ARGUMENT: 105,
  DATUM_CONNECT_ERR_NOT_RUNNING: 106,
  DATUM_CONNECT_ERR_NOT_FOUND: 107,
  DATUM_CONNECT_ERR_STOPPED: 108,
  DATUM_CONNECT_ERR_IN_CALLBACK: 109,
  DATUM_CONNECT_ERR_PANIC: 199,
});

const NAMES: ReadonlyMap<number, string> = new Map(Object.entries(Status).map(([name, code]) => [code, name]));

/** The name of a status, such as `"DATUM_CONNECT_ERR_REVOKED"`. */
export function statusName(status: number): string {
  return NAMES.get(status) ?? `DATUM_CONNECT_STATUS_${status}`;
}

/** The contract's error kinds, plus the binding's own call errors. */
export type ErrorKind =
  // The contract's kinds.
  | 'CredentialRefused'
  | 'Revoked'
  | 'Replaced'
  | 'IncompatibleContract'
  | 'NetworkChanged'
  | 'NoAssignment'
  | 'ProviderStatus'
  | 'InvalidConfig'
  // Failures the client retries with backoff.
  | 'Device'
  | 'Transient'
  // Errors from using the API.
  | 'Unsupported'
  | 'AlreadyRunning'
  | 'NotRunning'
  | 'QueueFull'
  | 'InvalidArgument'
  | 'InCallback'
  | 'Library'
  | 'Internal';

/** Options every {@link ConnectError} takes. */
export interface ConnectErrorOptions {
  /** The C library's status code. */
  status?: number;
  /** The error that caused this one. */
  cause?: unknown;
}

/** An error from the SDK. */
export class ConnectError extends Error {
  /** Which kind of error this is. */
  get kind(): ErrorKind {
    return 'Internal';
  }
  /** The C library's status code, or 0 when the error is the binding's own. */
  readonly status: number;
  /** The status's name, such as `"DATUM_CONNECT_ERR_REVOKED"`. */
  readonly code: string;

  constructor(message: string, options: ConnectErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.status = options.status ?? 0;
    this.code = statusName(this.status);
  }

  override get name(): string {
    return this.constructor.name;
  }

  /** Whether this error ends a run. */
  get terminal(): boolean {
    return this.kind === 'Revoked' || this.kind === 'Replaced' || this.kind === 'IncompatibleContract';
  }
}

/** The configuration is incomplete or malformed. */
export class InvalidConfigError extends ConnectError {
  override get kind(): ErrorKind {
    return 'InvalidConfig';
  }
}

/** The provider refused the credential. */
export class CredentialRefusedError extends ConnectError {
  override get kind(): ErrorKind {
    return 'CredentialRefused';
  }
}

/** The credential stays refused. Terminal. */
export class RevokedError extends ConnectError {
  override get kind(): ErrorKind {
    return 'Revoked';
  }
}

/** Another session took over this client's identity. Terminal. */
export class ReplacedError extends ConnectError {
  override get kind(): ErrorKind {
    return 'Replaced';
  }
}

/** The provider doesn't support the SDK's contract version. Terminal. */
export class IncompatibleContractError extends ConnectError {
  /** The contract versions the provider supports, when it said. */
  readonly supportedVersions: readonly string[];

  constructor(message: string, options: ConnectErrorOptions & { supportedVersions?: readonly string[] } = {}) {
    super(message, options);
    this.supportedVersions = Object.freeze([...(options.supportedVersions ?? [])]);
  }

  override get kind(): ErrorKind {
    return 'IncompatibleContract';
  }
}

/** The client ended a tunnel because the host network changed. */
export class NetworkChangedError extends ConnectError {
  override get kind(): ErrorKind {
    return 'NetworkChanged';
  }
}

/** The provider admitted the request but assigned no address. */
export class NoAssignmentError extends ConnectError {
  override get kind(): ErrorKind {
    return 'NoAssignment';
  }
}

/** The provider refused the request with an HTTP status. */
export class ProviderStatusError extends ConnectError {
  /** The HTTP status, or 0 when the library didn't say. */
  readonly httpStatus: number;

  constructor(message: string, options: ConnectErrorOptions & { httpStatus?: number } = {}) {
    super(message, options);
    this.httpStatus = options.httpStatus ?? 0;
  }

  override get kind(): ErrorKind {
    return 'ProviderStatus';
  }
}

/** The device failed, or needs privileges the process lacks. */
export class DeviceError extends ConnectError {
  override get kind(): ErrorKind {
    return 'Device';
  }
}

/** A failure the client retries. */
export class TransientError extends ConnectError {
  override get kind(): ErrorKind {
    return 'Transient';
  }
}

/** Not supported on this platform or library build. */
export class UnsupportedError extends ConnectError {
  override get kind(): ErrorKind {
    return 'Unsupported';
  }
}

/** The client has a run in progress, or the device serves another client's run. */
export class AlreadyRunningError extends ConnectError {
  override get kind(): ErrorKind {
    return 'AlreadyRunning';
  }
}

/** The client never started, or the object is closed. */
export class NotRunningError extends ConnectError {
  override get kind(): ErrorKind {
    return 'NotRunning';
  }
}

/** A packet device's queue is full; the packet was not queued. */
export class QueueFullError extends ConnectError {
  override get kind(): ErrorKind {
    return 'QueueFull';
  }
}

/** An argument is out of range or malformed. */
export class InvalidArgumentError extends ConnectError {
  override get kind(): ErrorKind {
    return 'InvalidArgument';
  }
}

/**
 * A call that waits was made from a library callback, where it would
 * deadlock, and the library refused it. It means a bug in this package.
 */
export class InCallbackError extends ConnectError {
  override get kind(): ErrorKind {
    return 'InCallback';
  }
}

/** The C library could not be found or loaded, or has another ABI version. */
export class LibraryError extends ConnectError {
  override get kind(): ErrorKind {
    return 'Library';
  }
}

/** The library failed in a way the binding didn't expect. */
export class InternalError extends ConnectError {}

type ErrorClass = new (message: string, options?: ConnectErrorOptions) => ConnectError;

const BY_STATUS: ReadonlyMap<number, ErrorClass> = new Map<number, ErrorClass>([
  [Status.DATUM_CONNECT_ERR_INVALID_CONFIG, InvalidConfigError],
  [Status.DATUM_CONNECT_ERR_CREDENTIAL_REFUSED, CredentialRefusedError],
  [Status.DATUM_CONNECT_ERR_REVOKED, RevokedError],
  [Status.DATUM_CONNECT_ERR_REPLACED, ReplacedError],
  [Status.DATUM_CONNECT_ERR_INCOMPATIBLE_CONTRACT, IncompatibleContractError],
  [Status.DATUM_CONNECT_ERR_NETWORK_CHANGED, NetworkChangedError],
  [Status.DATUM_CONNECT_ERR_NO_ASSIGNMENT, NoAssignmentError],
  [Status.DATUM_CONNECT_ERR_PROVIDER_STATUS, ProviderStatusError],
  [Status.DATUM_CONNECT_ERR_DEVICE, DeviceError],
  [Status.DATUM_CONNECT_ERR_TRANSIENT, TransientError],
  [Status.DATUM_CONNECT_ERR_UNSUPPORTED, UnsupportedError],
  [Status.DATUM_CONNECT_ERR_ALREADY_RUNNING, AlreadyRunningError],
  [Status.DATUM_CONNECT_ERR_NOT_RUNNING, NotRunningError],
  // No run is in progress to wait on.
  [Status.DATUM_CONNECT_ERR_STOPPED, NotRunningError],
  [Status.DATUM_CONNECT_ERR_IN_CALLBACK, InCallbackError],
  [Status.DATUM_CONNECT_ERR_FULL, QueueFullError],
  [Status.DATUM_CONNECT_ERR_INVALID_ARGUMENT, InvalidArgumentError],
  [Status.DATUM_CONNECT_ERR_UTF8, InvalidArgumentError],
  [Status.DATUM_CONNECT_ERR_NULL, InvalidArgumentError],
]);

/** Details some errors carry besides the message. */
export interface ErrorDetails {
  httpStatus?: number;
  supportedVersions?: readonly string[];
}

/** The error for a library status. */
export function errorFor(status: number, message: string, details: ErrorDetails = {}): ConnectError {
  const text = message || statusName(status);
  const cls = BY_STATUS.get(status);
  if (cls === IncompatibleContractError) {
    return new IncompatibleContractError(text, { status, supportedVersions: details.supportedVersions ?? [] });
  }
  if (cls === ProviderStatusError) {
    return new ProviderStatusError(text, { status, httpStatus: details.httpStatus ?? 0 });
  }
  return new (cls ?? InternalError)(text, { status });
}
