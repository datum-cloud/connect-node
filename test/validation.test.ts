// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Range checks on numbers the binding converts to C integers. Each case runs
// in fixtures/no-native.ts, where any native call fails to load the library,
// so a rejected value is shown not to reach native code.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'no-native.ts');

function outcomes(operation: string, values: number[]): Record<string, string> {
  const stdout = execFileSync(process.execPath, [...process.execArgv, FIXTURE, operation, ...values.map(String)], {
    env: { ...process.env, DATUM_CONNECT_LIBRARY: join(import.meta.dirname, 'fixtures', 'missing-native-library') },
    encoding: 'utf8',
  });
  const results = JSON.parse(stdout) as string[];
  return Object.fromEntries(values.map((v, i) => [String(v), results[i] ?? 'missing']));
}

function expect(values: number[], outcome: string): Record<string, string> {
  return Object.fromEntries(values.map((v) => [String(v), outcome]));
}

test('init accepts integer worker counts from 0 to 256', () => {
  const valid = [0, 1, 256];
  const invalid = [257, -1, 1.5, 255.5, 2 ** 32, 2 ** 32 + 3, 2 ** 32 + 256, Number.NaN, Number.POSITIVE_INFINITY];
  assert.deepEqual(outcomes('init', [...valid, ...invalid]), {
    ...expect(valid, 'native'),
    ...expect(invalid, 'invalid'),
  });
});

test('Device.fromFd accepts integer descriptors from 0 to 2147483647', () => {
  const valid = [0, 3, 2 ** 31 - 1];
  const invalid = [2 ** 31, -1, -(2 ** 31), 3.5, 2 ** 32, 2 ** 32 + 3, Number.NaN, Number.POSITIVE_INFINITY];
  assert.deepEqual(outcomes('fromFd', [...valid, ...invalid]), {
    ...expect(valid, 'native'),
    ...expect(invalid, 'invalid'),
  });
});
