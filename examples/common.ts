// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// The flags the examples share: how to reach the MASQUE provider and which
// credential to use.
//
// Connection settings can come from environment variables, so the examples
// can also run from a .env file without arguments.

import { readFileSync } from 'node:fs';
import { type ParseArgsConfig, parseArgs } from 'node:util';
import {
  type Config,
  ConnectError,
  type CredentialSource,
  GrantSource,
  grantVpc,
  type LogLevel,
  setLogger,
  type TransportMode,
} from '@datum-cloud/connect';

/** Exit code for bad flags or configuration, the same in every example. */
export const EXIT_CONFIG = 2;

/** A flag or the configuration it names is wrong: exit EXIT_CONFIG. */
export class UsageError extends Error {}

const env = process.env;

/** The shared flags, for parseArgs. */
export const SHARED_OPTIONS = {
  authority: { type: 'string', default: env.MASQUE_AUTHORITY },
  endpoint: { type: 'string', default: env.MASQUE_ENDPOINT },
  'server-name': { type: 'string', default: env.MASQUE_SERVER_NAME },
  ca: { type: 'string', default: env.MASQUE_CA_FILE },
  'ca-file': { type: 'string' },
  vpc: { type: 'string', default: env.MASQUE_VPC },
  'credential-file': { type: 'string', default: env.MASQUE_CREDENTIAL_FILE },
  'credential-env': { type: 'string', default: 'MASQUE_CREDENTIAL' },
  transport: { type: 'string', default: env.MASQUE_TRANSPORT ?? 'auto' },
  'h3-retry': { type: 'string', default: env.MASQUE_H3_RETRY },
  'log-level': { type: 'string', default: env.MASQUE_LOG_LEVEL ?? 'info' },
  help: { type: 'boolean', short: 'h' },
} as const satisfies ParseArgsConfig['options'];

/** The shared flags' help text. */
export const SHARED_HELP = `
  --authority HOST        the :authority the provider expects, exactly as configured there ($MASQUE_AUTHORITY)
  --endpoint HOST:PORT    host:port to dial; default the authority on port 443 ($MASQUE_ENDPOINT)
  --server-name NAME      TLS server name to verify; default the authority's host ($MASQUE_SERVER_NAME)
  --ca FILE               PEM file of the CA that signs the provider's certificate ($MASQUE_CA_FILE)
  --vpc NS/NAME           Galactic-VPC selector; default the grant JSON's vpc ($MASQUE_VPC)
  --credential-file FILE  the credential or the grant JSON, reread on every connect ($MASQUE_CREDENTIAL_FILE)
  --credential-env NAME   variable holding the credential or grant JSON (default MASQUE_CREDENTIAL)
  --transport MODE        auto, h3 or h2 ($MASQUE_TRANSPORT, default auto)
  --h3-retry DURATION     after falling back to HTTP/2, wait this long before moving back to HTTP/3,
                          such as 30s or 2m; negative turns it off ($MASQUE_H3_RETRY, default 30s)
  --log-level LEVEL       error, warn, info, debug or trace ($MASQUE_LOG_LEVEL, default info)`;

/** The parsed shared flags. */
export type SharedFlags = {
  [K in keyof typeof SHARED_OPTIONS]?: (typeof SHARED_OPTIONS)[K]['type'] extends 'boolean' ? boolean : string;
};

