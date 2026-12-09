# Examples

Two complete programs that show how to build a client with the `@datum-cloud/connect` package. They are examples, not supported tools: read them for the wiring, copy what you need, and build your application in its own repository.

| Example             | What it shows                                                                                                                                                                                                                                                            | Needs                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| [tunnel](tunnel.ts) | A VPN-style client, the shape datum-connect takes: `Client` with the MASQUE configuration, `Device.tun` for the device, an `events()` loop that applies each network with `Network.apply`, and the errors that end the run. It can run one command once the tunnel is up | Linux, root (or `CAP_NET_ADMIN`), `/dev/net/tun` |
| [probe](probe.ts)   | A client over a packet I/O device (`PacketDevice`), once per transport. It sends ICMPv6 Echo Requests and counts matching Echo Replies.                                                                                                                                  | A reachable IPv6 target that answers ICMPv6      |

[common](common.ts) holds the flags both share. It is example code, not part of the SDK's API.

The [SDK quickstart](../README.md#join-a-vpc-on-linux) shows how to construct a client, apply its network, and close the client, source, and device.

## Run

From the repository root, use the [source setup](../README.md#evaluate-from-source) with Node.js 22.18 or later. Copy `.env.example` to `.env` and fill it in. The tasks read `.env`, and the examples can also read their `MASQUE_*` settings from the environment. Use the ignored `.local/` directory for keys, tokens, grants and the provider CA. Customers get access as [Get access through Connect](#get-access-through-connect) describes. The [operator steps](#get-a-grant-from-the-cell-operators-only) run inside a cell.

```sh
task example:probe                                  # ping MASQUE_PROBE_TO on h3, then h2
task example:tunnel                                 # join the VPC; Ctrl-C to leave
task example:tunnel -- ping -c 3 <workload IPv6>    # one command through the tunnel, then exit with its status
```

`example:tunnel` runs the program with `sudo -E`. The tasks build `libdatum_connect` in connect-rust and point `DATUM_CONNECT_LIBRARY` at it. The `datum-connect-source` condition selects the SDK's TypeScript sources. To use a prebuilt library on Linux, install the repository's npm dependencies and run the examples directly.

```sh
npm ci
export DATUM_CONNECT_LIBRARY=/absolute/path/to/libdatum_connect.so
node --env-file=.env --conditions=datum-connect-source examples/probe.ts
sudo -E "$(command -v node)" --env-file=.env --conditions=datum-connect-source examples/tunnel.ts
```

In a container, the tunnel needs `--cap-add NET_ADMIN --device /dev/net/tun`, and IPv6 enabled (`--sysctl net.ipv6.conf.all.disable_ipv6=0`).

The tunnel example creates the TUN interface `masque0` and routes the VPC's destinations through it, so while it runs any process on the host reaches gVPC workloads directly. If you supply a command after `--`, the tunnel sends the direct child `SIGTERM` when it shuts down, allows two seconds to exit, then sends `SIGKILL` and waits up to two more seconds.

The probe opens one session per transport, one after the other. The provider can refuse a connector's new session with a 503 until it has released the previous one. The probe waits up to 90 seconds per transport. Pass `--transport h2` to probe one transport on its own. The target must be inside the routes the provider assigns. The client drops a packet to any other address without sending it and counts it only in `stats.dropped`, so the probe checks the target against the routes once the tunnel is up, and exits 2 with an error naming the address and the routes before it sends anything. The probe handles direct ICMPv6 Echo Replies without IPv6 extension headers. [ICMPv6 Echo Reply format](https://www.rfc-editor.org/rfc/rfc4443.html#section-4.2)

`test/examples.test.ts` exercises both programs against connect-rust's test provider and checks the tunnel in a user and network namespace (`unshare -Urn`). The test provider reflects packets with swapped addresses. The tests verify the probe forwards requests on both transports, excludes the reflected requests from its reply count, and refuses a target outside the assigned routes without sending. A separate packet fixture tests valid Echo Replies.

## Configure

Connection settings can come from the environment. Run either example with `--help` to see its flags.

| Flag                | Variable                 | Meaning                                                                                                                                                                    |
| ------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--authority`       | `MASQUE_AUTHORITY`       | The `:authority` the provider expects, exactly as configured there. The provider compares it byte for byte, so don't add `:443` unless it does                             |
| `--endpoint`        | `MASQUE_ENDPOINT`        | `host:port` to dial. Default: the authority on port 443                                                                                                                    |
| `--server-name`     | `MASQUE_SERVER_NAME`     | TLS name to verify. Default: the authority's host                                                                                                                          |
| `--ca`              | `MASQUE_CA_FILE`         | PEM of the CA that signs the provider's certificate. Default: the system's trust store                                                                                     |
| `--vpc`             | `MASQUE_VPC`             | `Galactic-VPC` selector, `namespace/name`. Default: the `vpc` field of the grant JSON, so it's needed only for a bare credential or to override the grant                  |
| `--credential-file` | `MASQUE_CREDENTIAL_FILE` | File with the credential, or the JSON `grant create` prints                                                                                                                |
| `--credential-env`  |                          | The variable holding the credential or grant JSON when there's no file. Default `MASQUE_CREDENTIAL`                                                                        |
| `--transport`       | `MASQUE_TRANSPORT`       | `auto` (default), `h3` or `h2`                                                                                                                                             |
| `--h3-retry`        | `MASQUE_H3_RETRY`        | For an automatic transport session, wait this long after falling back to HTTP/2 before moving back to HTTP/3, such as `30s` (default) or `2m`. Negative disables the retry |
| `--log-level`       | `MASQUE_LOG_LEVEL`       | `error`, `warn`, `info` (default), `debug` or `trace`                                                                                                                      |
| `--tun`             | `MASQUE_TUN`             | TUN interface name, default `masque0` (tunnel only)                                                                                                                        |
| `--to`              | `MASQUE_PROBE_TO`        | Unscoped IPv6 address in hexadecimal notation, inside the routes the provider assigns (probe only)                                                                         |
| `--count`           |                          | Requests per transport, from 1 to 65536. Defaults to 5 (probe only)                                                                                                        |
| `--interval`        |                          | Seconds between requests. Defaults to 0.2 (probe only)                                                                                                                     |
| `--connect-within`  |                          | Seconds to wait for each tunnel. Defaults to 90 (probe only)                                                                                                               |

The SDK always verifies the provider's certificate, so there is no flag to skip verification.

## Get access through Connect

Customers get access to a VPC through Connect, Datum's API for attaching a client to a project network. You authorize a key of your own on a managed gateway, read where the gateway is from the binding's status, and sign a short-lived token with the key. Nobody issues you a credential, and the private key never leaves your machine.

The Connect API is in preview. Its resources are in the `connect.datumapis.com/v1alpha1` API group and can change before a stable release. The steps below create them with `datumctl apply -f <file>` in your project. You need a Network in the project and permission to create Connect resources there.

### 1. Create a Connector key

A Connector key is an Ed25519 key pair. Generate one with OpenSSL and print its public key as hex:

```sh
(
  umask 077
  mkdir -p .local
  openssl genpkey -algorithm ed25519 -out .local/connector-key.pem
)
openssl pkey -in .local/connector-key.pem -pubout -outform DER | tail -c 32 | xxd -p -c 32
```

The second command prints 64 hex characters, the last 32 bytes of the DER public key. That is the key ID the Connector publishes. `.local/connector-key.pem` holds the private key. Keep it out of logs and version control.

### 2. Create a Connector, a ConnectGateway and a ConnectNetworkBinding

The Connector publishes the public key. Set `spec.publicKey` to the hex from step 1, and `spec.classRef` to a ConnectorClass whose `spec.transports` include `masque-v1`:

```yaml
apiVersion: connect.datumapis.com/v1alpha1
kind: Connector
metadata:
  name: example-client
  namespace: default
spec:
  classRef: <connector class>
  publicKey: <64 hex characters from step 1>
```

The ConnectGateway is the managed gateway the client dials. Skip it if the project already has one. A managed gateway sets `spec.contractVersion` to `managed-network-v1`, and `spec.placement.locationSelector` selects the Locations where it runs:

```yaml
apiVersion: connect.datumapis.com/v1alpha1
kind: ConnectGateway
metadata:
  name: example-gateway
  namespace: default
spec:
  contractVersion: managed-network-v1
  placement:
    locationSelector:
      matchLabels:
        <location label>: <value>
```

The ConnectNetworkBinding attaches the Connector to the gateway for one Network. Its three references can't change later. To move the Connector to another Network, delete the binding and create a new one:

```yaml
apiVersion: connect.datumapis.com/v1alpha1
kind: ConnectNetworkBinding
metadata:
  name: example-client
  namespace: default
spec:
  networkRef: <network>
  gatewayRef: example-gateway
  connectorRef: example-client
```

The gateway admits the Connector only when a connection policy in the project allows that Connector on that gateway and Network. If the binding doesn't become ready, read its `Ready` condition for the reason.

### 3. Read the binding's transport

Once the binding's `Ready` condition is `True`, `status.transport` says where to connect. It holds no credential. Read it with `datumctl get connectnetworkbindings example-client -o yaml`:

```yaml
status:
  transport:
    type: masque.connect.datum.net/v1
    authority: gateway.example.com
    vpcSelector: <namespace>/<vpc>
    transports:
      - h3
      - h2
```

Map the fields to the examples' settings:

| Field         | Setting                                                              |
| ------------- | -------------------------------------------------------------------- |
| `authority`   | `MASQUE_AUTHORITY`. The examples dial it on port 443 by default      |
| `vpcSelector` | `MASQUE_VPC`, exactly as written                                     |
| `transports`  | The transports the gateway offers. Keep `MASQUE_TRANSPORT` at `auto` |

The gateway presents a certificate for its hostname, so leave `MASQUE_CA_FILE` and `MASQUE_SERVER_NAME` unset.

### 4. Sign a token with the Connector key

The gateway accepts a `dck1` token signed with the Connector key. Galactic defines the format in [Authorized keys](https://github.com/datum-cloud/galactic/blob/main/docs/edge/masque-authority.md#authorized-keys). A token names the key, the VPC and the gateway's hostname, and is valid for at most 300 seconds. It only opens the session, so a session outlives its token.

This SDK doesn't sign tokens itself yet. The following script prints a token. Save it as `.local/sign-token.ts`:

```ts
import { createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const key = createPrivateKey(readFileSync('.local/connector-key.pem'));
const keyId = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');

function connectorToken(authority: string, vpc: string): string {
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    key: keyId,
    vpc,
    aud: authority.toLowerCase(),
    iat,
    exp: iat + 300,
    nonce: randomBytes(16).toString('base64url'),
  };
  const signed = `dck1.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  return `${signed}.${sign(null, Buffer.from(signed), key).toString('base64url')}`;
}

const { MASQUE_AUTHORITY: authority, MASQUE_VPC: vpc } = process.env;
if (!authority || !vpc) throw new Error('Set MASQUE_AUTHORITY and MASQUE_VPC');
console.log(connectorToken(authority, vpc));
```

Set `MASQUE_AUTHORITY`, `MASQUE_VPC` and `MASQUE_CREDENTIAL_FILE=./.local/token` in `.env`, then sign a token and run an example within five minutes:

```sh
(umask 077; node --env-file=.env .local/sign-token.ts > .local/token)
task example:probe
```

The examples reread the token file on every connection attempt, so a reconnection more than five minutes later is refused with an expired token. Sign a new token into the file to let it through. In an application, sign a new token for every attempt with a `CallbackSource` that calls the script's `connectorToken` function:

```ts
const source = new CallbackSource(() => connectorToken(authority, vpc));
```

The gateway refuses a token with 401 when it is malformed, expired, signed for another gateway or VPC, or signed with a key the gateway doesn't know yet. It refuses with 403 when the key is authorized only for another VPC.

## Get a grant from the cell (operators only)

This section is for operators of a cell. Its steps run inside the cell's cluster, and customers can't run them. Customers get access through [Connect](#get-access-through-connect) instead.

### Get a credential

An operator issues credentials with the grant authority, inside its pod. The VPC needs a ledger first (once per VPC and cell); see galactic's [`docs/edge/masque-authority.md`](https://github.com/datum-cloud/galactic/blob/main/docs/edge/masque-authority.md).

```sh
(
  umask 077
  mkdir -p .local
  chmod 700 .local
  kubectl -n masque-system exec deploy/masque-authority -c masque-authority -- \
    /masque-authority grant create --namespace masque-system \
      --vpc <tenant-namespace>/<vpc> --cell <cell> --lifetime 2h \
      --route <vpc-prefix> --ingress-policy <policy> --egress-policy <policy> > .local/grant.json
)
```

`.local/grant.json` holds the credential. Keep it out of logs and version control. The examples read it through `GrantSource.file` and use its `vpc` field, so `MASQUE_VPC` can stay unset. Retire the connector when you're done with `masque-authority grant retire <connector> --cell <cell>`.

### Get the provider's CA

The provider's certificate comes from a private CA in the cell, so the client needs that CA to verify it. Export it from the certificate's Secret:

```sh
mkdir -p .local
kubectl --context <cell-context> -n masque-system get secret masque-provider-tls \
  -o jsonpath='{.data.ca\.crt}' | base64 -d > .local/masque-ca.crt
```

Set `MASQUE_CA_FILE=./.local/masque-ca.crt` in `.env` or pass it as `--ca ./.local/masque-ca.crt`. The client uses the CA to verify the server. Set `MASQUE_SERVER_NAME` to `masque-provider.masque-system.svc` when the provider presents a certificate for that name. A provider using a public CA and a certificate for the authority's hostname can use the defaults.

### Reach the provider through a port-forward

A `kubectl port-forward` to the provider carries TCP only. HTTP/3 runs over UDP, so through a port-forward the examples can use HTTP/2 only. Forward the provider's port 8443, dial the local end, and select HTTP/2:

```sh
kubectl --context <cell-context> -n masque-system port-forward deploy/masque-provider 8443:8443
```

```sh
task example:probe -- --endpoint 127.0.0.1:8443 --transport h2
```

Without `--transport h2`, the probe also tries HTTP/3 on its own, and that attempt fails through a port-forward. For the tunnel example, set `MASQUE_ENDPOINT=127.0.0.1:8443` and `MASQUE_TRANSPORT=h2` in `.env`.

## Exit codes

| Code  | probe                                                               | tunnel                                                       |
| ----- | ------------------------------------------------------------------- | ------------------------------------------------------------ |
| 0     | Every transport tried got at least one reply                        | Stopped by a signal, or the command after `--` succeeded     |
| 1     | A transport got no reply, or never came up                          | The TUN or network setup failed                              |
| 2     | Bad flags or configuration, or a target outside the assigned routes | Bad flags or configuration                                   |
| 3     |                                                                     | The provider refused the credential, even after rereading it |
| 4     |                                                                     | Another session took over the connector                      |
| 5     |                                                                     | The provider doesn't support the SDK's contract version      |
| 127   |                                                                     | The command after `--` could not be started                  |
| other |                                                                     | The exit status of the command after `--`                    |
