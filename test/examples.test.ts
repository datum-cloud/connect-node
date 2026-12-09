// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// The example programs, run as a user would run them, against connect-rust's
// test provider.
//
// The tunnel example needs a TUN interface and the right to change routes.
// The tests give it both without root in a user and network namespace
// (`unshare -Urn`), and are skipped where the system doesn't allow one.

import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, type TestContext, test } from 'node:test';
import { echoReplySequence, echoRequest, ipv6Bytes } from '../examples/icmpv6.ts';
import { addressBytes, inPrefix, outsideRoutes } from '../examples/routes.ts';
import { noProvider, Provider, providerBinary } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..');
const EXAMPLES = join(ROOT, 'examples');
// Inside the provider's routes, so the client forwards it; the provider
// echoes every packet back with the addresses swapped.
const TARGET = '2001:db8:ff::9';
// Outside the provider's routes, so the client would drop it.
const OUTSIDE = '2001:db8:ee::9';

interface Result {
  status: number;
  stdout: string;
  stderr: string;
}

/** Runs a script with this process's Node.js flags, such as the source condition. */
function node(script: string, args: string[], env: NodeJS.ProcessEnv, timeout = 120_000): Promise<Result> {
  return new Promise((resolve) => {
    execFile(process.execPath, [...process.execArgv, script, ...args], { env, timeout }, (err, stdout, stderr) => {
      const status = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ status, stdout, stderr });
    });
  });
}

function runExample(name: string, args: string[], env: NodeJS.ProcessEnv, timeout?: number): Promise<Result> {
  return node(join(EXAMPLES, name), args, env, timeout);
}

function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MASQUE_')));
}

/** The MASQUE_* settings of the provider, as a .env file would give them, with the grant and CA in files. */
function providerEnv(provider: Provider, t: TestContext): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), 'datum-connect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const grant = join(dir, 'grant.json');
  writeFileSync(grant, JSON.stringify({ credential: provider.token, vpc: provider.vpc }), { mode: 0o600 });
  const ca = join(dir, 'ca.pem');
  writeFileSync(ca, provider.caPem);
  return {
    ...cleanEnv(),
    MASQUE_AUTHORITY: provider.authority,
    MASQUE_ENDPOINT: `127.0.0.1:${provider.port}`,
    MASQUE_CA_FILE: ca,
    MASQUE_CREDENTIAL_FILE: grant,
    MASQUE_LOG_LEVEL: 'warn',
  };
}

const out = (r: Result) => r.stdout + r.stderr;

describe('probe', { skip: noProvider }, () => {
  let provider: Provider;
  beforeEach(async () => {
    provider = await Provider.start();
  });
  afterEach(() => provider.close());

  test('sends requests on both transports and rejects reflected requests', async (t) => {
    const r = await runExample(
      'probe.ts',
      ['--to', TARGET, '--count', '3', '--interval', '0.05'],
      providerEnv(provider, t),
    );
    // The provider swaps the addresses but preserves ICMPv6 type 128.
    assert.equal(r.status, 1, out(r));
    assert.match(r.stdout, new RegExp(`h3: 0/3 replies from ${TARGET}`));
    assert.match(r.stdout, new RegExp(`h2: 0/3 replies from ${TARGET}`));
    assert.match(r.stdout, /2001:db8:1::1 in 2001:db8:1::\/96/);
    assert.deepEqual((await provider.cmd({ cmd: 'admitted' })).admitted, ['h3', 'h2']);
    assert.equal((await provider.cmd({ cmd: 'received' })).received, 6);
  });

  test('one transport with a credential from the environment', async (t) => {
    const env = providerEnv(provider, t);
    env.MASQUE_CREDENTIAL = readFileSync(env.MASQUE_CREDENTIAL_FILE as string, 'utf8');
    delete env.MASQUE_CREDENTIAL_FILE;
    const r = await runExample('probe.ts', ['--to', TARGET, '--count', '1', '--transport', 'h2'], env);
    assert.equal(r.status, 1, out(r));
    assert.match(r.stdout, /h2: 0\/1/);
    assert.doesNotMatch(r.stdout, /h3:/);
    assert.deepEqual((await provider.cmd({ cmd: 'admitted' })).admitted, ['h2']);
    assert.equal((await provider.cmd({ cmd: 'received' })).received, 1);
  });

  test('refuses a target outside the assigned routes before sending', async (t) => {
    const r = await runExample(
      'probe.ts',
      ['--to', OUTSIDE, '--count', '1', '--transport', 'h2'],
      providerEnv(provider, t),
    );
    assert.equal(r.status, 2, out(r));
    assert.match(r.stderr, /2001:db8:ee::9 is outside the assigned routes \(2001:db8:ff::\/48\)/);
    assert.equal((await provider.cmd({ cmd: 'received' })).received, 0);
  });
});

