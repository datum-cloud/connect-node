// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// Runs examples/tunnel.ts against the test provider, both inside the current
// network namespace. examples.test.ts runs it under `unshare -Urn`, where it
// may create a TUN interface and change routes without root.
//
//   node netns-tunnel.ts TESTPROVIDER WORKDIR -- COMMAND...
//
// It brings up loopback, starts the provider, writes the grant and the CA to
// WORKDIR, runs the tunnel example with COMMAND after `--`, and exits with
// the example's status.

import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [providerBin, workdir, sep, ...command] = process.argv.slice(2);
if (!providerBin || !workdir || sep !== '--') {
  process.stderr.write('usage: netns-tunnel.ts TESTPROVIDER WORKDIR -- COMMAND...\n');
  process.exit(2);
}
execFileSync('ip', ['link', 'set', 'lo', 'up']);

const provider = spawn(providerBin, [], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: provider.stdout })[Symbol.asyncIterator]();
const first = await lines.next();
const hello = JSON.parse(first.value as string) as Record<string, string | number>;
const grant = join(workdir, 'grant.json');
writeFileSync(grant, JSON.stringify({ credential: hello.token, vpc: hello.vpc }));
const ca = join(workdir, 'ca.pem');
writeFileSync(ca, String(hello.ca_pem));

const tunnel = join(import.meta.dirname, '..', 'examples', 'tunnel.ts');
// Asynchronously, so this process keeps reading the provider's output.
const child = spawn(process.execPath, [...process.execArgv, tunnel, '--tun', 'masque0', '--', ...command], {
  stdio: 'inherit',
  env: {
    ...process.env,
    MASQUE_AUTHORITY: String(hello.authority),
    MASQUE_ENDPOINT: `127.0.0.1:${hello.port}`,
    MASQUE_CA_FILE: ca,
    MASQUE_CREDENTIAL_FILE: grant,
    MASQUE_LOG_LEVEL: 'warn',
  },
});
const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
const status = await new Promise<number>((resolve) => child.once('exit', (code) => resolve(code ?? 1)));
clearTimeout(timer);
provider.stdin.end();
const killer = setTimeout(() => provider.kill(), 10_000);
await new Promise((r) => provider.once('exit', r));
clearTimeout(killer);
process.exit(status);
