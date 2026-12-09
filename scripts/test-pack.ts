// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { Provider, providerBinary } from '../test/helpers.ts';
import { manifest, npm, optionalDependencies, packageTarget, ROOT } from './package-target.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    node: { type: 'string' },
    'sdk-version': { type: 'string' },
  },
});
const [dir] = positionals;
if (!dir || positionals.length !== 1)
  throw new Error('usage: npm run test:pack -- DIR [--node PATH] [--sdk-version VERSION]');
if (!providerBinary || !existsSync(providerBinary)) {
  throw new Error('set DATUM_CONNECT_TESTPROVIDER to the test provider built from the native library revision');
}

const target = packageTarget();
const packageName = `${manifest.name}-${target.suffix}`;
const stem = manifest.name.replace(/^@/, '').replace('/', '-');
const tarball = (name: string) => pathToFileURL(resolve(dir, `${name}-${manifest.version}.tgz`)).href;
const consumer = mkdtempSync(join(tmpdir(), 'datum-connect-consumer-'));
try {
  // Only the SDK is a direct dependency. Map its matching optional dependency to the local tarball.
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({
      name: 'package-smoke',
      private: true,
      type: 'module',
      dependencies: { [manifest.name]: tarball(stem) },
      overrides: { [packageName]: tarball(`${stem}-${target.suffix}`) },
    }),
  );
  process.stdout.write(npm(['install', '--no-audit', '--no-fund', '--include=optional'], consumer));

  const installed = join(consumer, 'node_modules');
  const pkg = JSON.parse(readFileSync(join(installed, manifest.name, 'package.json'), 'utf8'));
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.devEngines, undefined);
  assert.equal(pkg.exports['.']['datum-connect-source'], undefined);
  assert.deepEqual(pkg.optionalDependencies, optionalDependencies);
  const dist = join(installed, manifest.name, 'dist');
  const map = JSON.parse(readFileSync(join(dist, 'index.js.map'), 'utf8'));
  assert.ok(map.sourcesContent?.[0]?.length > 0, 'the source map needs source content');
  assert.ok(!existsSync(join(dist, 'index.d.ts.map')), 'the package ships no source for declaration maps');
  const binary = join(installed, packageName, 'lib', target.file);
  assert.ok(statSync(binary).size > 0, `empty native library: ${binary}`);
  assert.ok(statSync(join(installed, packageName, 'NOTICE')).size > 0, 'empty native NOTICE');

  const env = { ...process.env };
  delete env.DATUM_CONNECT_LIBRARY;
  const expectedVersion = JSON.stringify(values['sdk-version'] ?? null);
  const check = `assert.equal(typeof sdk.Client, 'function');
const version = sdk.sdkVersion();
assert.ok(version.length > 0);
if (${expectedVersion}) assert.equal(version, ${expectedVersion});
assert.equal(sdk.contractVersion(), '0.2');
console.log(process.version, version, sdk.contractVersion());`;
  const run = (args: string[]) =>
    execFileSync(values.node ?? process.execPath, args, { cwd: consumer, env, stdio: 'inherit' });
  const name = JSON.stringify(manifest.name);
  run(['--input-type=module', '-e', `import assert from 'node:assert/strict'; import * as sdk from ${name}; ${check}`]);
  run([
    '--input-type=commonjs',
    '-e',
    `const assert = require('node:assert/strict'); const sdk = require(${name}); ${check}`,
  ]);

  // The runtime fixture's exchange scenario, with the SDK and native library
  // resolved from the installed packages: a client brings the tunnel up to
  // the test provider, exchanges one packet, and closes with its device. The
  // process must then exit by itself, before the deadline.
  copyFileSync(join(ROOT, 'test', 'fixtures', 'runtime.ts'), join(consumer, 'runtime.ts'));
  const node = values.node ?? process.execPath;
  const typescript = execFileSync(node, ['-p', 'process.features.typescript'], { encoding: 'utf8' }).trim();
  const strip = typescript === 'strip' || typescript === 'transform' ? [] : ['--experimental-strip-types'];
  const provider = await Provider.start();
  try {
    const hello = JSON.stringify({
      authority: provider.authority,
      vpc: provider.vpc,
      port: provider.port,
      token: provider.token,
      ca_pem: provider.caPem,
    });
    const { stdout } = await promisify(execFile)(node, [...strip, 'runtime.ts', 'exchange'], {
      cwd: consumer,
      env: { ...env, DATUM_CONNECT_TEST_HELLO: hello },
      timeout: 60_000,
      killSignal: 'SIGKILL',
    }).catch((e: { killed?: boolean; signal?: string; code?: number; stdout?: string; stderr?: string }) => {
      const status = e.killed ? 'timed out' : `exited with ${e.signal ?? e.code}`;
      throw new Error(`the packet exchange ${status}:\n${e.stdout ?? ''}${e.stderr ?? ''}`);
    });
    assert.match(stdout, /^ok$/m);
    console.log('packet exchange and shutdown: ok');
  } finally {
    await provider.close();
  }

  writeFileSync(
    join(consumer, 'consumer.ts'),
    `import {
  Client, CredentialSource, Device, Event, EventStream, GrantSource, Network, Prefix, State,
} from ${name};
const config = { authority: 'masque.example.net', vpc: 'ns/vpc' };
const source: CredentialSource = GrantSource.file('grant.json');
const client = new Client(config, source);
source.close();
const device: Device = Device.tun();
const stream: EventStream = client.events();
const state: State = client.state;
void [device, stream, state];
// @ts-expect-error Device instances come from factories or PacketDevice.
new Device();
// @ts-expect-error Credential sources come from subclasses or their factories.
new CredentialSource();
// @ts-expect-error GrantSource has factory methods.
new GrantSource();
// @ts-expect-error EventStream instances come from Client.events.
new EventStream();
// @ts-expect-error Native handle readers are internal.
Network.take(undefined);
// @ts-expect-error Native handle readers are internal.
Event.read(undefined);
// @ts-expect-error Native binary readers are internal.
Prefix.fromBytes(Buffer.alloc(17));
`,
  );
  execFileSync(
    process.execPath,
    [
      join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
      '--noEmit',
      '--strict',
      '--target',
      'es2023',
      '--lib',
      'es2023,esnext.disposable',
      '--module',
      'NodeNext',
      '--types',
      'node',
      '--typeRoots',
      join(ROOT, 'node_modules', '@types'),
      'consumer.ts',
    ],
    { cwd: consumer, stdio: 'inherit' },
  );
} finally {
  rmSync(consumer, { recursive: true, force: true });
}

