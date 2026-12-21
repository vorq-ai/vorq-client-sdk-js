---
title: Client
description: The Client constructor and options, the sign-in header, the retry policy, files, result bytes and low-level requests.
---

The public surface is exactly what `@vorq-ai/client-sdk` exports. Deep imports into `dist/` are not
supported at any version. Every method that touches the network returns a promise; `client.job(id)`
and `client.batches.get(id)` build a view from a stored id and make no request.

The client talks to a coordinator and to one storage gateway (for result bytes), and to nothing
else: it holds no RPC endpoint or storage credential and builds no transaction.

## Constructor

```ts
new Client(options?: ClientOptions)
```

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `baseUrl` | `string` | `"https://api.vorq.co"` | The coordinator origin. Trailing slashes are stripped. |
| `signer` | `Signer` | Node: a `PrivateKeySigner` over `$VORQ_WALLET_KEY` when it is set | The wallet. Signs the sign-in header, every order, every deposit and cancel. Required to submit, cancel or touch the balance. |
| `signInHeader` | `string` | — | A pre-signed `SIGN-IN-WITH-X` value, for a process that holds no key or a page restoring its sign-in. See [The sign-in header](#the-sign-in-header). |
| `signInTtlSeconds` | `number` | `300`; `3600` for `BrowserWalletSigner` | How long each header the client signs stays valid, in whole seconds, 1 to 3600. |
| `cipher` | `Cipher` | derived from the signer | Opens results; its public key is sealed into every submission. Without one, the client derives it from the signer on first use (`deriveResultCipher`: one wallet signature). |
| `resultKey` | `string` | — | A result key from `generateResultKey()`, instead of `cipher`. Required for a signer that derives none: a contract wallet, any `AccountSigner`. See [Signers and ciphers](./signers-and-ciphers.md#result-keys). |
| `verifier` | `Verifier \| null` | `null` | Attestation checks. Required for open orders and `confidential: true`. See [Verifier](./verifier.md). |
| `gateway` | `string` | `$VORQ_PIN_GATEWAY`, then `"https://ipfs.filebase.io"` | Storage gateway for result bytes. An empty string disables the read path. |
| `fetch` | `typeof fetch` | the platform's | Custom transport: a proxy, an instrumented `fetch`, a test double. |
| `maxRetries` | `number` | `3` | Cap on automatic retries per request. |
| `timeoutMs` | `number` | `900000` (15 min) | Per-request HTTP timeout. It bounds one network call, not how long a job takes. |
| `clock` | `() => number` | wall clock, seconds | Time source for the escrow-key cache. |
| `autoDeposit` | `boolean` | `true` | Deposit the quoted shortfall before posting a job or uploading a batch. `false` raises [`InsufficientBalance`](./errors.md#insufficientbalance) instead. See [The prepaid balance](#the-prepaid-balance). |

Every option is optional. A client with neither `signer` nor `signInHeader` can still make every
public read (models, chain and market data, jobs and their results). Giving both `cipher` and
`resultKey` raises `ValidationError`.

## Members

| Member | Meaning |
| --- | --- |
| `baseUrl`, `signer`, `cipher`, `verifier`, `autoDeposit` | As constructed (`null` when not given). |
| `signInHeader` | The held `SIGN-IN-WITH-X` value, or `null` before a gated request has signed one. |
| `models` | [Models](./models.md). |
| `batches` | [Batches](./batches.md). |
| `submit(args)` | Submit a job. See [Submit](./submit.md). |
| `job(jobId)` | A `JobHandle` for a stored id, no network call. See [Jobs and results](./jobs-and-results.md). |
| `balance()`, `deposit(amount)`, `requestWithdrawCall()`, `withdrawCall(owner)` | See [The prepaid balance](#the-prepaid-balance). |
| `chainContext()`, `asks()`, `jobs()`, `jobsSummary()`, `evmJob()`, `providers()`, `syncEndpoint()`, `syncEndpoints()`, `allowlist()`, `escrowKey()` | See [Chain and market reads](./chain-and-market.md). |
| `uploadFile()`, `file()`, `fileContent()` | See [Files](#files). |
| `fetchBlob(cid)` | See [Reading result bytes](#reading-result-bytes). |
| `json()`, `request()` | See [Low-level requests](#low-level-requests). |
| `sealLine()`, `payLine()` | Low-level batch assembly. See [Submit](./submit.md#low-level-sealing). |
| `signIn()` | The header for a gated door: the held one, or a freshly signed one. |

## The sign-in header

The account doors — `/v1/balance`, `/v1/deposits`, `/v1/files` and
`/v1/batches` — read the x402 Sign-In-With-X header: `SIGN-IN-WITH-X: base64(JSON)`, a CAIP-122
sign-in whose text for an `eip155` chain is an EIP-4361 message, signed with `personal_sign`. A
smart-contract wallet's signature is checked with ERC-1271 (ERC-6492 before it is deployed).
There is no session: the header is stateless and reusable until it expires. Every other route
goes out unsigned, so a read never prompts a wallet.

- The client signs a header on the first gated request: `domain` and `uri` are the coordinator's
  host and origin (`BrowserWalletSigner`: the page's), `chainId` is `eip155:<id>` from
  `GET /evm/chain`, and it lives `signInTtlSeconds`.
- The header is reused, and re-signed 60 seconds before it expires; concurrent requests share one
  signature.
- A `401 invalid_sign_in` re-signs once and re-sends the request, even one that is otherwise
  never retried. A second `401` raises `AuthenticationError`.
- A `signInHeader` given without a signer is used as it is until it expires, then refused with
  `AuthenticationError`. With a signer beside it, it is re-signed like any other.
- A single-label host (`http://coordinator:8402`) cannot be named in EIP-4361; use a dotted host
  or `localhost`.

```ts
signInHeader(signer: Signer, options: SignInOptions): Promise<string>
```

Signs one header, for pointing another HTTP client at the coordinator. `SignInOptions`:

| Member | Type | Meaning |
| --- | --- | --- |
| `domain` | `string` | The host, with its port if any. Must be one the coordinator accepts. |
| `uri` | `string` | The origin, e.g. `"https://api.vorq.co"`. Its host must equal `domain`. |
| `chainId` | `number` | The deployment's chain, from `GET /evm/chain`. |
| `ttlSeconds` | `number` | Whole seconds, 1 to 3600. |
| `statement` | `string` | Optional line shown in the wallet prompt. |
| `now` | `number` | Unix milliseconds it is issued at. Defaults to now. |

## The prepaid balance

```ts
client.balance(): Promise<Balance>
client.deposit(amount: string): Promise<Balance>
client.requestWithdrawCall(): Promise<WithdrawCall>
client.withdrawCall(owner: Address): Promise<WithdrawCall>
```

Jobs are paid from a balance the JobRegistry holds for the signer's wallet; see
[Pricing and payment](../concepts/pricing-and-payment.md#the-prepaid-balance). `balance` and
`deposit` need a sign-in and answer the balance after the call; `deposit` also needs a signer.

- `balance()` is `GET /v1/balance`, for the signed-in wallet.
- `deposit(amount)` credits `amount`, a USD decimal string above `"0"`. It reads the deposit fee
  from `balance()`, signs one EIP-3009 deposit authorization for `amount` plus that fee (random
  nonce, valid for one hour) and sends it to `POST /v1/deposits`, which relays it. Gasless: the
  wallet needs USDC and no ETH.
- `requestWithdrawCall()` builds `JobRegistry.requestWithdraw()` for the owner's own wallet to
  send; the contract takes `msg.sender` as the owner. 24 hours later the whole balance is paid to
  the owner; there is no partial withdrawal. Until then `exitAt` is set and new orders and batch
  lines are refused with `409 owner_exiting`. The sending wallet needs a little ETH on Base for
  gas.
- `withdrawCall(owner)` builds `JobRegistry.withdraw(address owner)`, the payout of the owner's
  whole balance once `exitAt` has passed. The coordinator sends it; anyone may, so send it from
  the owner's wallet if nothing has paid it.
- Both need no signer and no sign-in, read only `GET /evm/chain`, and send nothing.

```ts
interface WithdrawCall { to: Address; data: Hex; value: bigint } // value is 0n

const call = await client.requestWithdrawCall();
await walletClient.sendTransaction({ account, ...call });            // viem
await provider.request({                                              // a browser wallet
  method: "eth_sendTransaction",
  params: [{ from: address, to: call.to, data: call.data, value: "0x0" }],
});
```

Deposits are never retried. `Balance`:

| Member | Type | Meaning |
| --- | --- | --- |
| `owner` | `string` | The wallet. |
| `balance` | `string` | USD the JobRegistry holds for the wallet. |
| `reserved` | `string` | USD your open orders will lock when claimed. |
| `available` | `string` | `balance − reserved`: what a submission can use. |
| `depositFee` | `string` | USD taken from each deposit. |
| `exitAt` | `Date \| null` | When a requested withdrawal pays out the whole balance, or `null` with none pending. |

## Retry policy

- A request is retried **only** when the response carries `x-vorq-retryable: true`, up to
  `maxRetries` times, with backoff `0.5 · 2^attempt + uniform(0, 0.25)` seconds.
- **Requests that create something are never retried**: job submissions, deposits,
  file uploads, batch creation and batch cancel. A job cancel follows the normal policy, since a job cannot be
  cancelled twice.
- **Network failures are never retried.** A request that never became a response raises
  `TransportError`. (A submission reconciles a dropped connection itself; see
  [Job lifecycle](../concepts/job-lifecycle.md#what-a-submission-does).)
- In a browser, `x-vorq-retryable` is readable only if the coordinator's CORS policy exposes it.

## Files

```ts
client.uploadFile(filename: string, purpose: string, content: Uint8Array | string): Promise<VorqFile>
client.file(fileId: string): Promise<VorqFile>
client.fileContent(fileId: string): Promise<string>
```

- `uploadFile` is a multipart `POST /v1/files`, never retried. `purpose` is `"batch"` (a batch
  input file, sent as `application/jsonl`), `"input"` (a sealed container too large to send
  inline) or `"result"` (a sealed result), the last two sent as `application/octet-stream`.
  `submit` and `batches.submit` call it for you.
- `file(id)` raises `NotFoundError` both for an unknown id and for another account's file.
- `fileContent(id)` returns the file body as text.

`VorqFile`:

| Member | Type | Meaning |
| --- | --- | --- |
| `id`, `filename`, `purpose`, `status` | `string` | |
| `bytes` | `number` | Size. |
| `createdAt` | `number \| null` | Unix seconds. |
| `expiresAt` | `number \| null` | Unix seconds. An upload expires 300 s after creation unless a job or batch uses it, which extends it to the coordinator's retention period. |
| `cid` | `string \| null` | The content id the stored object is readable by. |
| `lines` | `number \| null` | Non-blank line count, for a batch file. |
| `raw` | `Record<string, unknown>` | The file object as received. |

## Reading result bytes

```ts
client.fetchBlob(cid: string): Promise<Uint8Array>
```

A settled job names its result by content id, and those bytes are read from a storage gateway at
`{gateway}/ipfs/{cid}`, never from the coordinator. The read carries no credentials: the content
id is the entitlement. `handle.result()` and batch results call this for you.

- The gateway resolves in order: the `gateway` option, then `$VORQ_PIN_GATEWAY`, then the
  built-in default. An empty string at either level disables the read path and `fetchBlob`
  raises `VorqError`.
- A network error, `404` or `5xx` is retried, up to 8 attempts 1.5 s apart, since a just-settled
  result may still be propagating. Any other error status raises at once.

```ts
const client = new Client({
  baseUrl: "https://api.vorq.co",
  cipher,                              // needed to open the result
  gateway: "https://ipfs.filebase.io",
});
const result = await client.job(jobId).result(600);
```

## Low-level requests

```ts
client.json<T>(method: string, path: string, options?: RequestOptions): Promise<T>
client.request(method: string, path: string, options?: RequestOptions): Promise<Response>
```

Any coordinator route, with the sign-in (on a gated door) and retry policy applied. A non-2xx response raises the
matching [error](./errors.md) unless its status is in `allowStatuses`.

`RequestOptions`:

| Member | Type | Meaning |
| --- | --- | --- |
| `json` | `unknown` | Serialized as the JSON body. |
| `body` | `BodyInit` | A raw body, when `json` is not given. |
| `params` | `Record<string, string \| number \| bigint \| undefined>` | Query parameters; `undefined` values are dropped. |
| `headers` | `Record<string, string>` | Extra headers. |
| `retry` | `boolean` | Default `true`. `false` opts out of automatic retries. |
| `allowStatuses` | `number[]` | Statuses returned as a `Response` instead of raised. |

## Environment variables

Read in Node only; a browser has no environment.

| Variable | Used by |
| --- | --- |
| `VORQ_WALLET_KEY` | `new PrivateKeySigner()` with no key argument. |
| `VORQ_PIN_GATEWAY` | The result gateway, when the `gateway` option is not given. |
| `VORQ_SETTLEMENT_MARGIN` | Seconds added to the SLA window for an order's expiry (default `3600`; the expiry is capped at 24 hours). Read once at import. |
