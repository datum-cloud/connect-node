# connect-node

![Node.js](https://img.shields.io/badge/node-22.12%2B-blue?logo=nodedotjs&logoColor=white)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
![Status](https://img.shields.io/badge/status-pre--release-orange)

The Datum Connect SDK for Node.js, in TypeScript. It meets the [Datum Connect SDK contract](https://github.com/datum-cloud/enhancements/blob/main/enhancements/networking/connectors/sdks/contract.md), version 0.2.

The SDK connects an application or a device outside Datum's platform to a Galactic VPC (gVPC) through a MASQUE CONNECT-IP tunnel (RFC 9484), over HTTP/3 with fallback to HTTP/2. It keeps the tunnel up, reports its state, and hands the caller the network to apply.

It is a [koffi](https://koffi.dev) binding to `libdatum_connect`, the C library built from [connect-rust](https://github.com/datum-cloud/connect-rust). The library does the work: states, reconnects, credential refetches, MASQUE, and packet rules. This package turns it into classes, typed errors, events, async iterators and promises. It has one dependency, koffi, and no compiled addon of its own.

> [!NOTE]
> Pre-release. Evaluate a checkout or build local tarballs. The npm package and platform binaries are planned for the first release. The binding is tested against connect-rust's conformance provider.

## Evaluate from source

Use Node.js 22.18 or later for the repository's TypeScript scripts. Install npm, [Task](https://taskfile.dev/installation/), and [rustup](https://rustup.rs/). The commands below use a POSIX shell and keep both checkouts side by side.

```sh
git clone https://github.com/datum-cloud/connect-node.git
git clone https://github.com/datum-cloud/connect-rust.git
git -C connect-rust checkout --detach 00e1c052b76a5672c7f1be03b06eb97c9db23239
cd connect-node
task ci
```

To reach a real provider, copy `.env.example` to `.env` and fill in the provider and workload settings. Put the grant in the ignored `.local/` directory. See the [examples guide](https://github.com/datum-cloud/connect-node/blob/main/examples/README.md) for obtaining a grant and private CA certificate, if needed.

```sh
cp .env.example .env
task example:probe
```

The probe sends ICMPv6 Echo Requests through a `PacketDevice` over HTTP/3 and HTTP/2. It needs a target that replies to ICMPv6, inside the routes the provider assigns. It creates no interface and requires no elevated privileges. To configure a TUN interface and run a command through the VPC on Linux, use [the tunnel example](https://github.com/datum-cloud/connect-node/blob/main/examples/tunnel.ts) with `CAP_NET_ADMIN` and access to `/dev/net/tun`.

### Test the compiled package

On a platform listed below, `task pack` builds a local SDK tarball and a native tarball for the current platform. Install both into an empty project to try the compiled entry point and native library together.

```sh
task pack
sdk_dir="$PWD"
consumer_dir="$(mktemp -d)"
(
  cd "$consumer_dir"
  npm init -y
  npm install "$sdk_dir"/dist-pack/*.tgz
  unset DATUM_CONNECT_LIBRARY
  node --input-type=module -e "import { sdkVersion, contractVersion } from '@datum-cloud/connect'; console.log(sdkVersion(), contractVersion())"
)
```

The compiled package targets Node.js 22.12 or later. It ships one ESM build with TypeScript declarations and supports Node's synchronous `require()` of ESM. For TypeScript, install `@types/node`, use `module: "NodeNext"` and `moduleResolution: "NodeNext"`, and include `types: ["node"]` in your compiler options.

### Platform packages before publication

The SDK package names each platform package as an optional dependency, pinned to its exact version, even in a pack built before those packages are on npm. The release publishes the same SDK tarball its checks install, and it publishes the platform packages first, so the names must already be there.

Until a platform package is published, npm skips it without a warning and the SDK installs with no native library. The first SDK call then throws a `LibraryError` that lists the ways to supply the library:

- set `DATUM_CONNECT_LIBRARY` to the path of the library file;
- install the native tarball for your platform next to the SDK tarball, as above;
- put `libdatum_connect.so.2`, `libdatum_connect.dylib` or `datum_connect.dll` on the system library path.

## Platform support

| Platform package target         | Packet I/O | `Network.apply()` and the TUN example         |
| ------------------------------- | ---------- | --------------------------------------------- |
| Linux x64, glibc 2.35+ target   | Yes        | Linux with `CAP_NET_ADMIN` and `/dev/net/tun` |
| Linux arm64, glibc 2.35+ target | Yes        | Linux with `CAP_NET_ADMIN` and `/dev/net/tun` |
| macOS arm64                     | Yes        | Configure the host network separately         |
| Windows x64                     | Yes        | Configure the host network separately         |

The table lists the planned package targets and native API capabilities. Release artifacts need to pass a clean install and load check on each target before npm publication. The package requires C ABI version 2, and reports a library with another ABI version as a `LibraryError`. Set `DATUM_CONNECT_LIBRARY` to select an explicit compatible library. Otherwise it checks the matching installed platform package and then the system library path for `libdatum_connect.so.2`, `libdatum_connect.dylib`, or `datum_connect.dll`. Builds for other targets, including musl Linux or Intel macOS, need a compatible native library supplied by the application.

Use the SDK from one JavaScript thread per process, either the main thread or one worker. Packet callbacks run on that thread and can stall a native runtime worker, so keep the callbacks brief. The packet device is suitable for diagnostic probes and low-volume packet I/O.

### Optional dependencies

Install with optional dependencies enabled. koffi ships its prebuilt addon as a per-platform optional package, such as `@koromix/koffi-linux-arm64`. With `npm install --omit=optional`, `npm ci --omit=optional`, or `omit=optional` in `.npmrc` or `NPM_CONFIG_OMIT`, npm skips that package. koffi's install script then tries to compile the addon from source and fails with "CMake does not seem to be available" unless CMake and a C++ toolchain are installed.

If your install must omit optional dependencies, add koffi's package for your platform as a direct dependency. Use the exact version of the `koffi` dependency in this package's `package.json`, 3.4.1 at the time of writing:

```sh
npm install --omit=optional @koromix/koffi-linux-arm64@3.4.1
```

The native library is separate from koffi's addon. Omitting optional dependencies also skips this package's platform package, so supply `libdatum_connect` another way:

- set `DATUM_CONNECT_LIBRARY` to the library's path;
- install the native tarball from `task pack` next to the SDK tarball; or
- install the library on the system library path as `libdatum_connect.so.2`, `libdatum_connect.dylib`, or `datum_connect.dll`.

Each of these still needs koffi's prebuilt package, or CMake and a C++ toolchain to build koffi's addon.

## Join a VPC on Linux

This example uses the `MASQUE_*` settings from the probe setup. It applies each forwarding network to the TUN device, stops after 60 seconds, waits for the run outcome, and closes the client before the device. Run it with `CAP_NET_ADMIN` and access to `/dev/net/tun`.

```ts
import { readFile } from 'node:fs/promises';
import { Client, Device, GrantSource, grantVpc, isForwarding } from '@datum-cloud/connect';

const { MASQUE_AUTHORITY: authority, MASQUE_ENDPOINT: endpoint, MASQUE_SERVER_NAME: serverName } = process.env;
const grant = process.env.MASQUE_CREDENTIAL_FILE ?? '.local/grant.json';
const vpc = process.env.MASQUE_VPC ?? (await grantVpc(grant));
if (!authority || !vpc) throw new Error('Set MASQUE_AUTHORITY and supply a grant or MASQUE_VPC');
const ca = process.env.MASQUE_CA_FILE;
const rootCAs = ca ? await readFile(ca) : undefined;

const source = GrantSource.file(grant);
let client: Client;
try {
  client = new Client({ authority, vpc, endpoint, serverName, rootCAs }, source);
} finally {
  source.close();
}

let tun: Device | undefined;
try {
  tun = Device.tun();
  const ifname = tun.name;
  if (!ifname) throw new Error('The TUN device has no interface name');
  const signal = AbortSignal.timeout(60_000);
  client.start(tun);
  try {
    for await (const event of client.events({ signal })) {
      if (isForwarding(event.state) && event.network) await event.network.apply(ifname);
    }
  } finally {
    client.stop();
  }
  await client.wait();
} finally {
  try {
    await client.close();
  } finally {
    tun?.close();
  }
}
```

`client.run(device, { signal })` combines start and wait. It stops the run on abort and rejects with `signal.reason`. The `events({ signal })` iterator ends on abort, leaving run shutdown to the caller as shown above. On Node.js 24 and later, `await using` for a client and `using` for a device also provide scoped cleanup.

For complete programs and flags, see the [examples guide](https://github.com/datum-cloud/connect-node/blob/main/examples/README.md).

### The contract in TypeScript

| Contract             | TypeScript                                                                                                                                                                                                                                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client               | `new Client(config, credential)`: `start`, `stop`, `wait`, `run`, `networkChanged`, `close`, `ref`, `unref`                                                                                                                                                                                                    |
| States               | `State`, string values that are the contract's names: `'down'`, `'connecting'`, `'up'`, `'fallback'`, `'revoked'`, `'replaced'`, `'incompatible'`; `isTerminal(state)` and `isForwarding(state)`                                                                                                               |
| Events               | `Event` with `state`, `network`, `path` and `error`, from `client.on('event', handler)` or `for await (const e of client.events())`                                                                                                                                                                            |
| Snapshots            | `client.state`, `client.network`, `client.stats`                                                                                                                                                                                                                                                               |
| Network, Path, Stats | Frozen objects; `Prefix` for prefixes, strings for addresses; `network.apply(ifname)` configures an interface                                                                                                                                                                                                  |
| Configuration        | `Config`: `authority`, `vpc`, `endpoint`, `serverName`, `rootCAs`, `http`, `h3Retry`, `dialTimeout`, `backoff`, durations in milliseconds                                                                                                                                                                      |
| Credential           | `new Credential(token)`: `equals` compares tokens in constant time; `String`, `JSON.stringify` and `util.inspect` hide the token                                                                                                                                                                               |
| Credential sources   | `StaticSource`, `FileSource`, `EnvSource`, `GrantSource.file`, `GrantSource.env`, `CallbackSource`; `grantVpc(path)` reads a grant's VPC                                                                                                                                                                       |
| Devices              | `Device.tun({ name, mtu })`, `Device.fromFd(fd)`, `new PacketDevice(onPacket, { queue })` with `send(packet)`                                                                                                                                                                                                  |
| Errors               | One class per kind, all `ConnectError`: `CredentialRefusedError`, `RevokedError`, `ReplacedError`, `IncompatibleContractError` (with `supportedVersions`), `NetworkChangedError`, `NoAssignmentError`, `ProviderStatusError` (with `httpStatus`), `InvalidConfigError`; `error.kind` gives the contract's name |
| Logging              | `setLogger(logger, level)` forwards the library's records to `console` or any logger; they never contain credentials                                                                                                                                                                                           |
| Contract version     | `contractVersion()`, the version the client sends with every request; `sdkVersion()` is the library's build                                                                                                                                                                                                    |

The client never changes the host. To apply a network to an interface, which the contract leaves optional, call `network.apply(ifname)` on a network the client reported: it sets the interface's MTU, address and routes, and removes what an earlier network added. It needs `CAP_NET_ADMIN` on Linux and rejects with `UnsupportedError` on other platforms.

### The main thread and callbacks

The library runs on its own threads. koffi hands each of its callbacks (events, packets, credential requests, logs) to the main thread, and the library thread waits until it returns. So:

- Event listeners, a `PacketDevice`'s `onPacket` and a logger run on the main thread. They must return quickly. A blocked main thread delays the tunnel's traffic; it doesn't break it.
- Calls that wait for the library run on libuv's thread pool and return promises: `close()`, `grantVpc()`, `network.apply()`, `setLogger()` and `disableLogging()`. Everything else returns at once.
- A `CallbackSource` function may return a promise and take as long as it needs. Throwing, rejecting or returning nothing is a source failure the client retries with backoff. Its error stays in the application; the package warns with its class name only.
- Each `events()` iterator has its own queue, 16 events by default. A reader that falls behind loses the oldest events, never the newest, and `missed` counts them.
- A started client keeps the process alive until its run ends; `client.unref()` lets the process exit while it runs.
- A device belongs to the caller. A client never closes it; close it after the clients using it have stopped. A source can be closed as soon as the clients are created.
- Close every client. A client that is dropped without `close()` keeps its resources until the process exits.

## Development

Run `task` from this directory. `task --list` shows every task. The tests need connect-rust next to this checkout, or `CONNECT_RUST` pointing at one; `task lib` builds the library and the test provider there.

| Task                  | Does                                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| `task ci`             | Biome, the type checker, the tests, and the build                                                   |
| `task test`           | The tests, against `libdatum_connect` and connect-rust's `testprovider`                             |
| `task lint`           | Biome and `tsc`                                                                                     |
| `task build`          | Compiles `src/` to `dist/`                                                                          |
| `task pack`           | Packs the package and this platform's library package into `dist-pack/`                             |
| `task test:pack`      | Installs the staged packages in a clean project and exchanges a packet with the test provider       |
| `task example:probe`  | The probe example, with settings from `.env`                                                        |
| `task example:tunnel` | The tunnel example as root, with settings from `.env`; a command after `--` runs through the tunnel |

The sources run as they are, through Node.js type stripping: the `datum-connect-source` export condition points the package at `src/`, so tests and examples import `@datum-cloud/connect` exactly as an application does. `DATUM_CONNECT_LIBRARY`, `DATUM_CONNECT_TESTPROVIDER` and `DATUM_CONNECT_HEADER` override the files the tests use. The development tests use these inputs to cover the native binding. CI requires the provider and header, and requires Linux namespace coverage on designated runners.

The tests are named by the contract scenarios they exercise through the binding, such as `CORE-19: a network change reconnects`. Scenarios that need additional provider controls, such as a refused contract version (MASQUE-25), are covered by connect-rust's suite. The local header checks compare the ABI declarations with `datum_connect.h`, including function and callback types, status values, and the list of functions that wait. [Architecture notes](https://github.com/datum-cloud/connect-node/blob/main/docs/architecture.md)

## License

Apache-2.0. See [LICENSE](LICENSE). Each platform tarball includes `libdatum_connect` and the matching connect-rust `NOTICE` with the bundled third-party license notices.
