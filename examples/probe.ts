// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Probe pings a gVPC address through the tunnel, without a TUN interface or
// privileges: the quickest check of a provider and a credential.
//
// It runs a client on a packet I/O device (PacketDevice), once per
// transport: HTTP/3, then HTTP/2, or only the one --transport names. Each
// time it waits for the tunnel, prints what the provider assigned, sends
// ICMPv6 echo requests in with PacketDevice.send and counts the replies that
// come out through its packet handler.
//
// The provider refuses a connector's new session with a 503 until it has
// released the previous one, so the second transport can take up to a
// minute to come up; the client retries, for up to --connect-within seconds.
//
// The target must be inside the routes the provider assigned: the client
// drops a packet to any other address without sending it. The probe checks
// the target against those routes before it sends anything.
//
// It exits 0 when every transport it tried got at least one reply, 1 when
// one got none or never came up, and 2 for bad flags or configuration,
// including a target outside the assigned routes.
//
//   task example:probe -- --authority masque.example.net --to 2001:db8:ff::1

import { setTimeout as sleep } from 'node:timers/promises';
import {
  Client,
  type Config,
  type CredentialSource,
  disableLogging,
  type Event,
  type HttpMode,
  InvalidConfigError,
  isForwarding,
  isTerminal,
  PacketDevice,
} from '@datum-cloud/connect';
import { EXIT_CONFIG, initLogging, type Log, parseFlags, SHARED_HELP, settings, UsageError } from './common.ts';
import { echoReplySequence, echoRequest, ipv6Bytes } from './icmpv6.ts';
import { outsideRoutes } from './routes.ts';

const USAGE = `usage: probe.ts [flags]

Ping a gVPC address through the tunnel, once per transport.
${SHARED_HELP}
  --to ADDRESS            unscoped hexadecimal IPv6 address to ping, inside the
                          routes the provider assigns ($MASQUE_PROBE_TO)
  --count N               echo requests per transport, 1 to 65536 (default 5)
  --interval SECONDS      seconds between requests (default 0.2)
  --connect-within SECS   seconds to wait for each tunnel (default 90)
`;

interface Options {
  to: Buffer;
  toText: string;
  count: number;
  interval: number;
  connectWithin: number;
}

async function main(): Promise<number> {
  let log: Log;
  let opts: Options;
  let s: Awaited<ReturnType<typeof settings>>;
  try {
    const { values } = parseFlags({
      to: { type: 'string', default: process.env.MASQUE_PROBE_TO },
      count: { type: 'string', default: '5' },
      interval: { type: 'string', default: '0.2' },
      'connect-within': { type: 'string', default: '90' },
    });
    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    log = await initLogging('probe', values);
    if (!values.to) throw new UsageError('no address to ping: set --to ($MASQUE_PROBE_TO)');
    const to = ipv6Bytes(values.to);
    if (!to) throw new UsageError('--to must be an unscoped IPv6 address in hexadecimal notation');
    const count = Number(values.count);
    if (!Number.isInteger(count) || count < 1 || count > 65_536) {
      throw new UsageError('--count must be an integer from 1 to 65536');
    }
    opts = {
      to,
      toText: values.to,
      count,
      interval: milliseconds('--interval', values.interval, 0),
      connectWithin: milliseconds('--connect-within', values['connect-within'], 1),
    };
    s = await settings(values);
    // Fail on a bad configuration before connecting at all.
    try {
      await new Client(s.config, s.credential).close();
    } catch (e) {
      s.credential.close();
      throw e;
    }
  } catch (e) {
    if (e instanceof UsageError || e instanceof InvalidConfigError) {
      process.stderr.write(`probe: ${e.message}\n`);
      return EXIT_CONFIG;
    }
    throw e;
  }

  try {
    const modes: HttpMode[] = s.config.http === 'auto' ? ['h3', 'h2'] : [s.config.http ?? 'h3'];
    let ok = true;
    for (const mode of modes) {
      const got = await probe({ ...s.config, http: mode }, s.credential, opts, log);
      console.log(`${mode}: ${got}/${opts.count} replies from ${opts.toText}`);
      ok &&= got > 0;
    }
    return ok ? 0 : 1;
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`probe: ${e.message}\n`);
      return EXIT_CONFIG;
    }
    throw e;
  } finally {
    s.credential.close();
  }
}

function milliseconds(flag: string, value: string | undefined, min: number): number {
  const seconds = Number(value);
  const ms = Math.round(seconds * 1000);
  if (!value?.trim() || !Number.isFinite(seconds) || seconds < min / 1000 || ms > 2_147_483_647) {
    throw new UsageError(`${flag} must be between ${min / 1000} and 2147483.647 seconds`);
  }
  return ms;
}

/** Runs one client on `config`'s transport and returns how many echo requests got a reply. */
async function probe(config: Config, credential: CredentialSource, opts: Options, log: Log): Promise<number> {
  const ident = process.pid & 0xffff;
  const replies = new Set<number>();
  let assigned: Buffer | undefined;
  let sent = 0;
  const dev = new PacketDevice((pkt) => {
    if (!assigned) return;
    const sequence = echoReplySequence(pkt, opts.to, assigned, ident);
    if (sequence !== undefined && sequence < sent) replies.add(sequence);
  });
  let client: Client | undefined;
  try {
    client = new Client(config, credential);
    client.start(dev);
    // Wait for the tunnel. A down event carries why, and the client retries
    // it with backoff.
    let up: Event | undefined;
    let last: Event | undefined;
    for await (const ev of client.events({ signal: AbortSignal.timeout(opts.connectWithin) })) {
      last = ev;
      if (isTerminal(ev.state)) break;
      if (ev.error) log.info(`${config.http}: ${ev}`);
      if (isForwarding(ev.state)) {
        up = ev;
        break;
      }
    }
    if (!up?.network) {
      log.error(`${config.http}: not up within ${opts.connectWithin / 1000}s: ${last ?? 'no event'}`);
      return 0;
    }
    console.log(String(up));
    assigned = ipv6Bytes(up.network.address);
    if (!assigned) {
      log.error(`${config.http}: expected an unscoped IPv6 assignment, got ${up.network.address}`);
      return 0;
    }
    // The client drops a packet outside the assigned routes and only counts
    // it in stats.dropped, which would look like a target that never answers.
    const outside = outsideRoutes(opts.toText, up.network.routes);
    if (outside) throw new UsageError(`--to ${outside}`);
    for (let sequence = 0; sequence < opts.count; sequence++) {
      sent = sequence + 1;
      dev.send(echoRequest(assigned, opts.to, ident, sequence));
      await sleep(opts.interval);
    }
    // Give the last replies a moment.
    const deadline = Date.now() + 2000;
    while (replies.size < opts.count && Date.now() < deadline) await sleep(20);
    log.info(`${config.http}: ${JSON.stringify(client.stats)}`);
    return replies.size;
  } finally {
    try {
      await client?.close();
    } finally {
      dev.close();
    }
  }
}

try {
  process.exitCode = await main();
} finally {
  await disableLogging();
}