/** Parses argv with the shared flags and `extra`. Bad flags are a UsageError. */
export function parseFlags<O extends ParseArgsConfig['options']>(extra: O, allowPositionals = false) {
  try {
    return parseArgs({ options: { ...SHARED_OPTIONS, ...extra }, allowPositionals, strict: true });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'trace'];

/** A logger for the example itself, at --log-level, on stderr. */
export interface Log {
  error(msg: string): void;
  info(msg: string): void;
}

/** Sends the SDK's logs, and the example's, to stderr at --log-level. */
export async function initLogging(name: string, flags: SharedFlags): Promise<Log> {
  const level = flags['log-level'] ?? 'info';
  if (!LOG_LEVELS.includes(level)) throw new UsageError(`--log-level must be one of ${LOG_LEVELS.join(', ')}`);
  const at = LOG_LEVELS.indexOf(level);
  const line = (lvl: string, msg: string) => process.stderr.write(`${new Date().toISOString()} ${lvl} ${msg}\n`);
  await setLogger(
    {
      error: (m) => line('ERROR', m),
      warn: (m) => line('WARN', m),
      info: (m) => line('INFO', m),
      debug: (m) => line('DEBUG', m),
      trace: (m) => line('TRACE', m),
    },
    level as LogLevel,
  );
  return {
    error: (m) => line('ERROR', `${name}: ${m}`),
    info: (m) => {
      if (at >= 2) line('INFO', `${name}: ${m}`);
    },
  };
}

/** What the flags build: the configuration and the credential source. */
export interface Settings {
  config: Config;
  credential: CredentialSource;
}

/**
 * Builds the configuration and credential source. The VPC comes from --vpc,
 * or else from the grant. Throws UsageError for anything wrong.
 */
export async function settings(flags: SharedFlags): Promise<Settings> {
  if (!flags.authority) throw new UsageError('no authority: set --authority ($MASQUE_AUTHORITY)');

  let credential: CredentialSource;
  let vpcFromGrant: string | undefined;
  const credentialEnv = flags['credential-env'] ?? 'MASQUE_CREDENTIAL';
  const file = flags['credential-file'];
  if (file) {
    try {
      vpcFromGrant = await grantVpc(file);
    } catch (e) {
      if (e instanceof ConnectError) throw new UsageError(`--credential-file ${file}: ${e.message}`);
      throw e;
    }
    credential = GrantSource.file(file);
  } else if (process.env[credentialEnv]) {
    vpcFromGrant = vpcOf(process.env[credentialEnv] as string);
    credential = GrantSource.env(credentialEnv);
  } else {
    throw new UsageError(`no credential: set --credential-file ($MASQUE_CREDENTIAL_FILE) or $${credentialEnv}`);
  }

  // The grant names its VPC, so --vpc is needed only to override it or when
  // the credential is bare.
  const vpc = flags.vpc || vpcFromGrant;
  if (!vpc) {
    credential.close();
    throw new UsageError('no VPC: set --vpc ($MASQUE_VPC), or use the grant JSON as the credential');
  }

  let rootCAs: Buffer | undefined;
  const ca = flags['ca-file'] ?? flags.ca;
  if (ca) {
    try {
      rootCAs = readFileSync(ca);
    } catch (e) {
      credential.close();
      throw new UsageError(`--ca ${ca}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  }

  const transport = flags.transport ?? 'auto';
  if (!['auto', 'h3', 'h2'].includes(transport)) {
    credential.close();
    throw new UsageError('--transport must be auto, h3 or h2');
  }

  let h3Retry: number | null;
  try {
    h3Retry = parseH3Retry(flags['h3-retry']);
  } catch (e) {
    credential.close();
    throw e;
  }

  const config: Config = {
    authority: flags.authority,
    vpc,
    transport: transport as TransportMode,
    h3Retry,
  };
  if (flags.endpoint) config.endpoint = flags.endpoint;
  if (flags['server-name']) config.serverName = flags['server-name'];
  if (rootCAs) config.rootCAs = rootCAs;
  return { config, credential };
}

/** The vpc field of a grant, or undefined for a bare credential. */
function vpcOf(text: string): string | undefined {
  try {
    const grant: unknown = JSON.parse(text);
    if (grant && typeof grant === 'object' && 'vpc' in grant && typeof grant.vpc === 'string' && grant.vpc) {
      return grant.vpc;
    }
  } catch {
    // A bare credential.
  }
  return undefined;
}

/** --h3-retry in milliseconds: the default 30 s when unset, null when negative. */
function parseH3Retry(value: string | undefined): number | null {
  if (!value) return 30_000;
  if (value.startsWith('-')) return null;
  const ms = parseDuration(value);
  if (ms === 0) throw new UsageError('--h3-retry must be more than zero, or negative to turn it off');
  return ms;
}

/** Parses a duration such as 200ms, 30s, 1.5m or 2h, into milliseconds. */
export function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(s);
  if (!m) throw new UsageError(`${JSON.stringify(s)} is not a duration such as 200ms, 30s, 2m or 1h`);
  const unit: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  return Number(m[1]) * (unit[m[2] as string] as number);
}
