// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Runs a public function with each value in a process whose
// DATUM_CONNECT_LIBRARY names no file, and prints how each call ended as
// JSON. The library loads on the first native call, so LibraryError means
// the value reached native code and InvalidArgumentError means it did not.

import { Device, InvalidArgumentError, init, LibraryError } from '@datum-cloud/connect';

const operations: Record<string, (value: number) => unknown> = {
  init: (workerThreads) => init({ workerThreads }),
  fromFd: (fd) => Device.fromFd(fd),
};

const [name, ...values] = process.argv.slice(2);
const op = name ? operations[name] : undefined;
if (!op) throw new Error('usage: no-native.ts init|fromFd NUMBER...');

const outcomes = values.map((value) => {
  try {
    op(Number(value));
    return 'returned';
  } catch (e) {
    if (e instanceof InvalidArgumentError) return 'invalid';
    if (e instanceof LibraryError) return 'native';
    return String(e);
  }
});
console.log(JSON.stringify(outcomes));
