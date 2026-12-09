// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// The error raised when libdatum_connect can't be loaded. These cases need
// no native library.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadFailureMessage } from '../src/ffi/load.ts';

const TRIED = ['@datum-cloud/connect-x/lib/libdatum_connect.so.2: not found', 'libdatum_connect.so.2: not found'];

test('a failed load lists every way to supply the library', () => {
  const message = loadFailureMessage(TRIED, {
    platform: 'linux',
    arch: 'x64',
    packaged: '@datum-cloud/connect-linux-x64-gnu',
    glibc: '2.39',
  });
  for (const tried of TRIED) assert.ok(message.includes(tried), `${tried} is missing from: ${message}`);
  assert.match(message, /\(1\) set DATUM_CONNECT_LIBRARY to the path of the library file/);
  assert.match(
    message,
    /\(2\) install the native package @datum-cloud\/connect-linux-x64-gnu, from npm or its tarball/,
  );
  assert.match(message, /\(3\) put libdatum_connect\.so\.2 on the system library path/);
  assert.doesNotMatch(message, /glibc/);
});

test('a failed load names the system file for each platform', () => {
  const darwin = loadFailureMessage(TRIED, { platform: 'darwin', arch: 'arm64' });
  assert.ok(darwin.includes('put libdatum_connect.dylib on the system library path'), darwin);
  const win32 = loadFailureMessage(TRIED, { platform: 'win32', arch: 'x64' });
  assert.ok(win32.includes('put datum_connect.dll on the system library path'), win32);
});

test('a failed load on a platform with no native package says so', () => {
  const message = loadFailureMessage(TRIED, { platform: 'linux', arch: 'riscv64' });
  assert.match(message, /DATUM_CONNECT_LIBRARY/);
  assert.match(message, /none is built for linux-riscv64 yet/);
  assert.match(message, /libdatum_connect\.so\.2 on the system library path/);
});

test('a failed load on an old glibc names the floor', () => {
  const message = loadFailureMessage(TRIED, {
    platform: 'linux',
    arch: 'x64',
    packaged: '@datum-cloud/connect-linux-x64-gnu',
    glibc: '2.31',
  });
  assert.match(message, /needs glibc 2\.35 or later, not 2\.31/);
});
