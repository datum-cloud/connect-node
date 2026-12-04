// Copyright 2026 Datum Cloud, Inc.
// SPDX-License-Identifier: Apache-2.0

// The koffi declarations of every function in datum_connect.h, in header
// order.
//
// koffi runs a callback from a library thread on the main thread, and parks
// the library thread until the main thread has run it. So the main thread
// must never make a call that waits: one that waits for a callback in
// progress, or for the library's runtime, whose threads may be parked on
// this one. Those calls are declared in OFF_MAIN and reachable only through
// `offMain`, which runs them on a libuv worker and returns a promise.

import { randomUUID } from 'node:crypto';
import koffi, { type LibraryHandle } from 'koffi';
import { loadLibrary } from './load.ts';

/** An opaque pointer from the library. */
export type Ptr = unknown;

// Koffi registers named types across all imports of the addon. Give each
// copy of the SDK its own names so versions with different ABIs can coexist.
const typeNamespace = `datum_connect_${randomUUID().replaceAll('-', '_')}`;
const types = new Map<string, string>();

function scopedType(name: string): string {
  const scoped = `${typeNamespace}_${name}`;
  types.set(name, scoped);
  return scoped;
}

function scopedSignature(signature: string): string {
  return signature.replace(/\bdatum_connect_\w+\b/g, (name) => types.get(name) ?? name);
}

// Opaque handles.
for (const name of [
  'datum_connect_client',
  'datum_connect_config',
  'datum_connect_credential_request',
  'datum_connect_credential_source',
  'datum_connect_device',
  'datum_connect_event',
  'datum_connect_network',
]) {
  koffi.opaque(scopedType(name));
}

/** `datum_connect_init_options`. */
export const InitOptions = koffi.struct(scopedType('datum_connect_init_options'), {
  size: 'size_t',
  worker_threads: 'uint32_t',
});

/** `datum_connect_stats`. */
export const Stats = koffi.struct(scopedType('datum_connect_stats'), {
  size: 'size_t',
  packets_out: 'uint64_t',
  bytes_out: 'uint64_t',
  packets_in: 'uint64_t',
  bytes_in: 'uint64_t',
  reconnects: 'uint64_t',
  dropped: 'uint64_t',
  transport: 'uint32_t',
  fallback: 'bool',
});

/** The size of `datum_connect_ip6_prefix`: 16 address bytes and a length. */
export const PREFIX_SIZE = 17;

// Callback types. Strings and packets come in as pointers with lengths.
export const CALLBACK_SIGNATURES = [
  'void datum_connect_event_fn(void *user_data, const datum_connect_event *event)',
  'void datum_connect_credential_fn(void *user_data, datum_connect_credential_request *request)',
  'void datum_connect_packet_fn(void *user_data, const uint8_t *packet, size_t len)',
  'void datum_connect_log_fn(void *user_data, uint32_t level, const uint8_t *target, size_t target_len, const uint8_t *message, size_t message_len)',
] as const;

function callback(signature: string): ReturnType<typeof koffi.proto> {
  scopedType(functionName(signature));
  return koffi.proto(scopedSignature(signature));
}

export const EventFn = callback(CALLBACK_SIGNATURES[0]);
export const CredentialFn = callback(CALLBACK_SIGNATURES[1]);
export const PacketFn = callback(CALLBACK_SIGNATURES[2]);
export const LogFn = callback(CALLBACK_SIGNATURES[3]);