test('encodes an ICMPv6 Echo Request and accepts only a matching Echo Reply', () => {
  const target = ipv6Bytes(TARGET);
  const assigned = ipv6Bytes('2001:db8:1::1');
  assert.ok(target && assigned);
  const identifier = 0x1234;
  // These packets use the same payload and sequence; the reply has type 129
  // and a checksum computed over the swapped IPv6 addresses and new type.
  const request = Buffer.from(
    '60000000001b3a4020010db800010000000000000000000120010db800ff000000000000000000098000dab712340007646174756d2d636f6e6e6563742070726f6265',
    'hex',
  );
  const reply = Buffer.from(
    '60000000001b3a4020010db800ff0000000000000000000920010db80001000000000000000000018100d9b712340007646174756d2d636f6e6e6563742070726f6265',
    'hex',
  );
  assert.deepEqual(echoRequest(assigned, target, identifier, 7), request);
  assert.equal(echoReplySequence(reply, target, assigned, identifier), 7);
  const reflected = Buffer.concat([reply.subarray(0, 40), request.subarray(40)]);
  assert.equal(echoReplySequence(reflected, target, assigned, identifier), undefined);
  assert.equal(echoReplySequence(reply, target, assigned, identifier + 1), undefined);
  assert.equal(echoReplySequence(reply, assigned, target, identifier), undefined);
  assert.equal(echoReplySequence(reply.subarray(0, -1), target, assigned, identifier), undefined);
  const badChecksum = Buffer.from(reply);
  badChecksum[42] = 0;
  assert.equal(echoReplySequence(badChecksum, target, assigned, identifier), undefined);
  assert.equal(ipv6Bytes('::ffff:192.0.2.1'), undefined);
  assert.equal(ipv6Bytes('fe80::1%eth0'), undefined);
});

test('checks a probe target against the assigned routes', () => {
  const v6 = [
    { address: '2001:db8:ff::', length: 48 },
    { address: '2001:db8:1::', length: 61 },
  ];
  assert.equal(outsideRoutes('2001:db8:ff::9', v6), undefined);
  assert.equal(outsideRoutes('2001:db8:1:7::1', v6), undefined);
  assert.equal(
    outsideRoutes('2001:db8:1:8::1', v6),
    '2001:db8:1:8::1 is outside the assigned routes (2001:db8:ff::/48, 2001:db8:1::/61), so the client would drop every packet to it',
  );
  assert.match(outsideRoutes('2001:db8:ee::9', []) ?? '', /\(none\)/);

  assert.ok(inPrefix('192.0.2.200', { address: '192.0.2.128', length: 25 }));
  assert.ok(!inPrefix('192.0.2.1', { address: '192.0.2.128', length: 25 }));
  assert.ok(inPrefix('198.51.100.7', { address: '0.0.0.0', length: 0 }));
  assert.ok(inPrefix('2001:db8::1', { address: '::', length: 0 }));
  assert.ok(inPrefix('2001:db8::1', { address: '2001:db8::1', length: 128 }));
  assert.ok(!inPrefix('2001:db8::2', { address: '2001:db8::1', length: 128 }));
  // Different families never match, even a mapped IPv4 address.
  assert.ok(!inPrefix('192.0.2.1', { address: '::', length: 0 }));
  assert.ok(!inPrefix('::ffff:192.0.2.1', { address: '192.0.2.0', length: 24 }));
  assert.ok(inPrefix('::ffff:192.0.2.1', { address: '::ffff:c000:200', length: 120 }));
  assert.ok(!inPrefix('2001:db8::1', { address: '2001:db8::', length: 129 }));
  assert.ok(!inPrefix('not an address', { address: '::', length: 0 }));

  assert.deepEqual(addressBytes('192.0.2.1'), Buffer.from([192, 0, 2, 1]));
  assert.deepEqual(addressBytes('2001:db8::c000:201'), addressBytes('2001:db8::192.0.2.1'));
  assert.equal(addressBytes('fe80::1%eth0'), undefined);
});

describe('bad configuration exits 2', () => {
  const cases: [string[], RegExp][] = [
    [[], /no authority/],
    [['--authority', 'a.example'], /no credential/],
    [['--authority', 'a.example', '--credential-env', 'X_TOKEN'], /no VPC/],
    [
      ['--authority', 'a.example', '--vpc', 'ns/vpc', '--credential-env', 'X_TOKEN', '--h3-retry', 'soon'],
      /not a duration/,
    ],
    [['--authority', 'bad authority', '--vpc', 'ns/vpc', '--credential-env', 'X_TOKEN'], /authority/],
    [['--no-such-flag'], /no-such-flag/],
  ];
  for (const example of ['probe.ts', 'tunnel.ts']) {
    for (const [args, message] of cases) {
      test(`${example} ${args.join(' ')}`, async () => {
        const extra = example === 'probe.ts' ? ['--to', TARGET] : [];
        const r = await runExample(example, [...args, ...extra], { ...cleanEnv(), X_TOKEN: 'bare-token' }, 30_000);
        assert.equal(r.status, 2, out(r));
        assert.match(r.stderr, message);
      });
    }
  }
});

