// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Tests that need the C library but no provider. Scenario IDs refer to the
// Datum Connect SDK contract.

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { inspect } from 'node:util';
import koffi from 'koffi';
import { errorFor, Status, statusName } from '../src/errors.ts';
import {
  CALLBACK_SIGNATURES,
  call,
  InitOptions,
  OFF_MAIN,
  PREFIX_SIZE,
  SIGNATURES,
  Stats,
  ZERO_TIMEOUT_ONLY,
} from '../src/ffi/lib.ts';
import { ABI_VERSION, libraryFileName, loadLibrary } from '../src/ffi/load.ts';
import {
  AlreadyRunningError,
  Client,
  type Config,
  Credential,
  contractVersion,
  Device,
  DeviceError,
  GrantSource,
  grantVpc,
  InCallbackError,
  IncompatibleContractError,
  InternalError,
  InvalidArgumentError,
  InvalidConfigError,
  isTerminal,
  LibraryError,
  NotRunningError,
  PacketDevice,
  ProviderStatusError,
  QueueFullError,
  RevokedError,
  State,
  StaticSource,
  sdkVersion,
  UnsupportedError,
} from '../src/index.ts';
import { closeAll, fixtureSkip, track } from './helpers.ts';

afterEach(closeAll);

const CONFIG: Config = { authority: 'a.example', vpc: 'ns/vpc' };

test('versions', () => {
  assert.equal(contractVersion(), '0.2');
  assert.ok(sdkVersion());
  assert.equal(call('datum_connect_abi_version'), ABI_VERSION);
});

test('the library file names', () => {
  assert.equal(libraryFileName('linux'), 'libdatum_connect.so.2');
  assert.equal(libraryFileName('darwin'), 'libdatum_connect.dylib');
  assert.equal(libraryFileName('win32'), 'datum_connect.dll');
});

test('a library with another C ABI version is refused', () => {
  const found = call('datum_connect_abi_version');
  assert.throws(
    () => loadLibrary(() => assert.fail('bound a library with another ABI'), ABI_VERSION + 1),
    (e) =>
      e instanceof LibraryError &&
      e.message.includes(`C ABI version ${found}; this package needs ${ABI_VERSION + 1}`) &&
      e.message.includes('DATUM_CONNECT_LIBRARY'),
  );
});

test('two SDK copies can register and use their FFI types in one process', async () => {
  const url = new URL('../src/ffi/lib.ts?instance=other', import.meta.url);
  const second = await import(url.href);
  assert.equal(second.call('datum_connect_abi_version'), call('datum_connect_abi_version'));
  assert.equal(koffi.sizeof(second.Stats), koffi.sizeof(Stats));
});

test('state names are the contract names', () => {
  assert.deepEqual(Object.values(State), [
    'down',
    'connecting',
    'up',
    'fallback',
    'revoked',
    'replaced',
    'incompatible',
  ]);
  assert.deepEqual(
    Object.values(State).filter((s) => isTerminal(s)),
    ['revoked', 'replaced', 'incompatible'],
  );
});

describe('CORE-01 MASQUE-01: an invalid configuration', () => {
  for (const [authority, vpc] of [
    ['', 'ns/vpc'],
    ['masque.example.net', ''],
    ['bad authority', 'ns/vpc'],
  ] as const) {
    test(`authority ${JSON.stringify(authority)}, vpc ${JSON.stringify(vpc)}`, () => {
      assert.throws(() => new Client({ authority, vpc }, new StaticSource('t')), InvalidConfigError);
    });
  }

  test('negative durations', () => {
    assert.throws(
      () => new Client({ ...CONFIG, backoff: { initial: -1, max: 1 } }, new StaticSource('t')),
      InvalidConfigError,
    );
  });

  test('an unknown HTTP mode', () => {
    const source = track(new StaticSource('t'));
    for (const http of ['h4', 'toString', '__proto__']) {
      assert.throws(() => new Client({ ...CONFIG, http: http as 'h3' }, source), InvalidConfigError);
    }
  });
});