// Strings in are `const uint8_t *` with a length, so a Buffer passes as
// is, NULs included. Strings and prefixes out go into Buffers.
export const SIGNATURES = [
  'int32_t datum_connect_init(const datum_connect_init_options *options)',
  'int32_t datum_connect_last_error_message(uint8_t *buf, size_t len, _Out_ size_t *needed)',
  'const char *datum_connect_status_name(int32_t status)',
  'const char *datum_connect_contract_version()',
  'const char *datum_connect_sdk_version()',
  'uint32_t datum_connect_abi_version()',
  'int32_t datum_connect_client_new(const datum_connect_config *config, const datum_connect_credential_source *credential, _Out_ datum_connect_client **out)',
  'int32_t datum_connect_client_start(const datum_connect_client *client, const datum_connect_device *device)',
  'int32_t datum_connect_client_stop(const datum_connect_client *client)',
  'int32_t datum_connect_client_wait(const datum_connect_client *client, int64_t timeout_ms, _Out_ int32_t *result)',
  'int32_t datum_connect_client_next_event(const datum_connect_client *client, int64_t timeout_ms, _Out_ datum_connect_event **out)',
  'int32_t datum_connect_client_events_missed(const datum_connect_client *client, _Out_ uint64_t *missed)',
  'int32_t datum_connect_client_set_event_callback(const datum_connect_client *client, datum_connect_event_fn *callback, void *user_data)',
  'int32_t datum_connect_client_network_changed(const datum_connect_client *client)',
  'int32_t datum_connect_client_state(const datum_connect_client *client, _Out_ uint32_t *state)',
  'int32_t datum_connect_client_network(const datum_connect_client *client, _Out_ datum_connect_network **out)',
  'int32_t datum_connect_client_stats(const datum_connect_client *client, _Inout_ datum_connect_stats *stats)',
  'int32_t datum_connect_client_free(datum_connect_client *client)',
  'int32_t datum_connect_config_new(_Out_ datum_connect_config **out)',
  'void datum_connect_config_free(datum_connect_config *config)',
  'int32_t datum_connect_config_set_authority(datum_connect_config *config, const uint8_t *s, size_t len)',
  'int32_t datum_connect_config_set_vpc(datum_connect_config *config, const uint8_t *s, size_t len)',
  'int32_t datum_connect_config_set_endpoint(datum_connect_config *config, const uint8_t *s, size_t len)',
  'int32_t datum_connect_config_set_server_name(datum_connect_config *config, const uint8_t *s, size_t len)',
  'int32_t datum_connect_config_set_root_ca_pem(datum_connect_config *config, const uint8_t *pem, size_t len)',
  'int32_t datum_connect_config_set_transport(datum_connect_config *config, uint32_t mode)',
  'int32_t datum_connect_config_set_h3_retry_ms(datum_connect_config *config, uint64_t ms)',
  'int32_t datum_connect_config_set_dial_timeout_ms(datum_connect_config *config, uint64_t ms)',
  'int32_t datum_connect_config_set_backoff_ms(datum_connect_config *config, uint64_t initial_ms, uint64_t max_ms)',
  'int32_t datum_connect_credential_static(const uint8_t *token, size_t len, _Out_ datum_connect_credential_source **out)',
  'int32_t datum_connect_credential_file(const uint8_t *path, size_t len, _Out_ datum_connect_credential_source **out)',
  'int32_t datum_connect_credential_env(const uint8_t *name, size_t len, _Out_ datum_connect_credential_source **out)',
  'int32_t datum_connect_credential_grant_file(const uint8_t *path, size_t len, _Out_ datum_connect_credential_source **out)',
  'int32_t datum_connect_credential_grant_env(const uint8_t *name, size_t len, _Out_ datum_connect_credential_source **out)',
  'int32_t datum_connect_grant_file_vpc(const uint8_t *path, size_t len, uint8_t *buf, size_t buf_len, _Out_ size_t *needed)',
  'int32_t datum_connect_credential_callback(datum_connect_credential_fn *callback, void *user_data, _Out_ datum_connect_credential_source **out)',
  'int32_t datum_connect_credential_request_reply(datum_connect_credential_request *request, const uint8_t *token, size_t len)',
  'int32_t datum_connect_credential_request_fail(datum_connect_credential_request *request, const uint8_t *message, size_t len)',
  'void datum_connect_credential_source_free(datum_connect_credential_source *source)',
  'int32_t datum_connect_device_tun_create(const uint8_t *name, size_t len, uint16_t mtu, _Out_ datum_connect_device **out)',
  'int32_t datum_connect_device_name(const datum_connect_device *device, uint8_t *buf, size_t len, _Out_ size_t *needed)',
  'int32_t datum_connect_device_from_fd(int fd, _Out_ datum_connect_device **out)',
  'int32_t datum_connect_device_packets_new(datum_connect_packet_fn *outbound, void *user_data, size_t queue, _Out_ datum_connect_device **out)',
  'int32_t datum_connect_device_packets_send(const datum_connect_device *device, const uint8_t *packet, size_t len)',
  'void datum_connect_device_free(datum_connect_device *device)',
  'int32_t datum_connect_event_state(const datum_connect_event *event, _Out_ uint32_t *state)',
  'const char *datum_connect_event_state_name(const datum_connect_event *event)',
  'int32_t datum_connect_event_error(const datum_connect_event *event, _Out_ int32_t *status, _Out_ uint16_t *http_status)',
  'int32_t datum_connect_event_error_message(const datum_connect_event *event, uint8_t *buf, size_t len, _Out_ size_t *needed)',
  'int32_t datum_connect_event_supported_versions(const datum_connect_event *event, uint8_t *buf, size_t len, _Out_ size_t *needed)',
  'int32_t datum_connect_event_network(const datum_connect_event *event, _Out_ datum_connect_network **out)',
  'int32_t datum_connect_event_path(const datum_connect_event *event, _Out_ uint32_t *transport, _Out_ bool *fallback)',
  'void datum_connect_event_free(datum_connect_event *event)',
  'int32_t datum_connect_network_prefix(const datum_connect_network *network, uint8_t *prefix)',
  'int32_t datum_connect_network_address(const datum_connect_network *network, uint8_t *addr)',
  'int32_t datum_connect_network_mtu(const datum_connect_network *network, _Out_ uint16_t *mtu)',
  'int32_t datum_connect_network_route_count(const datum_connect_network *network, _Out_ size_t *count)',
  'int32_t datum_connect_network_route(const datum_connect_network *network, size_t index, uint8_t *prefix)',
  'int32_t datum_connect_network_format(const datum_connect_network *network, uint8_t *buf, size_t len, _Out_ size_t *needed)',
  'void datum_connect_network_free(datum_connect_network *network)',
  'int32_t datum_connect_ip6_prefix_format(const uint8_t *prefix, uint8_t *buf, size_t len, _Out_ size_t *needed)',
  'int32_t datum_connect_set_log_callback(uint32_t level, datum_connect_log_fn *callback, void *user_data)',
  'int32_t datum_connect_network_apply(const uint8_t *ifname, size_t len, const datum_connect_network *network)',
] as const;

