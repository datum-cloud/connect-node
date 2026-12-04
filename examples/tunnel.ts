// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Tunnel is an example of a VPN-style client built on the SDK, the shape
// datum-connect takes.
//
// It joins a Datum gVPC through the MASQUE provider: it creates a TUN
// interface, keeps a tunnel up with a Client, and applies the assigned
// address and the VPC's routes to the interface with Network.apply, so any
// process on the host reaches gVPC workloads directly.
//
// It shows the pieces an application wires together: Client with the MASQUE
// configuration, Device.tun for the device, the events loop that applies
// each network, and the errors that end the run.
//
// It needs Linux, root (or CAP_NET_ADMIN) and /dev/net/tun. With a command
// after `--`, it waits for the tunnel, runs the command, and exits with the
// command's status:
//
//   task example:tunnel -- curl -sS http://[2001:db8:ff::1]/

import { type ChildProcess, spawn } from 'node:child_process';
import { constants } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  Client,
  ConnectError,
  Device,
  DeviceError,
  disableLogging,
  IncompatibleContractError,
  InvalidConfigError,
  isForwarding,
  ReplacedError,
  RevokedError,
  UnsupportedError,
} from '@datum-cloud/connect';
import { EXIT_CONFIG, initLogging, type Log, parseFlags, SHARED_HELP, settings, UsageError } from './common.ts';

// Exit codes besides 0 and the command's own status.
const EXIT_SETUP = 1; // the TUN or network setup failed
// EXIT_CONFIG = 2: bad flags or configuration
const EXIT_REVOKED = 3; // the credential stays refused
const EXIT_REPLACED = 4; // another session took over the connector
const EXIT_INCOMPATIBLE = 5; // the provider refused the contract version
const EXIT_NOT_FOUND = 127; // the command could not be started
const COMMAND_GRACE_MS = 2000;

const USAGE = `usage: tunnel.ts [flags] [-- command...]

Join a gVPC through a TUN interface, optionally running one command once the tunnel is up.
${SHARED_HELP}
  --tun NAME              TUN interface name ($MASQUE_TUN, default masque0)
`;

async function main(): Promise<number> {
  let log: Log;
  let client: Client;
  let tunName: string;
  let command: string[];
  try {
    const { values, positionals } = parseFlags(
      { tun: { type: 'string', default: process.env.MASQUE_TUN ?? 'masque0' } },
      true,
    );
    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    log = await initLogging('tunnel', values);
    tunName = values.tun ?? 'masque0';
    command = positionals;
    const s = await settings(values);
    try {
      client = new Client(s.config, s.credential);
    } finally {
      // A successful client holds its own reference to the source.
      s.credential.close();
    }
  } catch (e) {
    if (e instanceof UsageError || e instanceof InvalidConfigError) {
      process.stderr.write(`tunnel: ${e.message}\n`);
      return EXIT_CONFIG;
    }
    throw e;
  }

  let tun: Device | undefined;
  try {
    try {
      tun = Device.tun({ name: tunName });
    } catch (e) {
      if (e instanceof DeviceError || e instanceof UnsupportedError) {
        log.error(`create TUN: ${e.message}; a container needs --cap-add NET_ADMIN and --device /dev/net/tun`);
        return EXIT_SETUP;
      }
      throw e;
    }
    return await run(client, tun, command, log);
  } finally {
    try {
      await client.close();
    } finally {
      tun?.close();
    }
  }
}

async function run(client: Client, tun: Device, command: string[], log: Log): Promise<number> {
  const name = tun.name;
  if (!name) throw new Error('the TUN device has no interface name');
  let exitCode = 0;
  let child: Command | undefined;

  // A signal stops the client; the loop below then sees the run end.
  const onSignal = () => client.stop();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    client.start(tun);
    // events() ends when the run does: after stop(), or a terminal state.
    for await (const ev of client.events()) {
      if (!isForwarding(ev.state) || !ev.network) {
        // The library logs a down with its error, and reconnects.
        continue;
      }
      try {
        await ev.network.apply(name);
      } catch (e) {
        if (!(e instanceof ConnectError)) throw e;
        log.error(`apply network: ${e.message}`);
        exitCode = EXIT_SETUP;
        client.stop();
        continue;
      }
      log.info(
        `network applied: interface=${name} state=${ev.state} transport=${ev.path?.transport ?? '?'} ` +
          `address=${ev.network.address} routes=${ev.network.routes.join(', ')}`,
      );
      child ??= command.length > 0 ? new Command(command, client) : undefined;
    }

    try {
      await client.wait();
    } catch (e) {
      log.error(`stopped: ${(e as Error).message}`);
      if (e instanceof RevokedError) return EXIT_REVOKED;
      if (e instanceof ReplacedError) return EXIT_REPLACED;
      if (e instanceof IncompatibleContractError) return EXIT_INCOMPATIBLE;
      return EXIT_SETUP;
    }
    return exitCode || child?.status || 0;
  } finally {
    try {
      await child?.stop(log);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
  }
}

/** Runs a command with the example's stdio, and stops the client when it exits. */
class Command {
  status: number | undefined;
  readonly #proc: ChildProcess;
  readonly #exited: Promise<void>;
  #stopping = false;

  constructor(argv: string[], client: Client) {
    this.#proc = spawn(argv[0] as string, argv.slice(1), { stdio: 'inherit' });
    this.#exited = new Promise((resolve) => {
      this.#proc.on('error', (e: NodeJS.ErrnoException) => {
        process.stderr.write(`tunnel: ${argv[0]}: ${e.code === 'ENOENT' ? 'command not found' : e.message}\n`);
      });
      this.#proc.once('close', (code, signal) => {
        // 128 plus the signal when a signal ended it, as a shell reports.
        this.status =
          this.#proc.pid === undefined
            ? EXIT_NOT_FOUND
            : (code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0));
        resolve();
        if (!this.#stopping) client.stop();
      });
    });
  }

  /** Give the direct child a grace period, escalate, and bound the wait. */
  async stop(log: Log): Promise<void> {
    if (this.status !== undefined) return;
    this.#stopping = true;
    this.#proc.kill('SIGTERM');
    const force = setTimeout(() => this.#proc.kill('SIGKILL'), COMMAND_GRACE_MS);
    const deadline = new AbortController();
    try {
      await Promise.race([this.#exited, sleep(2 * COMMAND_GRACE_MS, undefined, { signal: deadline.signal })]);
      if (this.status === undefined) {
        log.error('the command did not exit after SIGKILL');
        this.#proc.unref();
      }
    } finally {
      clearTimeout(force);
      deadline.abort();
    }
  }
}

try {
  process.exitCode = await main();
} finally {
  await disableLogging();
}
