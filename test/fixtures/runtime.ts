// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Scenarios that need a process of their own: runtime.test.ts runs
// `node runtime.ts SCENARIO` and checks its exit status and output. The
// provider's hello line comes in DATUM_CONNECT_TEST_HELLO.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Client,
  type Config,
  contractVersion,
  disableLogging,
  type Event,
  GrantSource,
  grantVpc,
  InvalidArgumentError,
  init,
  LibraryError,
  PacketDevice,
  StaticSource,
  setLogger,
} from '@datum-cloud/connect';
import koffi from 'koffi';

const hello = JSON.parse(process.env.DATUM_CONNECT_TEST_HELLO ?? '{}') as Record<string, string | number>;
const config: Config = {
  authority: String(hello.authority),
  vpc: String(hello.vpc),
  endpoint: `127.0.0.1:${hello.port}`,
  rootCAs: String(hello.ca_pem),
  backoff: { initial: 50, max: 400 },
};

function waitFor(client: Client, pred: (e: Event) => boolean): Promise<Event> {
  return new Promise((resolve) => {
    const on = (e: Event) => {
      if (pred(e)) {
        client.off('event', on);
        resolve(e);
      }
    };
    client.on('event', on);
  });
}

function up(client: Client): Promise<Event> {
  return waitFor(client, (e) => e.state === 'up');
}

function busy(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // The main thread is blocked: library threads park in their callbacks.
  }
}

