// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Tests against connect-rust's test provider.
//
// The C library proves the contract with connect-rust's conformance suite.
// These tests prove the Node.js binding carries that behavior through:
// states, networks, errors, credentials and packets as JavaScript sees them.
// Scenario IDs refer to the Datum Connect SDK contract.

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { pendingWaiters } from '../src/client.ts';
import {
  AlreadyRunningError,
  CallbackSource,
  Client,
  Credential,
  disableLogging,
  EnvSource,
  FileSource,
  GrantSource,
  INNER_MTU,
  InvalidArgumentError,
  isForwarding,
  NetworkChangedError,
  NotRunningError,
  PacketDevice,
  Prefix,
  ProviderStatusError,
  RevokedError,
  StaticSource,
  setLogger,
  UnsupportedError,
} from '../src/index.ts';
import { closeAll, connect, ip6, noProvider, Provider, Recorder, track, udp6, until } from './helpers.ts';

describe('provider', { skip: noProvider }, () => {
  let provider: Provider;
  beforeEach(async () => {
    provider = await Provider.start();
  });
  afterEach(async () => {
    await closeAll();
    await provider.close();
  });

  test('MASQUE-02 CORE-25: up over HTTP/3, and forwarding', async () => {
    const c = connect(provider);
    const [up] = await c.rec.waitState('up');
    assert.deepEqual(up.path, { transport: 'h3', fallback: false });
    // MASQUE-19: the network is built from the assignment and routes.
    const n = up.network;
    assert.ok(n);
    assert.ok(n.prefix.equals(new Prefix('2001:db8:1::', 96)));
    assert.equal(n.address, '2001:db8:1::1');
    assert.deepEqual(n.routes.map(String), ['2001:db8:ff::/48']);
    assert.equal(n.mtu, INNER_MTU);
    assert.equal(c.client.state, 'up');
    assert.ok(n.equals(c.client.network));

    const dst = ip6('2001:db8:ff::9');
    const pkt = udp6(ip6(n.address), dst);
    c.dev.send(pkt);
    const [echo] = await c.echoes.wait(1);
    assert.ok(echo);
    assert.deepEqual(echo.subarray(8, 24), dst);
    assert.deepEqual(echo.subarray(24, 40), ip6(n.address));

    const s = c.client.stats;
    assert.equal(s.packetsOut, 1);
    assert.equal(s.bytesOut, pkt.length);
    assert.equal(s.packetsIn, 1);
    assert.deepEqual(s.path, { transport: 'h3', fallback: false });

    // MASQUE-17 / MASQUE-22: a wrong source or destination is dropped.
    c.dev.send(udp6(ip6('2001:db8:99::1'), dst));
    c.dev.send(udp6(ip6(n.address), ip6('2001:db8:99::9')));
    await until(() => c.client.stats.dropped >= 2, 5000);
    assert.equal(c.client.stats.dropped, 2);
  });

  test('Network.apply checks the interface name', async () => {
    const c = connect(provider);
    const [up] = await c.rec.waitState('up');
    assert.ok(up.network);
    // A malformed name is refused before the system is touched, on every
    // platform; a well-formed one needs privileges this test lacks.
    await assert.rejects(
      up.network.apply('bad/name'),
      (e) => e instanceof InvalidArgumentError || e instanceof UnsupportedError,
    );
  });

  test('config reports the settings the client was created with', async () => {
    const backoff = { initial: 50, max: 400 };
    const ca = Buffer.from(provider.caPem);
    const c = connect(provider, undefined, { backoff, rootCAs: ca });
    // Changing the caller's objects after construction changes nothing.
    backoff.initial = 1;
    backoff.max = 2;
    ca.fill(0);
    const want = new Uint8Array(Buffer.from(provider.caPem));
    const first = c.client.config;
    assert.deepEqual(first.backoff, { initial: 50, max: 400 });
    assert.deepEqual(first.rootCAs, want);
    // Nor can the reported configuration be changed through what it returns.
    assert.ok(Object.isFrozen(first));
    assert.ok(Object.isFrozen(first.backoff));
    assert.throws(() => {
      (first.backoff as { max: number }).max = 1;
    }, TypeError);
    assert.throws(() => {
      (first as { vpc: string }).vpc = 'other/vpc';
    }, TypeError);
    (first.rootCAs as Uint8Array).fill(0);
    const again = c.client.config;
    assert.deepEqual(again.backoff, { initial: 50, max: 400 });
    assert.deepEqual(again.rootCAs, want);
    assert.equal(again.vpc, provider.vpc);
    // The C library was given the same settings: the CA still verifies.
    await c.rec.waitState('up');
  });

  test('MASQUE-03: HTTP/2 only', async () => {
    const c = connect(provider, undefined, { http: 'h2' });
    const [up] = await c.rec.waitFor((e) => isForwarding(e.state));
    assert.equal(up.path?.transport, 'h2');
    await c.client.close();
    assert.deepEqual((await provider.cmd({ cmd: 'admitted' })).admitted, ['h2']);
  });

  test('MASQUE-05 CORE-26: fallback to HTTP/2', async () => {
    await provider.cmd({ cmd: 'h3', mode: 503 });
    const c = connect(provider, undefined, { h3Retry: null });
    const [fb] = await c.rec.waitState('fallback');
    assert.deepEqual(fb.path, { transport: 'h2', fallback: true });
    assert.ok(fb.network);
    assert.equal(c.client.state, 'fallback');
    assert.deepEqual(c.client.stats.path, { transport: 'h2', fallback: true });
    assert.ok(!c.rec.events.some((e) => e.state === 'up'));
  });

  test('MASQUE-04: a refusal reports the provider status', async () => {
    await provider.cmd({ cmd: 'refuse', status: 500 });
    const c = connect(provider);
    const [down] = await c.rec.waitFor((e) => e.state === 'down' && e.error !== undefined);
    assert.ok(down.error instanceof ProviderStatusError);
    assert.equal(down.error.httpStatus, 500);
    // CORE-03: a transient failure reconnects. HTTP/3 failed, so the client
    // skips it for a while (MASQUE-06) and comes back on HTTP/2.
    await provider.cmd({ cmd: 'refuse' });
    const [fb] = await c.rec.waitState('fallback');
    assert.deepEqual(fb.path, { transport: 'h2', fallback: true });
  });

  test('CORE-11 CORE-13: revoked', async () => {
    const c = connect(provider);
    const [, seen] = await c.rec.waitState('up');
    await provider.cmd({ cmd: 'rotate_token', token: 'someone-else' });
    await provider.cmd({ cmd: 'end_session' });
    const [ev] = await c.rec.waitState('revoked', seen);
    assert.ok(ev.error instanceof RevokedError);
    await assert.rejects(c.client.wait(), (e) => e instanceof RevokedError && e.terminal);
    // The terminal state stays after the run ends.
    assert.equal(c.client.state, 'revoked');
    assert.equal(c.client.network, undefined);
  });

  test('CRED-02 CORE-08: a file source picks up a rotated token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'datum-connect-'));
    const token = join(dir, 'token');
    writeFileSync(token, provider.token);
    const c = connect(provider, new FileSource(token));
    const [, seen] = await c.rec.waitState('up');
    await provider.cmd({ cmd: 'rotate_token', token: 'rotated' });
    writeFileSync(token, 'rotated\n');
    await provider.cmd({ cmd: 'end_session' });
    await c.rec.waitState('up', seen);
    assert.equal(c.client.stats.reconnects, 1);
  });

  test('CRED-04: an environment source', async () => {
    process.env.DATUM_CONNECT_TEST_TOKEN = provider.token;
    try {
      const c = connect(provider, new EnvSource('DATUM_CONNECT_TEST_TOKEN'));
      await c.rec.waitState('up');
    } finally {
      delete process.env.DATUM_CONNECT_TEST_TOKEN;
    }
  });

  test('CRED-04 CRED-05: a grant from the environment', async () => {
    process.env.DATUM_CONNECT_TEST_GRANT = JSON.stringify({ credential: provider.token, vpc: provider.vpc });
    try {
      const c = connect(provider, GrantSource.env('DATUM_CONNECT_TEST_GRANT'));
      await c.rec.waitState('up');
    } finally {
      delete process.env.DATUM_CONNECT_TEST_GRANT;
    }
  });

  test('CRED-04: a callback that answers later', async () => {
    let calls = 0;
    const source = new CallbackSource(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 50));
      return new Credential(provider.token);
    });
    const c = connect(provider, source);
    await c.rec.waitState('up');
    assert.equal(calls, 1);
  });

  test('CORE-14 CORE-15: a failing callback is retried', async () => {
    const answers: unknown[] = [new Error('vault unreachable'), undefined, provider.token];
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.message);
    process.on('warning', onWarning);
    try {
      const source = new CallbackSource(() => {
        const a = answers.shift();
        if (a instanceof Error) throw a;
        return a as string | undefined;
      });
      const c = connect(provider, source);
      await c.rec.waitState('up');
      const downs = c.rec.events.filter((e) => e.state === 'down' && e.error);
      assert.equal(downs.length, 2);
      assert.ok(downs.every((d) => d.error && !d.error.terminal));
      // The application's error message never reaches the library or a warning.
      await new Promise((r) => setImmediate(r));
      assert.ok(warnings.some((w) => w.includes('credential callback threw')));
      assert.ok(!warnings.some((w) => w.includes('vault unreachable')));
    } finally {
      process.off('warning', onWarning);
    }
  });

  test('an aborted wait() is released while the run goes on', async () => {
    const c = connect(provider);
    const [, seen] = await c.rec.waitState('up');
    const baseline = c.client[pendingWaiters];
    const independentAbort = new AbortController();
    const independent = c.client.wait({ signal: independentAbort.signal });
    assert.equal(c.client[pendingWaiters], baseline + 1);

    for (let i = 0; i < 200; i++) {
      const ac = new AbortController();
      const reason = new Error(`caller ${i}`);
      const waiting = c.client.wait({ signal: ac.signal });
      assert.equal(c.client[pendingWaiters], baseline + 2);
      ac.abort(reason);
      await assert.rejects(waiting, (e) => e === reason);
      assert.equal(c.client[pendingWaiters], baseline + 1);
      assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
    }
    // The run was never interrupted.
    assert.equal(c.client.state, 'up');
    assert.ok(!c.rec.events.slice(seen).some((e) => e.state !== 'up'));

    await provider.cmd({ cmd: 'rotate_token', token: 'someone-else' });
    await provider.cmd({ cmd: 'end_session' });
    await assert.rejects(independent, (e) => e instanceof RevokedError && e.terminal);
    assert.equal(c.client[pendingWaiters], 0);
    assert.equal(getEventListeners(independentAbort.signal, 'abort').length, 0);
  });

  test('CORE-18 DEV-03: stop while up', async () => {
    const c = connect(provider);
    await c.rec.waitState('up');
    c.client.stop();
    await c.client.wait(); // no error
    assert.equal(c.client.state, 'down');
    assert.equal(c.client.network, undefined);
    // The device stays open, and the client can run again on it.
    assert.ok(!c.dev.closed);
    const [, seen] = await c.rec.waitState('down');
    c.client.start(c.dev);
    await c.rec.waitState('up', seen);
  });

  test('events stay with their run on immediate restart', async () => {
    const c = connect(provider);
    await c.rec.waitState('up');
    const old = c.client.events({ signal: AbortSignal.timeout(5000) });
    c.client.stop();
    await c.client.wait();
    c.client.start(c.dev);
    const received = [];
    for await (const event of old) received.push(event.state);
    assert.deepEqual(received, ['down']);
    const [, stopped] = await c.rec.waitState('down');
    await c.rec.waitState('up', stopped);
  });

  test('starting a running client throws AlreadyRunningError', async () => {
    const c = connect(provider);
    assert.throws(() => c.client.start(c.dev), AlreadyRunningError);
  });

  test('CORE-19: a network change reconnects', async () => {
    const c = connect(provider);
    const [, upSeen] = await c.rec.waitState('up');
    c.client.networkChanged();
    const [down, downSeen] = await c.rec.waitState('down', upSeen);
    assert.ok(down.error instanceof NetworkChangedError);
    await c.rec.waitState('up', downSeen);
  });

  test('MASQUE-20 MASQUE-21: network updates without reconnecting', async () => {
    const c = connect(provider);
    let [up, seen] = await c.rec.waitState('up');
    await provider.cmd({ cmd: 'advertise', routes: ['2001:db8:40::/48', '2001:db8:41::/48'] });
    [up, seen] = await c.rec.waitState('up', seen);
    assert.deepEqual(up.network?.routes.map(String), ['2001:db8:40::/48', '2001:db8:41::/48']);
    await provider.cmd({ cmd: 'assign', prefix: '2001:db8:2::/96' });
    [up] = await c.rec.waitState('up', seen);
    assert.equal(up.network?.address, '2001:db8:2::1');
    assert.ok(up.network?.equals(c.client.network));
    assert.equal(c.client.stats.reconnects, 0);
  });

  test('events() ends with the run', async () => {
    const dev = track(new PacketDevice(() => {}));
    const client = track(new Client(provider.config(), new StaticSource(provider.token)));
    client.start(dev);
    const states: string[] = [];
    for await (const e of client.events()) {
      states.push(e.state);
      if (e.state === 'up') client.stop();
    }
    assert.deepEqual(states.slice(0, 2), ['connecting', 'up']);
    assert.equal(states.at(-1), 'down');
  });

  test('events() waits for the first start', async () => {
    const dev = track(new PacketDevice(() => {}));
    const client = track(new Client(provider.config(), new StaticSource(provider.token)));
    const timer = setTimeout(() => client.start(dev), 300);
    const states: string[] = [];
    for await (const e of client.events()) {
      states.push(e.state);
      if (e.state === 'up') client.stop();
    }
    clearTimeout(timer);
    assert.deepEqual(states.slice(0, 2), ['connecting', 'up']);
    assert.equal(states.at(-1), 'down');
  });

  test('aborting run() stops the client', async () => {
    const dev = track(new PacketDevice(() => {}));
    const client = track(new Client(provider.config(), new StaticSource(provider.token)));
    const ac = new AbortController();
    const rec = new Recorder(client);
    const running = client.run(dev, { signal: ac.signal });
    await rec.waitState('up');
    ac.abort();
    await assert.rejects(running, { name: 'AbortError' });
    assert.equal(client.state, 'down');
  });

  test('logs never carry credentials', async () => {
    const lines: string[] = [];
    const keep = (s: string) => lines.push(s);
    await setLogger({ error: keep, warn: keep, info: keep, debug: keep, trace: keep }, 'trace');
    try {
      const c = connect(provider);
      const [, seen] = await c.rec.waitState('up');
      await provider.cmd({ cmd: 'rotate_token', token: 'rotated-secret' });
      await provider.cmd({ cmd: 'end_session' });
      await c.rec.waitState('revoked', seen);
    } finally {
      await disableLogging();
    }
    assert.ok(lines.length >= 10, `${lines.length} log lines`);
    // Each line names the module that wrote it, such as datum_connect::client.
    assert.ok(
      lines.every((l) => /^\w+(::\w+)*: /.test(l)),
      lines[0],
    );
    assert.ok(lines.some((l) => l.startsWith('datum_connect')));
    for (const l of lines) {
      assert.ok(!l.includes(provider.token));
      assert.ok(!l.includes('Bearer '));
    }
  });

  test('close while the client is in use', async () => {
    const c = connect(provider);
    await c.rec.waitState('up');
    const waiting = c.client.wait();
    const reading = (async () => {
      try {
        for (;;) {
          void c.client.stats;
          void c.client.state;
          void c.client.network;
          await new Promise((r) => setImmediate(r));
        }
      } catch (e) {
        return e;
      }
    })();
    await new Promise((r) => setTimeout(r, 200));
    await c.client.close();
    await waiting; // a stop is not an error
    assert.ok((await reading) instanceof NotRunningError);
    c.dev.close();
    assert.throws(() => c.dev.send(Buffer.from([0x60])), NotRunningError);
  });
});
