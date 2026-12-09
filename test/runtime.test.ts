// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// How the binding behaves in Node.js's runtime: a blocked main thread, a
// library with one runtime thread, closing under load, callback leaks, and
// the process's lifetime. Each scenario runs in a process of its own, from
// fixtures/runtime.ts.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { noProvider, Provider } from './helpers.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'runtime.ts');

interface Result {
  status: number | string;
  stdout: string;
  stderr: string;
  ms: number;
}

function scenario(provider: Provider | undefined, name: string, timeout = 60_000): Promise<Result> {
  const hello = provider
    ? JSON.stringify({
        authority: provider.authority,
        vpc: provider.vpc,
        port: provider.port,
        token: provider.token,
        ca_pem: provider.caPem,
      })
    : '{}';
  const start = Date.now();
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [...process.execArgv, FIXTURE, name],
      { env: { ...process.env, DATUM_CONNECT_TEST_HELLO: hello }, timeout, killSignal: 'SIGKILL' },
      (err, stdout, stderr) => {
        const status = err ? (err.killed ? 'timeout' : (err.signal ?? err.code ?? 1)) : 0;
        resolve({ status, stdout, stderr, ms: Date.now() - start });
      },
    );
  });
}

test('a failed logger install releases its callback and allows retry', async () => {
  const r = await scenario(undefined, 'log-install-rollback');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok$/m);
});

test('the library stays loaded until the process exits', {
  skip: process.platform !== 'win32' && 'Windows only',
}, async () => {
  const r = await scenario(undefined, 'library-pinned');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok$/m);
});

describe('runtime', { skip: noProvider }, () => {
  let provider: Provider;
  beforeEach(async () => {
    provider = await Provider.start();
  });
  afterEach(() => provider.close());

  for (const name of ['exchange', 'busy-main-thread', 'one-worker-thread', 'close-under-load', 'no-callback-leak']) {
    test(name, async () => {
      const r = await scenario(provider, name);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /^ok$/m);
    });
  }

  test('a started client keeps the process alive until its run ends', async () => {
    const r = await scenario(provider, 'keeps-process-alive', 30_000);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n'), ['connecting', 'up', 'down']);
  });

  test('an unref’d client lets the process exit', async () => {
    const r = await scenario(provider, 'unref', 30_000);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^up$/m);
    assert.ok(r.ms < 10_000, `${r.ms} ms`);
  });
});
