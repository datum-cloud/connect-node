// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Finding and loading libdatum_connect.

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import koffi, { type LibraryHandle } from 'koffi';
import { LibraryError } from '../errors.ts';

/** The C ABI this package is written against: `DATUM_CONNECT_ABI_VERSION`. */
export const ABI_VERSION = 2;

/** The glibc the released Linux library needs at least. */
const GLIBC_FLOOR = '2.35';

/** The library's file name on this platform, as the loader searches for it. */
export function libraryFileName(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case 'darwin':
      return 'libdatum_connect.dylib';
    case 'win32':
      return 'datum_connect.dll';
    default:
      // The SONAME: it carries the ABI version, so no other ABI loads.
      return `libdatum_connect.so.${ABI_VERSION}`;
  }
}

/** The C library the process runs on, when it is glibc. */
function glibcVersion(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return header?.glibcVersionRuntime;
}

/** The name of the platform package that holds the library for this process. */
export function platformPackage(): string | undefined {
  const { platform, arch } = process;
  if (platform === 'linux') {
    if (!glibcVersion() || (arch !== 'x64' && arch !== 'arm64')) return undefined;
    return `@datum-cloud/connect-linux-${arch}-gnu`;
  }
  if ((platform === 'darwin' && arch === 'arm64') || (platform === 'win32' && arch === 'x64')) {
    return `@datum-cloud/connect-${platform}-${arch}`;
  }
  return undefined;
}

function fromPlatformPackage(): string | undefined {
  const name = platformPackage();
  if (!name) return undefined;
  try {
    const manifest = createRequire(import.meta.url).resolve(`${name}/package.json`);
    const path = join(dirname(manifest), 'lib', libraryFileName());
    return existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keeps the library mapped until the process ends. Its runtime threads
 * outlive every call, and Node.js finalizes koffi's library objects while
 * it exits, so an unpinned library could be unmapped under them. Windows
 * unmaps a DLL on its last FreeLibrary; Linux and macOS keep a library
 * loaded while its thread-local destructors are pending, as this one's are.
 */
function pinLibrary(lib: LibraryHandle): void {
  if (process.platform !== 'win32') return;
  const GET_MODULE_HANDLE_EX_FLAG_PIN = 0x1;
  const GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS = 0x4;
  const kernel32 = koffi.load('kernel32.dll');
  try {
    const getModuleHandleEx = kernel32.func(
      'int __stdcall GetModuleHandleExW(uint32_t flags, uintptr_t address, _Out_ void **module)',
    );
    const ok = getModuleHandleEx(
      GET_MODULE_HANDLE_EX_FLAG_PIN | GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
      lib.symbol('datum_connect_abi_version'),
      [null],
    ) as number;
    if (!ok) throw new Error('cannot pin the library in memory');
  } finally {
    kernel32.unload();
  }
}

/**
 * Opens the library, checks that its ABI is `abi`, and binds its symbols.
 * The caller caches the bindings once a candidate passes every check.
 */
export function loadLibrary<T>(bind: (lib: LibraryHandle) => T, abi: number = ABI_VERSION): T {
  const tried: string[] = [];
  const candidates: string[] = [];
  const fromEnv = process.env.DATUM_CONNECT_LIBRARY;
  if (fromEnv) {
    candidates.push(fromEnv);
  } else {
    const packaged = fromPlatformPackage();
    if (packaged) candidates.push(packaged);
    candidates.push(libraryFileName());
  }
  for (const path of candidates) {
    let lib: LibraryHandle | undefined;
    try {
      lib = koffi.load(path);
      const found = lib.func('uint32_t datum_connect_abi_version()')() as number;
      if (found !== abi) throw new Error(`C ABI version ${found}; this package needs ${abi}`);
      pinLibrary(lib);
      return bind(lib);
    } catch (e) {
      tried.push(`${path}: ${e instanceof Error ? e.message : String(e)}`);
      lib?.unload();
    }
  }
  throw new LibraryError(
    loadFailureMessage(tried, {
      platform: process.platform,
      arch: process.arch,
      packaged: platformPackage(),
      glibc: glibcVersion(),
    }),
  );
}

/** What {@link loadFailureMessage} needs to know about the process. */
export interface LoadContext {
  platform: NodeJS.Platform;
  arch: string;
  /** The platform package for this process, if one is built for it. */
  packaged?: string;
  /** The glibc version, on glibc Linux. */
  glibc?: string;
}

/**
 * The message of the error raised when no candidate loads. It names each
 * candidate tried and every way to supply the library: an install whose
 * platform package was skipped, such as a pack whose platform packages
 * aren't on npm, otherwise fails with no hint of what is missing.
 */
export function loadFailureMessage(tried: readonly string[], context: LoadContext): string {
  const { platform, arch, packaged, glibc } = context;
  const ways = [
    'set DATUM_CONNECT_LIBRARY to the path of the library file',
    packaged
      ? `install the native package ${packaged}, from npm or its tarball`
      : `install a native package (none is built for ${platform}-${arch} yet)`,
    `put ${libraryFileName(platform)} on the system library path`,
  ];
  const numbered = ways.map((way, i) => `(${i + 1}) ${way}`).join('; ');
  let message = `cannot load libdatum_connect (${tried.join('; ')}). Supply it one of these ways: ${numbered}.`;
  if (glibc && glibc.localeCompare(GLIBC_FLOOR, 'en', { numeric: true }) < 0)
    message += ` The released library needs glibc ${GLIBC_FLOOR} or later, not ${glibc}.`;
  return message;
}
