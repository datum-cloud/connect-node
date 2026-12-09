// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const TARGETS = [
  { suffix: 'linux-x64-gnu', os: 'linux', cpu: 'x64', libc: 'glibc', file: 'libdatum_connect.so.2' },
  { suffix: 'linux-arm64-gnu', os: 'linux', cpu: 'arm64', libc: 'glibc', file: 'libdatum_connect.so.2' },
  { suffix: 'darwin-arm64', os: 'darwin', cpu: 'arm64', file: 'libdatum_connect.dylib' },
  { suffix: 'win32-x64', os: 'win32', cpu: 'x64', file: 'datum_connect.dll' },
] as const;

export const ROOT = resolve(import.meta.dirname, '..');
export const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  name: string;
  version: string;
  license: string;
  author: string;
  repository: { type: string; url: string };
  publishConfig: { access: string };
  exports: { '.': { 'datum-connect-source': string; types: string; default: string }; './package.json': string };
} & Record<string, unknown>;

export const optionalDependencies = Object.fromEntries(
  TARGETS.map(({ suffix }) => [`${manifest.name}-${suffix}`, manifest.version]),
);

export function packageTarget(suffix?: string): (typeof TARGETS)[number] {
  const os = process.platform;
  const cpu = process.arch;
  const header = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  const libc = header?.header?.glibcVersionRuntime ? 'glibc' : 'musl';
  const target = TARGETS.find((t) =>
    suffix ? t.suffix === suffix : t.os === os && t.cpu === cpu && (!('libc' in t) || t.libc === libc),
  );
  if (!target) throw new Error(`no native package target for ${suffix ?? `${os}-${cpu} (${libc})`}`);
  return target;
}

export function npm(args: string[], cwd: string): string {
  const cli = process.env.npm_execpath;
  if (!cli) throw new Error('run this command through its npm script');
  // npm scripts supply the CLI path on Windows too, where npm.cmd is not an executable.
  return execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
}