test('CRED-01: credential equality and redaction', () => {
  assert.ok(new Credential('a').equals(new Credential('a')));
  assert.ok(!new Credential('a').equals(new Credential('b')));
  const c = new Credential('s3cret-token');
  for (const text of [String(c), JSON.stringify(c), inspect(c), `${c}`])
    assert.ok(!text.includes('s3cret-token'), text);
  assert.equal(c.token, 's3cret-token');
});

test('CRED-03: an empty credential', () => {
  assert.throws(() => new StaticSource(''), InvalidConfigError);
  assert.throws(() => new Credential(''), InvalidArgumentError);
});

test('CRED-05 CRED-06: the VPC a grant names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'datum-connect-'));
  const grant = join(dir, 'grant.json');
  writeFileSync(grant, JSON.stringify({ credential: 'tok', vpc: 'ns/vpc', extra: 1 }));
  assert.equal(await grantVpc(grant), 'ns/vpc');
  const bare = join(dir, 'bare');
  writeFileSync(bare, 'just-a-token\n');
  assert.equal(await grantVpc(bare), undefined);
  // Both are usable sources.
  GrantSource.file(grant).close();
  GrantSource.file(bare).close();
});

test('a client before start', async () => {
  const c = track(new Client(CONFIG, new StaticSource('t')));
  assert.equal(c.state, 'down');
  assert.equal(c.network, undefined);
  const s = c.stats;
  assert.deepEqual([s.packetsOut, s.reconnects, s.dropped, s.path], [0, 0, 0, null]);
  // CORE-21: a network change while not running does nothing.
  c.networkChanged();
  assert.equal(c.state, 'down');
  await assert.rejects(c.wait(), NotRunningError);
});

test('events() before a start waits, and ends on close', async () => {
  const c = new Client(CONFIG, new StaticSource('t'));
  const it = c.events();
  const next = it.next();
  const raced = await Promise.race([next, new Promise((r) => setTimeout(() => r('pending'), 200))]);
  assert.equal(raced, 'pending');
  await c.close();
  assert.deepEqual(await next, { value: undefined, done: true });
});

test('an aborted signal ends events()', async () => {
  const c = track(new Client(CONFIG, new StaticSource('t')));
  const ac = new AbortController();
  const it = c.events({ signal: ac.signal });
  const next = it.next();
  ac.abort();
  assert.deepEqual(await next, { value: undefined, done: true });
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});

