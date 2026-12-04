// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Credentials and the sources a client takes them from.
 *
 * A client asks its source for a credential on every connection attempt, so
 * a source can hand over a rotated one. Each source is backed by the C
 * library's own source; only {@link CallbackSource} runs JavaScript.
 *
 * @module
 */

import { timingSafeEqual } from 'node:crypto';
import { inspect } from 'node:util';
import koffi from 'koffi';
import { errorFor, InvalidArgumentError, NotRunningError, Status } from './errors.ts';
import { Handle } from './ffi/handle.ts';
import { CredentialFn, call, offMain, type Ptr } from './ffi/lib.ts';
import { check, utf8 } from './ffi/strings.ts';

const REDACTED = 'Credential([redacted])';

/** A bearer token. Two credentials are equal when their tokens are. It never prints its token. */
export class Credential {
  readonly #token: string;

  constructor(token: string) {
    if (typeof token !== 'string' || token === '') throw new InvalidArgumentError('a credential must not be empty');
    this.#token = token;
  }

  /** The token. */
  get token(): string {
    return this.#token;
  }

  /** Whether the tokens are equal, compared in constant time. */
  equals(other: Credential): boolean {
    const a = Buffer.from(this.#token);
    const b = Buffer.from(other.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}

const sourceKey = Symbol('credential source');
export const retainSource = Symbol('retain credential source');
export const releaseSource = Symbol('release credential source');

/**
 * Where a client gets its credential. Create one of the subclasses. A source
 * may be shared by several clients; each keeps it alive while it needs it.
 */
export class CredentialSource {
  readonly #handle: Handle;
  #users = 0;
  #closeRequested = false;

  protected constructor(key: typeof sourceKey, ptr: Ptr, callback?: bigint) {
    if (key !== sourceKey)
      throw new InvalidArgumentError('create a credential source with its public factory or subclass');
    this.#handle = new Handle(ptr, 'datum_connect_credential_source_free', 'credential source', this);
    if (callback !== undefined) this.#handle.holdCallback(callback);
  }

  /** @internal A client created from this source holds it until the client is freed. */
  [retainSource](): Ptr {
    if (this.#closeRequested) throw new NotRunningError('the credential source is closed');
    const p = this.#handle.ptr;
    this.#users++;
    return p;
  }

  /** @internal */
  [releaseSource](): void {
    this.#users--;
    this.#maybeFree();
  }

  /** Releases this source. Existing clients keep using it, and new clients cannot use it. */
  close(): void {
    this.#closeRequested = true;
    this.#maybeFree();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #maybeFree(): void {
    // A callback must stay registered while any client may still call it.
    if (this.#closeRequested && this.#users === 0) this.#handle.close();
  }
}

function newSource(fn: string, value: string | Uint8Array): Ptr {
  const b = utf8(value);
  const out = [null];
  check(call(fn, b, b.length, out));
  return out[0];
}

/** Always returns the same token. An empty token is an `InvalidConfigError`. */
export class StaticSource extends CredentialSource {
  constructor(token: string | Credential) {
    super(sourceKey, newSource('datum_connect_credential_static', token instanceof Credential ? token.token : token));
  }
}

/** Reads a bare token from a file on every attempt, so a rotated file is picked up. */
export class FileSource extends CredentialSource {
  constructor(path: string) {
    super(sourceKey, newSource('datum_connect_credential_file', path));
  }
}

/** Reads a bare token from an environment variable on every attempt. */
export class EnvSource extends CredentialSource {
  constructor(name: string) {
    super(sourceKey, newSource('datum_connect_credential_env', name));
  }
}

/**
 * Reads a grant, or a bare token, on every attempt. A grant is a JSON
 * object with `credential` and `vpc` fields; text that isn't a JSON object
 * is a bare token. Create one with {@link GrantSource.file} or
 * {@link GrantSource.env}.
 */
export class GrantSource extends CredentialSource {
  private constructor(key: typeof sourceKey, ptr: Ptr) {
    super(key, ptr);
  }

  /** A grant read from a file. */
  static file(path: string): GrantSource {
    return new GrantSource(sourceKey, newSource('datum_connect_credential_grant_file', path));
  }

  /** A grant read from an environment variable. */
  static env(name: string): GrantSource {
    return new GrantSource(sourceKey, newSource('datum_connect_credential_grant_env', name));
  }
}

/**
 * The VPC the grant in a file names, or `undefined` when it names none, as
 * a bare token doesn't. It reads the file through the library, so it
 * returns a promise.
 */
export async function grantVpc(path: string): Promise<string | undefined> {
  const p = utf8(path);
  let buf = Buffer.alloc(256);
  const needed = [0];
  let s: number = await offMain('datum_connect_grant_file_vpc', p, p.length, buf, buf.length, needed);
  if (s === Status.DATUM_CONNECT_ERR_BUFFER_TOO_SMALL) {
    buf = Buffer.alloc(Number(needed[0]));
    s = await offMain('datum_connect_grant_file_vpc', p, p.length, buf, buf.length, needed);
  }
  if (s === Status.DATUM_CONNECT_ERR_NOT_FOUND) return undefined;
  if (s !== Status.DATUM_CONNECT_OK) {
    // The message stayed on the worker's thread.
    throw errorFor(s, `read the grant in ${path}`);
  }
  const end = buf.indexOf(0);
  return buf.toString('utf8', 0, end < 0 ? buf.length : end);
}

/** What a credential callback returns: a token, a credential, or nothing for a failure. */
export type CredentialResult = string | Credential | undefined | null;

/** A function that supplies a credential, now or later. */
export type CredentialCallback = () => CredentialResult | PromiseLike<CredentialResult>;

function warn(what: string, e: unknown): void {
  // Never the message: it may hold a token.
  const kind = e instanceof Error ? e.constructor.name : typeof e;
  process.emitWarning(`datum-connect: ${what} (${kind})`, { code: 'DATUM_CONNECT_CREDENTIAL' });
}

function fail(request: Ptr): void {
  // The library reports every source failure with one fixed message.
  call('datum_connect_credential_request_fail', request, null, 0);
}

function reply(request: Ptr, result: CredentialResult): void {
  const token = result instanceof Credential ? result.token : result;
  if (typeof token !== 'string' || token === '') {
    fail(request);
    return;
  }
  const b = utf8(token);
  const s: number = call('datum_connect_credential_request_reply', request, b, b.length);
  // A malformed token answers the request with an error itself.
  if (s !== Status.DATUM_CONNECT_OK) warn('the credential callback returned a malformed token', undefined);
}

/**
 * Asks application code for a token on every attempt.
 *
 * `callback` takes no arguments and returns a token, a {@link Credential},
 * or a promise of either. It runs on the main thread, so it must not block;
 * a promise may take as long as it needs. Returning nothing or an empty
 * token, throwing, or rejecting is a source failure: the client retries it
 * with backoff. The error itself stays with the application; the package
 * reports only its class, through `process.emitWarning`.
 */
export class CallbackSource extends CredentialSource {
  constructor(callback: CredentialCallback) {
    if (typeof callback !== 'function') throw new InvalidArgumentError('callback must be a function');
    // The trampoline holds the callback, not this object, so an unused
    // source can still be collected.
    const cb = koffi.register((_ud: unknown, request: Ptr) => {
      let result: CredentialResult | PromiseLike<CredentialResult>;
      try {
        result = callback();
      } catch (e) {
        warn('the credential callback threw', e);
        fail(request);
        return;
      }
      Promise.resolve(result).then(
        (r) => reply(request, r),
        (e: unknown) => {
          warn('the credential callback rejected', e);
          fail(request);
        },
      );
    }, koffi.pointer(CredentialFn));
    const out = [null];
    try {
      check(call('datum_connect_credential_callback', cb, null, out));
    } catch (e) {
      koffi.unregister(cb);
      throw e;
    }
    super(sourceKey, out[0], cb);
  }
}
