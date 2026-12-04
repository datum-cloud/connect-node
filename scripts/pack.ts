// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Packs the compiled SDK and this platform's matching libdatum_connect and NOTICE.
//
// npm run pack:staged -- --out DIR --library PATH --notice PATH [--platform SUFFIX]

import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { manifest, npm, optionalDependencies, packageTarget, ROOT } from './package-target.ts';

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    library: { type: 'string' },
    notice: { type: 'string' },
    platform: { type: 'string' },
  },
});
if (!values.out || !values.library || !values.notice)
  throw new Error('usage: npm run pack:staged -- --out DIR --library PATH --notice PATH [--platform SUFFIX]');

const target = packageTarget(values.platform);
const out = resolve(values.out);
const dist = join(ROOT, 'dist');
const library = resolve(values.library);
const notice = resolve(values.notice);
const required = [library, notice, join(dist, 'index.js'), join(dist, 'index.d.ts')];
for (const path of required) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0) throw new Error(`required nonempty file missing: ${path}`);
}

function writeManifest(dir: string, contents: Record<string, unknown>): void {
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(contents, null, 2)}\n`);
}

function pack(dir: string, destination: string, requiredFiles: string[]): string {
  const [tarball] = JSON.parse(npm(['pack', '--json', '--pack-destination', destination], dir)) as {
    filename: string;
    files: { path: string; size: number }[];
  }[];
  if (!tarball) throw new Error(`npm did not create a tarball from ${dir}`);
  for (const path of requiredFiles) {
    if (!tarball.files.some((file) => file.path === path && file.size > 0))
      throw new Error(`${tarball.filename} lacks required file: ${path}`);
  }
  return tarball.filename;
}

const stage = mkdtempSync(join(tmpdir(), 'datum-connect-pack-'));
try {
  const platformDir = join(stage, 'native');
  const packageName = `${manifest.name}-${target.suffix}`;
  const binary = `lib/${target.file}`;
  mkdirSync(join(platformDir, 'lib'), { recursive: true });
  copyFileSync(library, join(platformDir, binary));
  copyFileSync(notice, join(platformDir, 'NOTICE'));
  copyFileSync(join(ROOT, 'LICENSE'), join(platformDir, 'LICENSE'));
  writeManifest(platformDir, {
    name: packageName,
    version: manifest.version,
    description: `libdatum_connect for ${manifest.name} on ${target.suffix}`,
    license: manifest.license,
    author: manifest.author,
    repository: manifest.repository,
    publishConfig: manifest.publishConfig,
    os: [target.os],
    cpu: [target.cpu],
    ...('libc' in target ? { libc: [target.libc] } : {}),
    files: ['lib', 'NOTICE'],
  });
  writeFileSync(
    join(platformDir, 'README.md'),
    `# ${packageName}\n\nThe C library for [${manifest.name}](https://www.npmjs.com/package/${manifest.name}) on ${target.suffix}. Install ${manifest.name}; npm picks this package for you.\n`,
  );
  const native = pack(platformDir, stage, [binary, 'NOTICE', 'LICENSE', 'README.md']);

  const mainDir = join(stage, 'connect');
  mkdirSync(mainDir);
  cpSync(dist, join(mainDir, 'dist'), { recursive: true });
  for (const f of ['LICENSE', 'README.md']) copyFileSync(join(ROOT, f), join(mainDir, f));
  const {
    scripts: _scripts,
    devDependencies: _dev,
    devEngines: _devEngines,
    private: _private,
    ...published
  } = manifest;
  const { 'datum-connect-source': _source, ...entry } = manifest.exports['.'];
  writeManifest(mainDir, {
    ...published,
    exports: { ...manifest.exports, '.': entry },
    optionalDependencies,
  });
  const main = pack(mainDir, stage, ['dist/index.js', 'dist/index.d.ts', 'LICENSE', 'README.md']);

  mkdirSync(out, { recursive: true });
  for (const tarball of [main, native]) {
    const path = join(out, tarball);
    copyFileSync(join(stage, tarball), path);
    console.log(path);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