/**
 * Functions that wait, as the header lists them. `client_wait` and
 * `client_next_event` wait only with a timeout other than 0, so they stay
 * synchronous and this package calls them only with 0.
 */
export const OFF_MAIN = new Set([
  'datum_connect_client_free',
  'datum_connect_client_set_event_callback',
  'datum_connect_set_log_callback',
  'datum_connect_grant_file_vpc',
  'datum_connect_network_apply',
]);

/** Functions that wait only when given a timeout other than 0. */
export const ZERO_TIMEOUT_ONLY = new Set(['datum_connect_client_wait', 'datum_connect_client_next_event']);

function functionName(signature: string): string {
  const m = /(datum_connect_\w+)\(/.exec(signature);
  if (!m?.[1]) throw new Error(`no function name in ${signature}`);
  return m[1];
}

// biome-ignore lint/suspicious/noExplicitAny: koffi functions take and return dynamic values.
type Fn = ((...args: any[]) => any) & { async: (...args: any[]) => void };

let bindings: { library: LibraryHandle; functions: Map<string, Fn> } | undefined;

function fn(name: string): Fn {
  bindings ??= loadLibrary((library) => ({
    // Keep the library open for the life of the SDK.
    library,
    functions: new Map(SIGNATURES.map((s) => [functionName(s), library.func(scopedSignature(s)) as Fn])),
  }));
  const f = bindings.functions.get(name);
  if (!f) throw new Error(`${name} is not declared`);
  return f;
}

/**
 * Calls a function that never waits. Throws when the function is one that
 * waits, so a synchronous call on the main thread can't slip in.
 */
// biome-ignore lint/suspicious/noExplicitAny: see Fn.
export function call(name: string, ...args: unknown[]): any {
  if (OFF_MAIN.has(name)) throw new Error(`${name} waits: call it with offMain`);
  return fn(name)(...args);
}

/**
 * Installs a new client's event callback. Setting a callback waits only for
 * the call in progress of the one it replaces; a new client has none, so
 * this call has nothing to wait for and may run on the main thread.
 */
export function installFirstEventCallback(client: Ptr, callback: bigint): number {
  return fn('datum_connect_client_set_event_callback')(client, callback, null);
}

/** Calls a function that waits, on a libuv worker, and resolves with its result. */
// biome-ignore lint/suspicious/noExplicitAny: see Fn.
export function offMain(name: string, ...args: unknown[]): Promise<any> {
  const f = fn(name);
  return new Promise((resolve, reject) => {
    f.async(...args, (err: unknown, result: unknown) => (err ? reject(err) : resolve(result)));
  });
}
