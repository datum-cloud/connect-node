# connect-node architecture

`connect-node` is the Datum Connect SDK for Node.js. It lets a Node.js application outside Datum's platform join a Galactic VPC (gVPC) through a MASQUE CONNECT-IP tunnel. It is a binding to `libdatum_connect`, the C library built from [connect-rust](https://github.com/datum-cloud/connect-rust). The library does the work: states, reconnects, credential refetches, MASQUE, and packet rules. This package turns it into JavaScript objects, error classes, promises, async iterators, and log records.

Its behavior is defined by the [SDK contract](https://github.com/datum-cloud/enhancements/blob/main/enhancements/networking/connectors/sdks/contract.md), version 0.2, and the [Datum Connect SDK enhancement](https://github.com/datum-cloud/enhancements/blob/main/enhancements/networking/connectors/sdks/README.md). The contract is normative. This document covers how the package carries the library's behavior into Node.js without changing it, and the Node.js-specific hazards that come with doing so.

**Status:** pre-release version 0.1.0. Development CI builds connect-rust at `00e1c05` against C ABI version 2. See the [README](../README.md) for evaluation and the [release requirements](#loading-and-distributing-the-library) for publication.

## Contents

- [Scope](#scope)
- [Decisions](#decisions)
- [Repository layout](#repository-layout)
- [The JavaScript API](#the-javascript-api)
- [Threads and the event loop](#threads-and-the-event-loop)
- [The FFI layer](#the-ffi-layer)
- [Loading and distributing the library](#loading-and-distributing-the-library)
- [Testing](#testing)
- [Build, platforms and CI](#build-platforms-and-ci)
- [Security](#security)
- [Alternatives considered](#alternatives-considered)
- [Changes asked of connect-rust](#changes-asked-of-connect-rust)
- [Open questions](#open-questions)
- [Delivery plan](#delivery-plan)

## Scope

In scope, all from contract version 0.2, as far as the C library exposes it (C ABI version 2):

| Contract part                                   | Where it lives                                       |
| ----------------------------------------------- | ---------------------------------------------------- |
| Object model, errors, states, events, snapshots | `src/client.ts`, `src/model.ts`, `src/errors.ts`     |
| Configuration                                   | `src/model.ts` (`Config`)                            |
| Credentials, sources, grants                    | `src/credential.ts`                                  |
| Devices: TUN, file descriptor, packet I/O       | `src/device.ts`                                      |
| Applying the network (optional, Linux)          | `src/model.ts` (`Network.apply()`)                   |
| Logging                                         | `src/log.ts`                                         |
| Contract and SDK versions                       | `src/index.ts` (`contractVersion()`, `sdkVersion()`) |

The client never changes the host. `network.apply(ifname)` wraps `datum_connect_network_apply`, which sets the MTU, address and routes on Linux with `CAP_NET_ADMIN`, and fails with `UnsupportedError` everywhere else before changing anything. The application calls it.

Out of scope:

- **Userspace mode.** Not yet in the contract (its open question 2). It matters most for Node.js, whose typical user is a server that can't create an interface. See [Open questions](#open-questions) for the shape it should take here.
- **Browsers, Deno and Bun.** Browsers can't send raw IP packets. Deno and Bun have their own FFI. The FFI layer is isolated so that a backend for either can be added later, but neither is tested or supported.
- **Reimplementing behavior.** The package adds no reconnect, backoff, credential or packet logic of its own. When the package and the contract disagree, the fix belongs in connect-rust.

## Decisions

| Decision             | Choice                                                                               | Why                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Binding technology   | [koffi](https://koffi.dev) over the C ABI                                            | Packaged consumers use a prebuilt library and Koffi addon. Development CI uses Rust to build the pinned library and test provider. connect-rust's `smoke.mjs` already drives the full lifecycle through it. See [Alternatives](#alternatives-considered) |
| Language             | TypeScript, compiled to ESM with `.d.ts`                                             | Types are the API documentation for most Node.js users                                                                                                                                                                                                   |
| Module format        | ESM only                                                                             | Node.js 22.12 and later `require()` ESM, so CommonJS callers still work                                                                                                                                                                                  |
| Node.js versions     | 22.12+ for compiled consumers; 22.18+ for development                                | Node.js 22.18 enables type stripping by default. The package defines disposal methods on supported Node versions. The tests and examples close resources explicitly for compatibility with Node.js 22.                                                   |
| Sources              | TypeScript that Node.js runs as it is, through type stripping                        | Tests and examples import `@datum-cloud/connect` by name; the `datum-connect-source` export condition resolves it to `src/` in this repository, and `dist/` everywhere else. So the code uses only erasable syntax: no enums and no parameter properties |
| Package name         | `@datum-cloud/connect`; platform packages `@datum-cloud/connect-<os>-<cpu>[-<libc>]` | Scoped to the organization; the platform split follows the esbuild and koffi pattern                                                                                                                                                                     |
| Units                | Milliseconds for durations, strings for addresses and prefixes                       | Node.js convention (`setTimeout`, `net`). The library formats addresses, so the package has no IPv6 code of its own                                                                                                                                      |
| Runtime dependencies | koffi only, pinned to an exact version                                               | It is the one piece of native code users run besides the library                                                                                                                                                                                         |
| License              | Apache-2.0                                                                           | Same as the library                                                                                                                                                                                                                                      |

## Repository layout

```
connect-node/
├── package.json            @datum-cloud/connect: exports (with the source condition), engines, koffi
├── tsconfig.json           strict, NodeNext, erasable syntax only; type-checks src, test, examples, and scripts
├── tsconfig.build.json     compiles src/ to dist/ with declarations, rewriting .ts imports
├── biome.json              format and lint
├── Taskfile.yaml           task ci, test, lint, build, lib, pack, example:*
├── src/
│   ├── index.ts            public exports, contractVersion(), sdkVersion(), init()
│   ├── client.ts           Client: lifecycle, run-end poll, events, snapshots, close; EventStream type
│   ├── model.ts            Config, State, Event, Network (with apply()), Path, Stats, Prefix
│   ├── credential.ts       Credential and sources; grantVpc()
│   ├── device.ts           Device (tun(), fromFd()), PacketDevice
│   ├── errors.ts           ConnectError and one class per kind; status → class
│   ├── log.ts              setLogger(), disableLogging()
│   └── ffi/
│       ├── load.ts         find and load the library, check the ABI version
│       ├── lib.ts          koffi declarations of every function in datum_connect.h; call() and offMain()
│       ├── handle.ts       Handle: one owned pointer and its callbacks, freed once
│       └── strings.ts      UTF-8 in with length, copy-out with BUFFER_TOO_SMALL retry, status → error
├── test/
│   ├── helpers.ts          starts connect-rust's testprovider and speaks its control protocol; recorders
│   ├── local.test.ts       no provider: config, credentials, errors, devices, header drift
│   ├── provider.test.ts    contract scenarios through the binding
│   ├── runtime.test.ts     Node.js-specific hazards, each in a process of its own (fixtures/runtime.ts)
│   ├── examples.test.ts    the examples as a user runs them; the tunnel in unshare -Urn
│   └── netns-tunnel.ts     the provider and the tunnel example inside one network namespace
├── examples/
│   ├── common.ts           the flags both share
│   ├── icmpv6.ts           packet encoding and reply validation for the probe
│   ├── probe.ts            pings a gVPC address over a packet device, without privileges
│   ├── routes.ts           checks the probe's target against the assigned routes
│   └── tunnel.ts           runs on a TUN interface and applies each network with Network.apply() (Linux)
├── scripts/pack.ts         packs the main package and this platform's library package
└── docs/architecture.md    this document
```

## The JavaScript API

The names follow the contract's object model in JavaScript spelling, and match connect-python's where the languages allow.

The [Linux quickstart](../README.md#join-a-vpc-on-linux) shows client construction, serialized network application, cancellation, and shutdown. The [probe](../examples/probe.ts) uses a packet device without configuring an interface.

### The contract in JavaScript

| Contract             | JavaScript                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client               | `new Client(config, credential)`: `start(device)`, `stop()`, `wait({ signal })`, `run(device, { signal })`, `networkChanged()`, `close()`, `[Symbol.asyncDispose]`, `ref()`, `unref()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| States               | `type State = 'down' \| 'connecting' \| 'up' \| 'fallback' \| 'revoked' \| 'replaced' \| 'incompatible'`, the contract's names, plus a frozen `State` object (`State.Up === 'up'`) and `isTerminal(state)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Events               | `Event { state, network?, path?, error? }`, from `client.on('event', fn)` or `for await (const e of client.events({ signal }))`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Snapshots            | `client.state`, `client.network` (`undefined` unless `up` or `fallback`), `client.stats`; synchronous getters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Network              | `{ prefix: Prefix, address: string, routes: Prefix[], mtu: number }`, frozen; `Prefix` is `{ address, length }` with `toString()` giving `"2001:db8:1::/96"`. It also holds the library's network handle, privately, so `apply` can pass it back. A `FinalizationRegistry` frees that handle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Applying the network | `await network.apply(ifname)`: Linux with `CAP_NET_ADMIN`; `DeviceError` without the privilege or for an unknown interface, `InvalidArgumentError` for a malformed name, `UnsupportedError` elsewhere                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Path                 | `{ transport: 'h3' \| 'h2', fallback: boolean }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Stats                | `{ packetsOut, bytesOut, packetsIn, bytesIn, reconnects, dropped, path }`; counters are `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Configuration        | `Config { authority, vpc, endpoint?, serverName?, rootCAs?, http?: 'auto' \| 'h3' \| 'h2', h3Retry?: number \| null, dialTimeout?, backoff?: { initial, max } }`, durations in milliseconds, `h3Retry` of `null` or 0 never moves back                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Credential           | `Credential(token)`: `equals()` compares tokens; `toString()`, `toJSON()` and `util.inspect` print `[redacted]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Credential sources   | `StaticSource`, `FileSource`, `EnvSource`, `GrantSource.file()`, `GrantSource.env()`, `CallbackSource(fn)`; `await grantVpc(path)` reads a grant's VPC                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Devices              | `Device.tun({ name?, mtu? })`, `Device.fromFd(fd)`, `new PacketDevice(onPacket, { queue })` with `send(packet)`; all `close()` and `[Symbol.dispose]`. Closing a device a run still uses frees it when the run ends. A device serves one run at a time: starting a second client on it throws `AlreadyRunningError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Errors               | `ConnectError extends Error`, with `kind` (the contract's name, such as `'Revoked'`), `status` (the library's number), `code` (its name, such as `'DATUM_CONNECT_ERR_REVOKED'`) and `terminal`. One subclass per kind: `CredentialRefusedError`, `RevokedError`, `ReplacedError`, `IncompatibleContractError` (`supportedVersions: string[]`), `NetworkChangedError`, `NoAssignmentError`, `ProviderStatusError` (`httpStatus`), `InvalidConfigError`. Binding-level: `DeviceError`, `UnsupportedError`, `AlreadyRunningError`, `NotRunningError`, `QueueFullError`, `InvalidArgumentError`, `InCallbackError`, `LibraryError` (loading), `InternalError`. `DATUM_CONNECT_ERR_STOPPED` maps to `NotRunningError`, `DATUM_CONNECT_ERR_NULL` and `_UTF8` to `InvalidArgumentError`, and `DATUM_CONNECT_ERR_PANIC` and unknown statuses to `InternalError`; the last two mean a bug in the package or the library |
| Logging              | `await setLogger(logger, level)` takes any object with `error`, `warn`, `info`, `debug` methods (`console`, pino, winston) and an optional `trace`; `await disableLogging()`. Records never contain credentials                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Contract version     | `contractVersion()`, the version every request carries; `sdkVersion()` is the library's build                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Choices that differ from a literal port of the C API:

- **`run` takes an `AbortSignal`.** Aborting stops the client, waits for the run to end, and rejects with the signal's reason, as `fetch` and `stream.pipeline` do. Stopping with `stop()` resolves.
- **`close()` is async.** Freeing a client waits for its run to end. On the main thread that wait can deadlock (see [Threads and the event loop](#threads-and-the-event-loop)), so the package never offers a synchronous `close`. `await using` covers scoped use.
- **Events are pushed, not polled.** The library's event callback feeds both `on('event')` and each `events()` iterator. It runs on a delivery thread of its own, one call at a time, so the order holds. `datum_connect_client_next_event` isn't used, because polling it from the main thread would either block or spin. connect-rust's smoke test polls it, which suits a test but not a library.
- **Functions that wait are async.** `grantVpc` and `network.apply` wait for the library's runtime, and `setLogger` and `disableLogging` wait for log callbacks in progress. Each runs through koffi's `.async`, so each returns a promise.
- **`events()` keeps the contract's rule in JavaScript too.** Each iterator has its own bounded queue (16 events by default, `events({ capacity })` to change it). When a consumer falls behind, the oldest event is dropped, never the newest, and `iterator.missed` counts them. An iterator ends after a terminal event, on abort, on return, or when the run finishes. Completion disposes its abort listener. An iterator made before the first `start` waits for it. `EventStream` is exported as a type for the returned iterator.
- **`Client` is an `EventEmitter` with one event name, `'event'`.** It never emits `'error'`, so a client without listeners can't throw an unhandled `'error'` event. Errors reach the caller through `event.error` and the `run`/`wait` rejection.
- **`ref()` and `unref()`, as on `net.Server`.** A started client keeps the process alive until its run ends. `unref()` lets the process exit while it runs.

### Credential callbacks

```ts
const source = new CallbackSource(async () => {
  const res = await fetch('https://grants.example.net/token', { headers: { authorization: `Bearer ${sa}` } });
  return (await res.json()).credential; // a string, a Credential, or undefined
});
```

The function may return a value or a promise. It runs on the main thread, so it must not block. Returning `undefined` or an empty token, throwing, or rejecting is a source failure, which the client retries with backoff (CORE-14, CORE-15). The package answers every request exactly once, on every path, so no request leaks. The library reports every source failure with one fixed message and ignores the one `datum_connect_credential_request_fail` is given, so a token in an exception's text can't reach its logs or events. The package keeps the same rule. It passes nothing to `datum_connect_credential_request_fail`. It reports a failure through `process.emitWarning` with the error's class name only, such as `TypeError`, and never with the message. The application has the error in its own function if it needs more.

## Threads and the event loop

This section holds the design's main risk. The library runs on its own threads: a Tokio runtime with two workers by default, one delivery thread per client with an event callback, and whatever thread logs. JavaScript runs on one thread. koffi bridges the two this way: when a library thread calls a registered JavaScript callback, koffi queues the call onto the main thread and **parks the library thread until the main thread has run it**. A library call made on the main thread that logs calls the log callback directly, on the same thread.

So every callback that crosses into JavaScript holds a library thread hostage to the event loop:

| Callback                                                 | Library thread                                                 | Effect while the event loop is busy                                                                                                                          |
| -------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Event (`datum_connect_client_set_event_callback`)        | The client's own delivery thread, one call at a time           | That subscriber falls behind. The library drops the oldest events, as the contract requires. The client itself is not held up                                |
| Packet out (`datum_connect_device_packets_new`)          | A Tokio worker, inside the tunnel's receive path               | That worker stalls for each packet. Throughput into the application is bounded by event-loop latency, and the worker is unavailable to the runtime meanwhile |
| Credential request (`datum_connect_credential_callback`) | A Tokio worker                                                 | Stalls until the main thread starts the function, not until it resolves; the answer comes later from any thread                                              |
| Log (`datum_connect_set_log_callback`)                   | Whichever thread logged, often a Tokio worker, several at once | Every record stalls its thread. At `debug` or `trace` this throttles the whole client                                                                        |

The library's header now states the rule this leads to: a runtime that runs every callback on one thread must make every call that waits from another thread. Two kinds of call wait:

- **Calls that wait for a callback in progress to return:** `datum_connect_client_free`, `datum_connect_client_set_event_callback` and `datum_connect_set_log_callback`. On the main thread they deadlock against a library thread parked in koffi's relay.
- **Calls that wait for the library's runtime:** `datum_connect_client_wait` and `datum_connect_client_next_event` with a timeout other than 0, `datum_connect_grant_file_vpc` and `datum_connect_network_apply`. These deadlock too. With two workers, both can be parked on packet or log callbacks waiting for the main thread, while the main thread waits for a worker.

This gives three rules, which the package enforces rather than documents:

1. **The main thread never makes a call that waits.** `datum_connect_client_wait` is only called with a timeout of 0, which never waits. Every other call in the two lists runs through koffi's `.async` on a libuv worker, and its JavaScript function is async. `src/ffi/lib.ts` lists those functions in `OFF_MAIN`: its synchronous `call()` refuses them, and only `offMain()` runs them. A test fails when the header's list of functions that wait differs from `OFF_MAIN` plus the two zero-timeout calls. The one exception is installing a new client's first event callback, which has no call in progress to wait for, so it runs on the main thread inside the constructor. connect-rust's `smoke.mjs` follows the same rule.
2. **Knowing when a run ends without blocking.** While a client runs, the package polls `datum_connect_client_wait(client, 0, …)` on a timer: every 500 ms normally, every 20 ms after `stop()` or a terminal event. The timer is also the handle that keeps the process alive (`ref()`/`unref()` act on it), because koffi's relay doesn't hold the event loop open. No libuv worker is held for the length of a run. A run can also end with `InvalidConfigError` when a configuration turns out unusable at connect time, and `run` rejects with it. When the poll sees the run end, the package waits up to 1 s for the matching final event. The event carries details such as the provider’s supported contract versions. Before `wait()` settles and permits an immediate restart, the SDK ends the previous run’s streams.
3. **Logging defaults to `warn`.** `setLogger` takes a level, and the README states the cost of `debug` and `trace`. [Changes asked of connect-rust](#changes-asked-of-connect-rust) removes this limit.

Closing a client:

```
close()
  stop()                                       never waits
  await run end                                the poll timer, 20 ms slices
  await datum_connect_client_free.async(c)     on a libuv worker; waits for an event callback in
                                               progress, which the free main thread can run
  koffi.unregister(event callback)             the library guarantees it is not called again
  release the credential source                freed now if the caller closed it already
```

A device keeps the runs that use it. `close()` on a device in use marks it closed at once, so `send` throws, and frees it when the last run ends. A credential source counts the clients created from it the same way. Closing it prevents new clients from acquiring it, while existing clients keep their reference.

The library's guarantees make the order simple. Once `datum_connect_client_free` has returned, the client's event callback is not called again, and neither is the device's packet callback for that run. Once `datum_connect_client_wait` has reported the end of a run, that run calls the packet callback no more. So a `PacketDevice` unregisters its callback when it is closed and every client started on it has ended or been freed. A credential callback is unregistered when the source and every client created from it are freed. koffi allows 8192 registered callbacks per process, so unregistering is required, not just tidy.

Other rules:

- **Garbage collection.** A started client is held in a module-level set until its run ends, so it can't be collected mid-run. A `FinalizationRegistry` frees credential sources, devices and networks that were dropped without `close()`, and unregisters their callbacks. Those frees never wait. An in-flight `Network.apply()` keeps its native network allocation alive until the worker finishes. The finalizer never frees a client, because a client's free waits: a client dropped without `close()` keeps its resources until the process exits, and the README says to close every client.
- **Process exit.** The process exits with a running client when nothing else holds it, after `unref()`, and koffi's relay drops the library's late calls. The runtime tests check that such a process exits with status 0.
- **Worker threads.** The library's runtime and logger are per process, not per JavaScript thread. The package supports one JavaScript thread per process using it: the main thread or one `worker_threads` worker. Using it from several is unsupported and untested, and the README says so. A second `setLogger` from another thread fails with `UnsupportedError`, as the library already does.
- **Callbacks don't throw into the library.** Every registered function catches. A throwing `onPacket` or event listener is reported through `process.emitWarning`, so it isn't lost, and the packet or event is dropped. A rejecting credential function becomes `datum_connect_credential_request_fail`.
- **Forking.** `child_process.fork` starts a fresh process, which is safe. The library's note about `fork()` doesn't apply to Node.js.

## The FFI layer

The FFI declarations and calls live in `src/ffi/`. The SDK's client, device, credential, and logging modules manage the callbacks that bridge native data into JavaScript.

- **Declarations.** `lib.ts` declares the functions in `datum_connect.h` and binds symbols on first use. Each SDK copy registers opaque types and callback signatures under unique Koffi names so multiple copies can import with a shared dependency. Header tests compare function and callback types, struct fields, status values, and the set of calls that wait.
- **ABI check.** `load.ts` calls `datum_connect_abi_version()` right after loading and tries the next candidate unless it is `2`. When no candidate passes, the `LibraryError` names each candidate's ABI version and the one the package needs.
- **Runtime options.** `init({ workerThreads })` wraps `datum_connect_init`, which only works before the library's first use. It sets `size` to `koffi.sizeof` of the struct first. More workers make it less likely that packet and log callbacks park every runtime thread at once. Packet throughput remains bounded by callback delivery.
- **Handles.** `Handle` owns one pointer, its free function and the callbacks registered for it. Its `ptr` getter throws `NotRunningError` once it is closed. `close()` marks it closed at once, so no later call can reach the pointer, then frees it exactly once and unregisters its callbacks. A client's handle is freed by `close()` itself, through `offMain`. JavaScript is single-threaded, so no lock is needed on this side.
- **Strings in.** `Buffer.from(s, 'utf8')` with its byte length, never a NUL-terminated `const char *` conversion, so strings with embedded NULs and non-ASCII text pass intact.
- **Strings out.** `copyString(fn, ...args)` calls with a 256-byte buffer, and on `DATUM_CONNECT_ERR_BUFFER_TOO_SMALL` retries once with the size the library asked for. The library writes a truncated, NUL-terminated string even then, so the first NUL always ends the text.
- **Errors.** `check(status)` reads `datum_connect_last_error_message` on the same synchronous turn, so another call can't overwrite the thread-local message first, and throws the class for the status. An `offMain` call fails on a libuv worker, whose thread-local message the main thread can't read. For the calls whose message matters, `grantVpc` and `network.apply`, the error carries the status and a fixed message per status. The frees report their status name alone.
- **Events.** An event pointer is valid only during the callback. The internal `readEvent(ptr)` copies event values before returning, and `takeNetwork` captures the native network snapshot and its ownership.
- **Packets.** `onPacket` gets a `Buffer` copied out of the library's memory with `koffi.decode`. It belongs to the application. `send(packet)` accepts any `Uint8Array` and passes it without copying. The library copies it before returning.
- **Stats.** `datum_connect_stats` is a koffi struct that starts with `size`, which the package sets to `koffi.sizeof(Stats)` before each call, as the library requires. The library writes every field ABI version 2 defines, and the loader accepts only that ABI. koffi returns a 64-bit counter as a `BigInt` when it needs one. The package converts each with `Number()`, so the type stays `number`; a client won't reach 2^53. `dropped` counts both outbound packets the packet rules refused and inbound packets the device didn't take.

## Loading and distributing the library

The package finds `libdatum_connect` in this order:

1. the path in `DATUM_CONNECT_LIBRARY`;
2. the platform package for this process, resolved with `createRequire(import.meta.url).resolve('@datum-cloud/connect-<platform>/package.json')`, at `lib/<file name>`;
3. the system library path: `koffi.load` with the platform's file name (`libdatum_connect.so.2`, `libdatum_connect.dylib`, `datum_connect.dll`), which the dynamic loader searches for. On Linux the name carries the ABI version, as the library's SONAME does, so the package never loads a library with another ABI.

When no candidate loads, the `LibraryError` names each candidate it tried and lists all three ways to supply the library. npm skips a missing optional dependency without a warning, so this error is the first sign that the platform package wasn't installed.

Platform packages follow the esbuild and koffi pattern. Each contains the shared library, the license and connect-rust's `NOTICE`, and declares `os`, `cpu` and, on Linux, `libc`, so npm installs only the matching one from the main package's `optionalDependencies`. The initial release targets are:

| Package                                | Library                                                     |
| -------------------------------------- | ----------------------------------------------------------- |
| `@datum-cloud/connect-linux-x64-gnu`   | `libdatum_connect.so.2`, Linux x86_64, glibc 2.35 or later  |
| `@datum-cloud/connect-linux-arm64-gnu` | `libdatum_connect.so.2`, Linux aarch64, glibc 2.35 or later |
| `@datum-cloud/connect-darwin-arm64`    | `libdatum_connect.dylib`, macOS arm64                       |
| `@datum-cloud/connect-win32-x64`       | `datum_connect.dll`, Windows x86_64                         |

A Linux release archive holds the library as `lib/libdatum_connect.so.2`, with `lib/libdatum_connect.so` as a symlink to it. npm tarballs don't keep symlinks reliably, so a Linux platform package ships only the real file, under its SONAME, and the loader opens it by that name. The initial glibc floor is targeted at 2.35. Release validation must show that the packaged binaries load on this floor. The loader includes the minimum in diagnostics on older glibc systems.

Alpine (musl), Intel macOS, Windows on arm64 and FreeBSD are outside the initial package matrix. On those platforms the package throws `LibraryError`, naming `DATUM_CONNECT_LIBRARY` and the system library path as the ways out. Android and iOS are out of scope: Node.js isn't how apps reach a VPN framework there.

The [release preparation workflow](../.github/workflows/release.yaml) takes a connect-rust release tag and its expected commit. It verifies the upstream asset checksums and provenance, assembles one SDK tarball and a native tarball for each target, and checks the packages on their target runners. The check also installs the SDK tarball alone and confirms that the first call raises that `LibraryError`. Then it installs the tarballs together in a clean project and, with the test provider built from the tag's commit, exchanges a packet through the packaged library and shuts the client down. The SDK manifest pins each optional platform dependency to its own exact version. `sdkVersion()` reports the native library's version, and `package.json` reports the Node.js package version.

Publish the platform packages before the matching SDK package. The first publication requires upstream release assets, npm scope access, and a confirmed registry-only install with optional dependencies enabled. `task pack` provides an evaluation path using the pinned source build. It stages and packs the SDK and local platform package with the native license notices.

Electron compatibility requires testing, including native module and library resolution outside an `asar` archive.

## Testing

The C library exercises the contract with connect-rust's conformance suite. This package checks representative binding behavior against connect-rust's `testprovider` binary using `node:test`. Tests are named by the scenarios they exercise, such as `CORE-19 a network change reconnects at once`.

| Group                | Scenarios through the binding                                                                                                                                                                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local, no provider   | CORE-01, MASQUE-01, CRED-01, CRED-03, CRED-05, CRED-06; error class for every status; ABI check; header drift                                                                                                                                                                                               |
| Lifecycle            | CORE-02, CORE-03, CORE-11, CORE-13, CORE-16 to CORE-19, CORE-21, CORE-25                                                                                                                                                                                                                                    |
| Credentials          | CORE-07 to CORE-10, CORE-14, CORE-15, CRED-02, CRED-04, with sync and async `CallbackSource`                                                                                                                                                                                                                |
| MASQUE               | MASQUE-02, MASQUE-03, MASQUE-04, MASQUE-05, MASQUE-13, MASQUE-17, MASQUE-19 to MASQUE-22                                                                                                                                                                                                                    |
| Devices              | DEV-01 to DEV-03 with a packet device; a second client on a device in use throws `AlreadyRunningError`; `Device.tun()` without privileges throws `DeviceError`                                                                                                                                              |
| Applying the network | A malformed interface name is refused before the system is touched. The tunnel example's tests, in `unshare -Urn` on Linux, create a real TUN interface, apply the network, check its address, routes and MTU with `ip`, and send a UDP datagram through the tunnel and back                                |
| Examples             | `probe` on both transports, on one, and with the grant in the environment; a probe target outside the assigned routes exits 2 before sending; bad flags and configuration exit 2 in both examples; `tunnel` without privileges exits 1, and exits with its command's status, or 127 for a command not found |
| Logging              | Records arrive at the requested level, and none contains the provider's token, a rotated token, or `Bearer `. After `await disableLogging()` the logger is not called again                                                                                                                                 |

Scenarios that need provider controls the `testprovider` binary doesn't expose (MASQUE-25, refused contract versions) or timings it can't shorten (CORE-05, CORE-06) are covered by connect-rust's suite only. The README lists them.

`runtime.test.ts` covers what only Node.js can get wrong. Each scenario runs in a process of its own, from `test/fixtures/runtime.ts`, with a hard timeout, so a deadlock fails the test instead of hanging CI:

- **Busy event loop.** Block the main thread for 300 ms five times while packets flow and the library logs at `trace`. Every echo still arrives, and the client closes.
- **Waiting calls under load.** With `init({ workerThreads: 1 })` and logging at `trace`, `grantVpc`, `network.apply`, `setLogger` and `close` all resolve while the tunnel is up. A version of the package that made one of them synchronously on the main thread would hang here.
- **Close under load.** Five times, close a client while a timer floods packets and network changes and the library logs at `trace`. It resolves, and nothing deadlocks.
- **Leaks.** Creating and closing 9,000 clients and 9,000 packet devices, more than koffi's 8,192 registered callbacks, succeeds, so every callback is unregistered.
- **Process lifetime.** A started client keeps the process alive until its run ends, and an `unref()`ed one lets it exit, with status 0, while the client runs.
- **Packet exchange and shutdown.** A client comes up, sends one packet, gets the provider's echo with its addresses swapped, and closes with its device. The process then exits by itself with status 0. `scripts/test-pack.ts` runs the same scenario from a clean project that installs the packed tarballs, so the check also covers the packaged native library.

The provider tests cover restart on the same device (CORE-18, DEV-03), aborting `run` while up, closing a client while it is in use, and `events()` before the first start.

Not covered yet: a busy loop while the provider drops the session, with `missed` counting dropped events (CORE-23, CORE-24 through the binding); aborting during a backoff wait or a credential fetch; `process.exit()` in a loop with a running client; and memory growth over many clients.

## Build, platforms and CI

| Task                  | Does                                                                                                        |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `task ci`             | Biome, `tsc`, the tests (with the header drift check), and the build                                        |
| `task test`           | The tests, against `libdatum_connect` and `testprovider`                                                    |
| `task lib`            | Builds the library and the test provider in connect-rust (`CONNECT_RUST`, by default next to this checkout) |
| `task build`          | Compiles `src/` to `dist/`                                                                                  |
| `task pack`           | The main package and this platform's package, as tarballs in `dist-pack/`                                   |
| `task example:probe`  | The probe example, with settings from `.env`                                                                |
| `task example:tunnel` | The tunnel example as root, with settings from `.env`                                                       |

[Development CI](../.github/workflows/ci.yaml) builds the pinned connect-rust commit. It exercises Linux x64, Linux arm64, macOS arm64, and Windows x64 with Node.js 22, 24, and 26 represented in the matrix. Linux tunnel coverage uses a user and network namespace. The artifact checks use clean projects to exercise the packaged entry point, declarations, and native loader. The exact compiled runtime floor also has a tarball smoke check. Development artifacts contain a debug build of the native library.

## Security

- **Credentials.** `Credential` hides its token from `toString`, `toJSON` and `util.inspect`. Tokens go to the library as UTF-8 bytes and aren't kept by the package after the call, except in the static source the caller built. The library guarantees that its log records hold no credentials, and the logging test checks that through the binding. The binding reports failed credential callbacks by error class.
- **Untrusted provider data** is parsed only in the library, which is fuzzed in connect-rust. The package copies typed values out of library structures. It parses nothing from the network.
- **Native code.** koffi and the library are the only native code. koffi is pinned to an exact version. Development builds use a pinned commit. Release preparation verifies the checksums and provenance of the upstream native assets. An explicit publication with npm provenance remains a release step.
- **Supply chain.** `npm ci` with a committed lockfile; `npm audit` in CI; Renovate through the organization's shared preset.
- **TLS.** The library always verifies the provider. The package offers no way around that.

## Alternatives considered

- **napi-rs, a native addon built from the `datum-connect` crate.** It is the best-performing option: Rust's `ThreadsafeFunction` can deliver events and packets without parking Tokio workers, and promises map to Rust futures. Against it: the addon has to be compiled per platform and Node-API version in this repository's CI with a Rust toolchain, the binding no longer shares the C ABI that the other languages use and test, and two independent paths from Rust into Node.js would need keeping in step. If packet throughput or log volume turns out to matter before the C library's changes below land, this is the fallback, and the JavaScript API above doesn't change.
- **A C++ addon (node-addon-api) over `libdatum_connect`.** It keeps the C ABI and could use Node-API threadsafe functions in non-blocking mode. But users would need a compiler, or this repository would have to prebuild addons, which gives the costs of napi-rs without its benefits.
- **The `ffi-napi` family.** It is unmaintained and breaks on current Node.js releases.
- **Node.js's built-in FFI.** Not stable in any LTS release.
- **Polling `datum_connect_client_next_event` instead of the event callback.** connect-rust's Node.js smoke test does this, with zero timeouts. It avoids one callback, but needs either a libuv worker blocked per client or a busy timer, and adds latency. The event callback is already on its own thread, so it costs the client nothing.
- **A pull reader on a libuv worker.** `datum_connect_client_next_event(client, -1, …)` through `.async` now ends with `DATUM_CONNECT_ERR_STOPPED` when the run ends, so a reader can't hang. But it holds one of libuv's four default workers for each running client, and those workers also serve `fs`, `dns` and `crypto`.
- **A synchronous `close()`, `setLogger()` or `grantVpc()`.** Familiar from Python. In Node.js each can deadlock, as explained above.

## Changes asked of connect-rust

These are additions that keep C ABI version 2. None blocks a first release. Each removes a limit described in [Threads and the event loop](#threads-and-the-event-loop). As of `00e1c05`, none has landed. connect-rust has meanwhile documented the koffi rules in its header and made the event callback's delivery serial and safe to replace, which this design now relies on.

1. **A pull packet device.** `datum_connect_device_packets_new_queue(size_t queue, datum_connect_device **out)` and `datum_connect_device_packets_recv(const datum_connect_device *, int64_t timeout_ms, uint8_t *buf, size_t len, size_t *out_len)`, or a batch form. The Rust SDK already has this (`Device::packets` with `PacketReceiver`). The binding would read packets through one `.async` call at a time on a libuv worker, and the Tokio workers would never wait on JavaScript. This is the change that lets a Node.js packet device carry real traffic. It also removes the deadlock path for `grantVpc` and `network.apply`, because packets would no longer park runtime workers.
2. **Logs delivered off the runtime.** Hand log records to one dedicated thread through a bounded queue that drops and counts when full, as events already work. A slow logger would then lose records instead of stalling the client, and replacing the logger would only ever wait for that one thread. This also helps Python.
3. **A `testprovider` control for contract versions.** A `contract_versions` command, so that bindings can test MASQUE-25 themselves.
4. **An error message for a failed asynchronous call.** The library keeps a failed call's message in its thread, and an `.async` call fails on a libuv worker that the main thread can't read. A variant that writes the message into a caller buffer, or a message on the status for `datum_connect_grant_file_vpc` and `datum_connect_network_apply`, would let `grantVpc` and `network.apply` say why they failed.

## Open questions

1. **Userspace mode** (contract open question 2). It is the main reason a Node.js service would use this SDK: reaching a database in the gVPC from a container that can't create an interface. When the contract defines it, the Node.js shape should fit the platform's own connection hooks: `client.connect({ host, port })` returning a `net.Socket`-compatible `Duplex`, a `createConnection` usable by `http.Agent`, and an `undici` `Dispatcher`, so `fetch`, database drivers and HTTP clients work unchanged.
2. **Which binding a session comes from.** `galactic-sdk-version` names the library build, so the provider can't tell a Node.js client from a Python or C one. If the provider needs to, the contract has to say how a binding identifies itself (for example a suffix such as `0.1.0 node/0.1.0`), and the C library has to accept it.
3. **Repository and package names.** The design assumes `datum-cloud/connect-node` and the `@datum-cloud` npm scope. Both need confirming before anything is published.

## Delivery plan

Version 0.1.0 delivers steps 1 to 6 of the original plan: scaffolding; the FFI layer and values with the header drift test; the client and packet device; callbacks; the Node.js hazards; and TUN, file descriptor, network, examples and README. What remains:

1. **The runtime tests not covered yet,** listed under [Testing](#testing).
2. **First release validation and publication.** Exercise release preparation against published upstream assets, validate the native baseline and registry install, and publish with npm provenance.

The connect-rust changes above are proposed in parallel. When the pull packet device lands, `PacketDevice` switches to it without changing its API.