test('events() removes abort listeners on early return and client close', async () => {
  const c = track(new Client(CONFIG, track(new StaticSource('t'))));
  const { signal } = new AbortController();
  const first = c.events({ signal });
  assert.equal(getEventListeners(signal, 'abort').length, 1);
  await first.return();
  assert.equal(getEventListeners(signal, 'abort').length, 0);

  const second = c.events({ signal });
  assert.equal(getEventListeners(signal, 'abort').length, 1);
  await c.close();
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.deepEqual(await second.next(), { value: undefined, done: true });
  assert.deepEqual(await c.events({ signal }).next(), { value: undefined, done: true });
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('closing is idempotent', async () => {
  const c = new Client(CONFIG, new StaticSource('t'));
  await Promise.all([c.close(), c.close()]);
  await c.close();
  assert.ok(c.closed);
  assert.throws(() => c.state, NotRunningError);
  assert.throws(() => c.start(new PacketDevice(() => {})), NotRunningError);
  assert.equal(inspect(c), 'Client(closed)');
});

test('a source may be closed while a client holds it', async () => {
  const source = new StaticSource('t');
  const c = new Client(CONFIG, source);
  source.close();
  assert.equal(c.state, 'down');
  assert.throws(() => new Client(CONFIG, source), NotRunningError);
  await c.close();
  assert.throws(() => new Client(CONFIG, source), NotRunningError);
});

test('a packet device', () => {
  const d = new PacketDevice(() => {}, { queue: 1 });
  assert.equal(d.name, undefined);
  d.send(Buffer.concat([Buffer.from([0x60]), Buffer.alloc(39)]));
  assert.throws(() => d.send(Buffer.concat([Buffer.from([0x60]), Buffer.alloc(39)])), QueueFullError);
  d.close();
  assert.ok(d.closed);
  assert.throws(() => d.send(Buffer.from([0x60])), NotRunningError);
});

test('a device serves one run at a time', async () => {
  const dev = track(new PacketDevice(() => {}));
  const a = track(new Client(CONFIG, new StaticSource('t')));
  const b = track(new Client(CONFIG, new StaticSource('t')));
  a.start(dev);
  assert.throws(() => b.start(dev), AlreadyRunningError);
  // The failed start left b able to start once the device is free.
  await a.close();
  assert.doesNotThrow(() => b.start(dev));
});

test("a packet device's queue must be at least 1", () => {
  assert.throws(() => new PacketDevice(() => {}, { queue: 0 }), InvalidArgumentError);
});

test('a TUN device without privileges is a DeviceError', () => {
  let d: Device;
  try {
    d = Device.tun();
  } catch (e) {
    assert.ok(e instanceof DeviceError || e instanceof UnsupportedError, String(e));
    return;
  }
  d.close(); // running with privileges
});

test("a TUN device's MTU is checked", () => {
  assert.throws(() => Device.tun({ mtu: 1000 }), InvalidArgumentError);
});

test('stats is a sized struct', () => {
  // size_t size, six uint64_t counters, uint32_t transport, bool fallback.
  assert.equal(koffi.sizeof(Stats), 64);
});

test('status names match the library', () => {
  for (const [name, code] of Object.entries(Status)) {
    assert.equal(statusName(code), name);
    assert.equal(call('datum_connect_status_name', code), name);
  }
});

test('error kinds', () => {
  const p = errorFor(Status.DATUM_CONNECT_ERR_PROVIDER_STATUS, 'nope', { httpStatus: 404 });
  assert.ok(p instanceof ProviderStatusError);
  assert.equal(p.httpStatus, 404);
  const i = errorFor(Status.DATUM_CONNECT_ERR_INCOMPATIBLE_CONTRACT, 'old', { supportedVersions: ['0.2'] });
  assert.ok(i instanceof IncompatibleContractError);
  assert.deepEqual(i.supportedVersions, ['0.2']);
  assert.ok(i.terminal);
  const r = errorFor(Status.DATUM_CONNECT_ERR_REVOKED, 'r');
  assert.ok(r instanceof RevokedError);
  assert.equal(r.kind, 'Revoked');
  assert.equal(r.name, 'RevokedError');
  assert.equal(r.code, 'DATUM_CONNECT_ERR_REVOKED');
  assert.ok(errorFor(9999, '?') instanceof InternalError);
  assert.ok(errorFor(Status.DATUM_CONNECT_ERR_IN_CALLBACK, 'cb') instanceof InCallbackError);
  assert.ok(errorFor(Status.DATUM_CONNECT_ERR_STOPPED, 's') instanceof NotRunningError);
  assert.ok(!errorFor(Status.DATUM_CONNECT_ERR_TRANSIENT, 't').terminal);
});

test('a function that waits cannot be called on the main thread', () => {
  assert.throws(() => call('datum_connect_client_free', null), /offMain/);
});

// DATUM_CONNECT_HEADER names datum_connect.h; `task test` sets it.
const header = process.env.DATUM_CONNECT_HEADER;
describe('the declarations match datum_connect.h', {
  skip: fixtureSkip('DATUM_CONNECT_HEADER'),
}, () => {
  const text = () => readFileSync(header as string, 'utf8');

  const aliases = () =>
    new Map([...text().matchAll(/^typedef (u?int32_t) (datum_connect_\w+);$/gm)].map((m) => [m[2], m[1]]));

  function typeOf(type: string, headerAliases: ReturnType<typeof aliases>): string {
    // The SDK passes byte buffers for character spans and the packed prefix.
    return type
      .replace(/\b(const|struct|_Out_|_Inout_)\b/g, '')
      .replace(/\bdatum_connect_\w+\b/g, (name) => headerAliases.get(name) ?? name)
      .replace(/\s+/g, '')
      .replace(/^(char|datum_connect_ip6_prefix)(?=\*)/, 'uint8_t')
      .replace(/(datum_connect_\w+_fn)\*?$/, '$1*');
  }

  function signatureOf(
    result: string,
    name: string,
    parameters: string,
    headerAliases: ReturnType<typeof aliases>,
  ): string {
    const types =
      parameters.trim() === '' || parameters.trim() === 'void'
        ? []
        : parameters.split(',').map((parameter) => typeOf(parameter.trim().replace(/\b\w+$/, ''), headerAliases));
    return `${typeOf(result, headerAliases)} ${name}(${types.join(', ')})`;
  }

  test('every function, in order, with its return and parameter types', () => {
    const headerAliases = aliases();
    const declaration = /^([a-z_][\w *]*?)\b(datum_connect_\w+)\(([^)]*)\)/gm;
    const extract = (source: string) =>
      [...source.matchAll(declaration)].map((m) => signatureOf(m[1] ?? '', m[2] ?? '', m[3] ?? '', headerAliases));
    assert.deepEqual(extract(SIGNATURES.join('\n')), extract(text()));
  });

  test('every callback argument and return type', () => {
    const headerAliases = aliases();
    const declarations = [...text().matchAll(/^typedef (\w+) \(\*(datum_connect_\w+_fn)\)\(([^)]*)\);/gm)];
    assert.equal(declarations.length, CALLBACK_SIGNATURES.length);
    for (const [index, m] of declarations.entries()) {
      const expected = signatureOf(m[1] ?? '', m[2] ?? '', m[3] ?? '', headerAliases);
      const binding = CALLBACK_SIGNATURES[index]?.match(/^(\w+) (\w+)\(([^)]*)\)$/);
      assert.ok(binding);
      assert.equal(signatureOf(binding[1] ?? '', binding[2] ?? '', binding[3] ?? '', headerAliases), expected);
    }
  });

  test('the ABI version, struct field order and storage widths', () => {
    assert.equal(Number(/^#define DATUM_CONNECT_ABI_VERSION (\d+)/m.exec(text())?.[1]), ABI_VERSION);
    const headerAliases = aliases();
    for (const [name, type] of [
      ['datum_connect_init_options', InitOptions],
      ['datum_connect_stats', Stats],
    ] as const) {
      const body = new RegExp(`typedef struct ${name} \\{([^}]+)\\}`).exec(text())?.[1] ?? '';
      const expected = [...body.matchAll(/^\s+(\w+) (\w+);$/gm)].map((m) => [m[2], typeOf(m[1] ?? '', headerAliases)]);
      assert.deepEqual(
        Object.values(type.members ?? {}).map((m) => [m.name, m.type.name]),
        expected,
      );
    }
    const prefix = /typedef struct datum_connect_ip6_prefix \{([^}]+)\}/.exec(text())?.[1] ?? '';
    const fields = [...prefix.matchAll(/^\s+(uint8_t) (\w+)(?:\[(\d+)\])?;$/gm)];
    assert.deepEqual(
      fields.map((m) => m[2]),
      ['addr', 'len'],
    );
    assert.equal(
      fields.reduce((size, field) => size + Number(field[3] ?? 1), 0),
      PREFIX_SIZE,
    );
  });

  test('every status', () => {
    const statuses = Object.fromEntries(
      [...text().matchAll(/^\s+(DATUM_CONNECT_(?:OK|ERR_\w+)) = (\d+),/gm)].map((m) => [m[1], Number(m[2])]),
    );
    assert.deepEqual(statuses, { ...Status });
  });

  test('the functions that wait', () => {
    const rules = /Functions that wait must not[\s\S]*?(?=\n \* - The library)/.exec(text())?.[0] ?? '';
    const named = new Set([...rules.matchAll(/datum_connect_\w+/g)].map((m) => m[0]));
    assert.ok(named.size > 0);
    assert.deepEqual([...named].sort(), [...OFF_MAIN, ...ZERO_TIMEOUT_ONLY].sort());
  });
});