// The SDK tarball alone, with its platform package unavailable, as it is
// while the platform packages aren't on npm. npm skips a missing optional
// dependency without a word, so the install succeeds; the first load must
// then raise an error that lists every way to supply the library. The
// package scope points at a closed local port, so the result doesn't
// depend on what the registry holds.
const alone = mkdtempSync(join(tmpdir(), 'datum-connect-alone-'));
try {
  writeFileSync(
    join(alone, 'package.json'),
    JSON.stringify({
      name: 'package-alone',
      private: true,
      type: 'module',
      dependencies: { [manifest.name]: tarball(stem) },
    }),
  );
  const scope = manifest.name.split('/')[0];
  writeFileSync(join(alone, '.npmrc'), `${scope}:registry=http://127.0.0.1:9/\nfetch-retries=0\n`);
  process.stdout.write(npm(['install', '--no-audit', '--no-fund', '--include=optional'], alone));
  assert.ok(existsSync(join(alone, 'node_modules', manifest.name, 'package.json')), 'the SDK did not install');
  assert.ok(!existsSync(join(alone, 'node_modules', packageName)), `${packageName} installed without its tarball`);

  const env = { ...process.env };
  delete env.DATUM_CONNECT_LIBRARY;
  const probe = `import * as sdk from ${JSON.stringify(manifest.name)};
try {
  console.log(JSON.stringify({ loaded: sdk.sdkVersion() }));
} catch (e) {
  console.log(JSON.stringify({ name: e?.constructor?.name, library: e instanceof sdk.LibraryError, message: e?.message }));
}`;
  const result = JSON.parse(
    execFileSync(values.node ?? process.execPath, ['--input-type=module', '-e', probe], {
      cwd: alone,
      env,
      encoding: 'utf8',
    }),
  ) as { loaded?: string; name?: string; library?: boolean; message?: string };
  assert.equal(result.loaded, undefined, 'the library loaded with no platform package installed');
  assert.ok(result.library, `expected LibraryError, got ${result.name}: ${result.message}`);
  const message = result.message ?? '';
  for (const way of ['DATUM_CONNECT_LIBRARY', packageName, target.file])
    assert.ok(message.includes(way), `the load error doesn't name ${way}: ${message}`);
  console.log(`SDK alone: ${message}`);
} finally {
  rmSync(alone, { recursive: true, force: true });
}