const unprivileged = process.platform === 'linux' && process.getuid?.() !== 0;

describe('tunnel', { skip: noProvider }, () => {
  test('without privileges exits 1', { skip: !unprivileged && 'needs an unprivileged Linux user' }, async (t) => {
    const provider = await Provider.start();
    try {
      const r = await runExample('tunnel.ts', [], providerEnv(provider, t), 30_000);
      assert.equal(r.status, 1, out(r));
      assert.match(r.stderr, /create TUN/);
    } finally {
      await provider.close();
    }
  });

  const netns = (() => {
    if (process.platform !== 'linux') return false;
    const r = spawnSync('unshare', ['-Urn', 'sh', '-c', 'test -c /dev/net/tun'], { timeout: 10_000 });
    return r.status === 0;
  })();
  if (!netns && process.env.DATUM_CONNECT_REQUIRE_NETNS === '1') {
    throw new Error('CI requires unshare -Urn and /dev/net/tun');
  }
  const skipNetns = !netns && 'needs unshare -Urn and /dev/net/tun';

  // Runs once the tunnel is up: the network is on masque0, and a datagram to
  // TARGET goes through the tunnel and comes back.
  const CHECK_TUNNEL = `
    import { execFileSync } from 'node:child_process';
    import dgram from 'node:dgram';
    import assert from 'node:assert/strict';
    const ip = (...a) => execFileSync('ip', a, { encoding: 'utf8' });
    const addr = ip('-6', 'addr', 'show', 'dev', 'masque0');
    const routes = ip('-6', 'route', 'show', 'dev', 'masque0');
    const link = ip('link', 'show', 'dev', 'masque0');
    assert.ok(addr.includes('2001:db8:1::1/'), addr);
    assert.ok(routes.includes('2001:db8:ff::/48'), routes);
    assert.ok(link.includes('mtu 1280') && link.includes('UP'), link);
    // The provider swaps the addresses and keeps the ports, so the echo of a
    // datagram from port 1234 to port 5678 arrives on port 5678.
    const rx = dgram.createSocket('udp6');
    await new Promise((r) => rx.bind(5678, '2001:db8:1::1', r));
    const got = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no echo')), 5000);
      rx.once('message', (data, src) => { clearTimeout(t); resolve([String(data), src.address]); });
    });
    const tx = dgram.createSocket('udp6');
    await new Promise((r) => tx.bind(1234, '2001:db8:1::1', r));
    tx.send('through the tunnel', 5678, '${TARGET}');
    const [data, src] = await got;
    assert.equal(data, 'through the tunnel');
    assert.equal(src, '${TARGET}');
    console.log('tunnel ok:', src);
    rx.close(); tx.close();
  `;

  function runTunnelInNetns(...command: string[]): Promise<Result> {
    const dir = mkdtempSync(join(tmpdir(), 'datum-connect-'));
    return new Promise((resolve) => {
      execFile(
        'unshare',
        [
          '-Urn',
          process.execPath,
          ...process.execArgv,
          join(ROOT, 'test', 'netns-tunnel.ts'),
          providerBinary as string,
          dir,
          '--',
          ...command,
        ],
        { env: cleanEnv(), timeout: 90_000 },
        (err, stdout, stderr) => {
          rmSync(dir, { recursive: true, force: true });
          resolve({ status: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
        },
      );
    });
  }

  test('applies the network and forwards', { skip: skipNetns }, async () => {
    const r = await runTunnelInNetns(process.execPath, '--input-type=module', '-e', CHECK_TUNNEL);
    assert.equal(r.status, 0, out(r));
    assert.match(r.stdout, new RegExp(`tunnel ok: ${TARGET}`));
  });

  test("exits with the command's status", { skip: skipNetns }, async () => {
    const r = await runTunnelInNetns('sh', '-c', 'exit 7');
    assert.equal(r.status, 7, out(r));
  });

  test('a command not found exits 127', { skip: skipNetns }, async () => {
    const r = await runTunnelInNetns('no-such-command-datum-connect');
    assert.equal(r.status, 127, out(r));
  });

  test('forces a command to exit when it ignores SIGTERM', { skip: skipNetns, timeout: 10_000 }, async () => {
    // The command asks the tunnel to stop after its own handler is ready.
    const command = `
      process.on('SIGTERM', () => console.log('ignored SIGTERM'));
      setTimeout(() => {
        console.log('command timed out itself');
        process.exit(23);
      }, 6000);
      process.kill(process.ppid, 'SIGTERM');
    `;
    const r = await runTunnelInNetns(process.execPath, '-e', command);
    assert.equal(r.status, 0, out(r));
    assert.match(r.stdout, /ignored SIGTERM/);
    assert.doesNotMatch(r.stdout, /command timed out itself/);
  });
});