const scenarios: Record<string, () => Promise<void>> = {
  async 'log-install-rollback'() {
    const library = process.env.DATUM_CONNECT_LIBRARY;
    process.env.DATUM_CONNECT_LIBRARY = join(import.meta.dirname, 'missing-native-library');
    const unregister = koffi.unregister;
    let releases = 0;
    koffi.unregister = (callback) => {
      releases++;
      unregister(callback);
    };
    try {
      await assert.rejects(setLogger(), LibraryError);
      assert.equal(releases, 1);
      if (library) process.env.DATUM_CONNECT_LIBRARY = library;
      else delete process.env.DATUM_CONNECT_LIBRARY;
      await setLogger();
      await disableLogging();
      assert.equal(releases, 2);
      console.log('ok');
    } finally {
      koffi.unregister = unregister;
    }
  },

  // Windows: the library stays mapped when every other reference to it is
  // freed, as Node.js frees koffi's while it exits.
  async 'library-pinned'() {
    assert.ok(contractVersion());
    const kernel32 = koffi.load('kernel32.dll');
    const getModuleHandle = kernel32.func('void * __stdcall GetModuleHandleW(const char16_t *name)');
    const freeLibrary = kernel32.func('int __stdcall FreeLibrary(void *module)');
    const module = getModuleHandle('datum_connect.dll');
    assert.ok(module, 'the library is not loaded');
    for (let i = 0; i < 64; i++) freeLibrary(module);
    assert.ok(getModuleHandle('datum_connect.dll'), 'the library was unloaded');
    assert.ok(contractVersion());
    console.log('ok');
  },

  // A blocked main thread delays callbacks; it never breaks the client.
  async 'busy-main-thread'() {
    const echoes: Buffer[] = [];
    const dev = new PacketDevice((p) => echoes.push(p));
    const client = new Client(config, new StaticSource(String(hello.token)));
    await setLogger({ error() {}, warn() {}, info() {}, debug() {}, trace() {} }, 'trace');
    client.start(dev);
    const e = await up(client);
    for (let i = 0; i < 5; i++) {
      dev.send(packet(String(e.network?.address)));
      busy(300);
    }
    const deadline = Date.now() + 5000;
    while (echoes.length < 5 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(echoes.length, 5);
    await client.close();
    dev.close();
    await disableLogging();
    console.log('ok');
  },

  // One packet each way, then a full shutdown. Nothing calls process.exit:
  // the process ends only if closing released everything that kept it alive.
  async exchange() {
    const echoes: Buffer[] = [];
    const dev = new PacketDevice((p) => echoes.push(p));
    const client = new Client(config, new StaticSource(String(hello.token)));
    client.start(dev);
    const e = await up(client);
    const pkt = packet(String(e.network?.address));
    dev.send(pkt);
    const deadline = Date.now() + 10_000;
    while (echoes.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const [echo] = echoes;
    assert.ok(echo, 'no echo from the test provider');
    // The provider echoes the packet with its addresses swapped.
    assert.equal(echo.length, pkt.length);
    assert.deepEqual(echo.subarray(8, 24), pkt.subarray(24, 40));
    assert.deepEqual(echo.subarray(24, 40), pkt.subarray(8, 24));
    assert.deepEqual(echo.subarray(40), pkt.subarray(40));
    const stats = client.stats;
    assert.equal(stats.packetsOut, 1);
    assert.equal(stats.packetsIn, 1);
    await client.close();
    dev.close();
    console.log('ok');
  },

  // With one runtime thread, every call that waits still completes: none of
  // them may run on the main thread while a callback needs it.
  async 'one-worker-thread'() {
    init({ workerThreads: 1 });
    await setLogger({ error() {}, warn() {}, info() {}, debug() {}, trace() {} }, 'trace');
    const dir = mkdtempSync(join(tmpdir(), 'datum-connect-'));
    const grant = join(dir, 'grant.json');
    writeFileSync(grant, JSON.stringify({ credential: hello.token, vpc: hello.vpc }));
    assert.equal(await grantVpc(grant), hello.vpc);
    const dev = new PacketDevice(() => {});
    let calls = 0;
    const client = new Client(config, GrantSource.file(grant));
    client.on('event', () => {
      calls++;
    });
    client.start(dev);
    const e = await up(client);
    await Promise.all([
      grantVpc(grant),
      e.network?.apply('bad/name').catch((err: unknown) => assert.ok(err instanceof InvalidArgumentError)),
      setLogger({ error() {}, warn() {}, info() {}, debug() {}, trace() {} }, 'debug'),
    ]);
    await client.close();
    await disableLogging();
    dev.close();
    assert.ok(calls >= 2);
    console.log('ok');
  },

  // Closing while events, packets and logs flow.
  async 'close-under-load'() {
    await setLogger({ error() {}, warn() {}, info() {}, debug() {}, trace() {} }, 'trace');
    for (let round = 0; round < 5; round++) {
      const dev = new PacketDevice(() => {}, { queue: 1024 });
      const client = new Client(config, new StaticSource(String(hello.token)));
      client.start(dev);
      const e = await up(client);
      const pkt = packet(String(e.network?.address));
      const flood = setInterval(() => {
        for (let i = 0; i < 50; i++) {
          try {
            dev.send(pkt);
          } catch {
            // Full, or closed: either is fine.
          }
        }
        try {
          client.networkChanged();
        } catch {
          // Closed: the flood outlives close() by a tick.
        }
      }, 1);
      await new Promise((r) => setTimeout(r, 100));
      await client.close();
      clearInterval(flood);
      dev.close();
    }
    await disableLogging();
    console.log('ok');
  },

  // Every client registers an event callback; closing it must release it,
  // or koffi's 8192 callbacks run out.
  async 'no-callback-leak'() {
    const source = new StaticSource('t');
    for (let i = 0; i < 9000; i++) {
      await new Client(config, source).close();
    }
    for (let i = 0; i < 9000; i++) new PacketDevice(() => {}).close();
    source.close();
    console.log('ok');
  },

  // A started client keeps the process alive until its run ends.
  async 'keeps-process-alive'() {
    const dev = new PacketDevice(() => {});
    const client = new Client(config, new StaticSource(String(hello.token)));
    const ended = waitFor(client, (e) => e.state === 'down');
    client.on('event', (e) => {
      console.log(e.state);
      if (e.state === 'up') client.stop();
    });
    client.start(dev);
    // Nothing else keeps the process alive: it must not exit before 'down'.
    await ended;
    await client.close();
    dev.close();
  },

  // An unref'd client lets the process exit while it runs.
  async unref() {
    const dev = new PacketDevice(() => {});
    const client = new Client(config, new StaticSource(String(hello.token)));
    client.start(dev);
    client.unref();
    // Only this keeps the process alive until the tunnel is up; then the
    // process exits with the client still running.
    const hold = setInterval(() => {}, 1000);
    await up(client);
    clearInterval(hold);
    console.log('up');
  },
};

/** An IPv6 UDP packet from `src` to an address in the provider's routes. */
function packet(src: string): Buffer {
  const b = Buffer.alloc(48);
  b[0] = 0x60;
  b.writeUInt16BE(8, 4);
  b[6] = 17;
  b[7] = 64;
  // 2001:db8:1::1-style addresses: the test provider assigns 2001:db8:1::/96.
  const words = src.split('::');
  const head = (words[0] ?? '').split(':').filter(Boolean);
  const tail = (words[1] ?? '').split(':').filter(Boolean);
  const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  groups.forEach((g, i) => {
    b.writeUInt16BE(Number.parseInt(g, 16), 8 + i * 2);
  });
  b.writeUInt16BE(0x2001, 24);
  b.writeUInt16BE(0x0db8, 26);
  b.writeUInt16BE(0x00ff, 28);
  b.writeUInt16BE(0x0009, 38);
  b.writeUInt16BE(1234, 40);
  b.writeUInt16BE(5678, 42);
  b.writeUInt16BE(8, 44);
  return b;
}

const name = process.argv[2] ?? '';
const scenario = scenarios[name];
if (!scenario) {
  console.error(`unknown scenario ${name}`);
  process.exit(2);
}
await scenario();
