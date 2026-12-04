// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// The test provider as a process, and helpers to watch a client.
//
// DATUM_CONNECT_LIBRARY names libdatum_connect, and DATUM_CONNECT_TESTPROVIDER
// the `testprovider` binary from connect-rust's conformance crate. Tests that
// need the provider are skipped without it; `task test` sets both.

import { type ChildProcessByStdio, spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

type ProviderProcess = ChildProcessByStdio<Writable, Readable, null>;

import { existsSync } from 'node:fs';
import { createInterface, type Interface } from 'node:readline';
import {
  Client,
  type Config,
  type CredentialSource,
  type Event,
  PacketDevice,
  type State,
  StaticSource,
} from '../src/index.ts';

export const providerBinary = process.env.DATUM_CONNECT_TESTPROVIDER;

export function fixtureSkip(variable: 'DATUM_CONNECT_TESTPROVIDER' | 'DATUM_CONNECT_HEADER'): string | false {
  const path = process.env[variable];
  if (path && existsSync(path)) return false;

  const message = `set ${variable} to an existing file from connect-rust`;
  if (process.env.DATUM_CONNECT_REQUIRE_FIXTURES === '1') throw new Error(message);
  return message;
}

/** Set to skip a test that needs the provider. */
export const noProvider = fixtureSkip('DATUM_CONNECT_TESTPROVIDER');

interface Hello {
  port: number;
  authority: string;
  vpc: string;
  token: string;
  ca_pem: string;
}

/** The test provider: a MASQUE server on localhost that echoes packets. */
export class Provider {
  readonly port: number;
  readonly authority: string;
  readonly vpc: string;
  readonly token: string;
  readonly caPem: string;
  readonly #proc: ProviderProcess;
  readonly #lines: AsyncIterator<string>;
  readonly #rl: Interface;
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(proc: ProviderProcess, rl: Interface, lines: AsyncIterator<string>, hello: Hello) {
    this.#proc = proc;
    this.#rl = rl;
    this.#lines = lines;
    this.port = hello.port;
    this.authority = hello.authority;
    this.vpc = hello.vpc;
    this.token = hello.token;
    this.caPem = hello.ca_pem;
  }

  static async start(): Promise<Provider> {
    const proc = spawn(providerBinary as string, [], { stdio: ['pipe', 'pipe', 'inherit'] });
    const rl = createInterface({ input: proc.stdout });
    const lines = rl[Symbol.asyncIterator]();
    const first = await lines.next();
    if (first.done) throw new Error('the test provider exited before it started');
    return new Provider(proc, rl, lines, JSON.parse(first.value) as Hello);
  }

  /** Sends a command and returns its reply. Commands run one at a time. */
  cmd(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    const next = this.#queue.then(async () => {
      this.#proc.stdin.write(`${JSON.stringify(command)}\n`);
      const line = await this.#lines.next();
      if (line.done) throw new Error('the test provider exited');
      const reply = JSON.parse(line.value) as Record<string, unknown>;
      if (!reply.ok) throw new Error(`test provider: ${JSON.stringify(reply)}`);
      return reply;
    });
    this.#queue = next.catch(() => {});
    return next;
  }

  config(overrides: Partial<Config> = {}): Config {
    return {
      authority: this.authority,
      vpc: this.vpc,
      endpoint: `127.0.0.1:${this.port}`,
      rootCAs: this.caPem,
      backoff: { initial: 50, max: 400 },
      ...overrides,
    };
  }

  async close(): Promise<void> {
    this.#proc.stdin.end();
    const exited = new Promise((r) => this.#proc.once('exit', r));
    const timer = setTimeout(() => this.#proc.kill(), 10_000);
    await exited;
    clearTimeout(timer);
    this.#rl.close();
  }
}

/** Collects a client's events. */
export class Recorder {
  readonly events: Event[] = [];
  #waiters: (() => void)[] = [];

  constructor(client: Client) {
    client.on('event', (e) => {
      this.events.push(e);
      for (const w of this.#waiters.splice(0)) w();
    });
  }

  /** The first event from index `after` that matches, and the index after it. */
  async waitFor(pred: (e: Event) => boolean, after = 0, timeout = 20_000): Promise<[Event, number]> {
    const deadline = Date.now() + timeout;
    for (;;) {
      for (let i = after; i < this.events.length; i++) {
        const e = this.events[i] as Event;
        if (pred(e)) return [e, i + 1];
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(`no matching event; saw ${this.events.slice(after).map(String).join(', ')}`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.#waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  waitState(state: State, after = 0): Promise<[Event, number]> {
    return this.waitFor((e) => e.state === state, after);
  }
}

/** A packet handler that keeps what the tunnel delivers. */
export class Echoes {
  readonly packets: Buffer[] = [];
  readonly handler = (p: Buffer): void => {
    this.packets.push(p);
  };

  async wait(n = 1, timeout = 10_000): Promise<Buffer[]> {
    await until(
      () => this.packets.length >= n,
      timeout,
      () => `${this.packets.length} packets, wanted ${n}`,
    );
    return this.packets;
  }
}

/** Polls `cond` until it holds. */
export async function until(
  cond: () => boolean,
  timeout = 10_000,
  what: () => string = () => 'condition',
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what()}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** An IPv6 address's 16 bytes. */
export function ip6(text: string): Buffer {
  const [head = '', tail = ''] = text.split('::');
  const h = head ? head.split(':') : [];
  const t = text.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = text.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const b = Buffer.alloc(16);
  for (const [i, g] of groups.entries()) b.writeUInt16BE(Number.parseInt(g, 16), i * 2);
  return b;
}

/** An IPv6 UDP packet. The provider echoes it with the addresses swapped. */
export function udp6(src: Uint8Array, dst: Uint8Array, payload: Buffer = Buffer.alloc(52, 'x'), hopLimit = 64): Buffer {
  const h = Buffer.alloc(40);
  h[0] = 0x60;
  h.writeUInt16BE(8 + payload.length, 4);
  h[6] = 17;
  h[7] = hopLimit;
  h.set(src, 8);
  h.set(dst, 24);
  const u = Buffer.alloc(8);
  u.writeUInt16BE(1234, 0);
  u.writeUInt16BE(5678, 2);
  u.writeUInt16BE(8 + payload.length, 4);
  return Buffer.concat([h, u, payload]);
}

// What the current test opened, closed by `closeAll` in reverse order. The
// tests run on Node.js 22, which has no `using` declarations.
const opened: { close(): unknown }[] = [];

/** Closes `resource` at the end of the test. */
export function track<T extends { close(): unknown }>(resource: T): T {
  opened.push(resource);
  return resource;
}

/** Closes what the test opened. Call it from `afterEach`. */
export async function closeAll(): Promise<void> {
  for (const r of opened.splice(0).reverse()) await r.close();
}

/** A client on a packet device, started, with its events and echoes recorded. */
export function connect(provider: Provider, source?: CredentialSource, config: Partial<Config> = {}) {
  const echoes = new Echoes();
  const dev = track(new PacketDevice(echoes.handler));
  const client = track(new Client(provider.config(config), source ?? new StaticSource(provider.token)));
  const rec = new Recorder(client);
  client.start(dev);
  return { client, rec, dev, echoes };
}
