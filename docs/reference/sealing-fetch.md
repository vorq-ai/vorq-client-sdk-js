---
title: sealingFetch
description: The sealing transport for the openai package — options, intercepted and forwarded routes, refusals and error mapping.
---

```ts
sealingFetch(options?: SealingFetchOptions): SealingFetch

type SealingFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
```

Returns a `fetch`-compatible function for `new OpenAI({ fetch })`. It runs the sealed job flow
under three Responses routes, forwards a short list of prompt-free routes, and refuses everything
else before reading its body. A how-to is in
[Use the openai package](../guides/use-the-openai-package.md).

## Options

| Option | Type | Meaning |
| --- | --- | --- |
| `baseUrl` | `string` | The **bare** coordinator origin, without `/v1`. |
| `signer`, `cipher` | `Signer`, `Cipher` | As on [`Client`](./client.md#constructor). |
| `verifier` | `Verifier \| null` | Required for open orders: a request no provider is within the ceilings of, with no `vorq.provider`. |
| `timeoutMs` | `number` | Per-request HTTP timeout. |
| `fetch` | `typeof fetch` | The underlying transport. |
| `client` | `Client` | An existing client, **instead of** all options above. Passing both throws `Error`. |

One `Client` backs the returned function for its whole life, so the sign-in header, chain context and
verified escrow key are reused across calls.

## Intercepted routes

### `POST /v1/responses`

The body becomes a sealed job:

- `model` is the model; `background`, `vorq` and `metadata` are taken out; the rest of the body
  is the model input. An array `input` is passed to the model as `messages`.
- `vorq.sla` (default `"1h"`), `vorq.max_rate_in`, `vorq.max_rate_out` and `vorq.provider`
  become the order terms, as `maxRateIn` / `maxRateOut` on [`submit`](./submit.md).
  Other `vorq` keys are ignored.
- With `background: true`, answers at once with a `queued` Response. Without it, waits for the
  job, bounded by its window, and answers with the settled Response. A job that fails while
  waited on is answered `200` with `status: "failed"` and an `error` object `{ code, message }`.

Refused with a `400` before anything is sent:

| Request | Why |
| --- | --- |
| `model` missing or not a string | The model decides the provider and the rates. |
| `stream: true` | A sealed result is a single object, opened when the job settles. |
| non-empty `metadata` | A stable caller-chosen identifier would link your jobs across providers. |
| `vorq.sla` present but not a string (`null` and `""` mean the default) | Defaulting it would sign a window you did not ask for. |
| `vorq.provider` present but not a number (`null` means open) | Dropping it would turn a designated order into an open one. |
| A body that is not a JSON object | |

### `GET /v1/responses/{id}`

Reads the job. A `completed` text or media job is returned with its opened output. `?stream=`
anything other than `false` is refused with a `400`.

### `POST /v1/responses/{id}/cancel`

Signs and relays a cancel with the owning wallet, and answers a `cancelled` Response. A claimed
job is refused with `409`.

## Response objects

Every Response carries `id` (the job id), `object: "response"`, `status`, `model`,
`background`, `created_at`, `output`, `metadata: {}`, and a top-level `vorq` block with the job's
terms as the job row reports them (empty on an answer built before the row was read).

- Text: one `message` output item with an `output_text` part, and `usage` with `input_tokens`,
  `output_tokens`, `total_tokens`.
- Image and video: one `image_generation_call` item per frame, each carrying the frame's base64
  as `result`. Video uses the same item type, since the Responses schema has no video item; use
  the native [`MediaResult`](./jobs-and-results.md#mediaresult) to tell them apart by
  `content_type`.
- `failed` / `cancelled`: an `error` object with the end cause as `code`.

Embedding results are not rendered on this surface; use the native `submit`.

## Forwarded routes

Matched on method **and** exact path:

| Forwarded | Why no prompt travels |
| --- | --- |
| `GET /v1/models` | A catalog read. |
| `POST /v1/batches`, `GET /v1/batches`, `GET /v1/batches/{id}` | Batch creation references an already-uploaded file by id. |
| `POST /v1/batches/{id}/cancel` | No body. |
| `GET /v1/files/{id}`, `GET /v1/files/{id}/content` | File metadata, and output that was sealed before it was written. |
| `GET /v1/jobs/{id}`, `POST /v1/jobs/{id}/cancel` | A status read and a cancel. |

A forwarded request is re-sent by the client, with the wallet's
[sign-in header](./client.md#the-sign-in-header) on the account doors (`/v1/batches`,
`/v1/files`): your `openai` client's `Authorization` and other headers are dropped. The response keeps its body, status and content type, plus
`x-request-id`, and no other headers.

**Every other route answers `400` before its body is read**, so nothing leaves your process. That
includes `POST /v1/files` (the message points to `client.batches.submit`), `POST /v1/jobs`, chat
completions, audio, images, moderations, threads, vector stores, realtime, and any route the
`openai` package adds later. A base URL with a path prefix matches nothing, and a
percent-encoded slash (`/v1/jobs%2Fx`) is one segment and matches nothing.

## Errors

- Coordinator errors keep their status, so the `openai` exception classes stay meaningful: a late
  cancel is `ConflictError` (409), an unknown id `NotFoundError` (404), and `429` / `5xx` keep
  the package's own retry behaviour.
- Refusals by the transport itself, and local SDK errors such as `EscrowKeyUnverified`, are `400`
  (`BadRequestError`), with the SDK's message.
- A dropped connection is passed through as-is, so the package reports `APIConnectionError` and
  applies its own retry policy.
- **Submissions are never retried automatically.** Each retry would seal a new order under a new
  job id and could bill twice, so a failed `POST /v1/responses` or `POST /v1/batches` is marked
  `x-should-retry: false`. Reads and cancels keep the package's normal retries.

## Differences from OpenAI

| | OpenAI | VORQ |
| --- | --- | --- |
| Prompt delivery | Plaintext request body | Sealed in your process; a plaintext `/v1/responses` is refused |
| Waiting | Waits as long as the response takes | Waits too, bounded by the job's `sla` window |
| Response body | No VORQ fields | A top-level `vorq` block |
| `GET /v1/models` | A model list | Each entry also has a `vorq` block |
| Cancelling | `responses.cancel(id)` | The same call, signed by the owning wallet; a claimed job cannot be cancelled |
| Streaming | `stream: true` | Refused |

## `syncFetch`

```ts
syncFetch(endpoint: SyncEndpoint, options?: SyncFetchOptions): SealingFetch
```

A `fetch` for `new OpenAI({ fetch })` against a provider's sync endpoint, from
[`client.syncEndpoint(model)`](./chain-and-market.md#syncendpoint). Nothing is sealed: the
request goes to the provider as the `openai` package built it, with one signed header. The
answer streams back unchanged.

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `signer` | `Signer` | a `PrivateKeySigner` over `$VORQ_WALLET_KEY` | Signs the payments. Without either, `ValidationError`. |
| `fetch` | `typeof fetch` | `globalThis.fetch` | Where the requests go out. |

Every request with a body gets a `PAYMENT-SIGNATURE` header carrying a typed
`SyncCall { owner, provider, cap, expiry, nonce }` under the same domain as orders
(`"VORQ Jobs"`, version `"2"`, `endpoint.chain.jobRegistry`).

| Member | Value |
| --- | --- |
| `owner` | The wallet. |
| `provider` | `endpoint.providerId`, so no other provider can use the header. |
| `cap` | The most the call may debit, fee included: the endpoint's lock for this body, priced at `rateIn` per input unit (the body's bytes as sent, plus the shared table's per-image units, less the inline base64 data URL of each `image_url` part, `image_url.url`, in a user message's content) and `rateOut` per output unit (`max_tokens`, else `max_completion_tokens`, else 4096), plus `feeBps`. |
| `expiry` | A key wallet: now plus `endpoint.consentSecs` (72 hours) less 120 s, so a clock up to 180 s off either way is accepted. A session: the session's expiry. Unix seconds. |
| `nonce` | 32 random bytes, fresh per request; the coordinator accepts it once. |

The header is standard base64 of compact JSON, an x402 v2 payment under the scheme
`vorq-balance`:

```json
{"x402Version":2,
 "accepted":{"scheme":"vorq-balance","network":"eip155:8453","amount":"<cap, atomic>",
   "asset":"<USDC>","payTo":"<JobRegistry>","maxTimeoutSeconds":300,
   "extra":{"name":"VORQ Jobs","version":"2","provider":1,"consentSecs":259200}},
 "payload":{"owner":"0x…","expiry":1800259200,"nonce":"0x…","signature":"0x…","keySignature":"0x…"}}
```

`amount` is the cap in atomic units, as x402 defines it. `keySignature` is present only for a
session call. The signature must recover to a key: sync calls need a key wallet or a browser
wallet that is one. A smart account cannot make sync calls (the coordinator refuses its
signature); it can still deposit, run jobs and withdraw.

**A key wallet signs each call** with `signSyncCall`. The signature is valid for 72 hours and
lets the settlement batch debit the wallet during that time.

A request with no body (`GET /v1/models`) goes unsigned. A body that is not a JSON object, or a
`max_tokens` that is not a positive integer, throws `ValidationError` and nothing is signed or
sent; the `openai` package retries it as a connection error and then reports an
`APIConnectionError` with it as `cause`.

### The browser session

A signer with `signSyncKey` (`BrowserWalletSigner`) gets a session instead of a prompt per call.

- **One prompt.** The wallet signs `SyncKey { owner, key, expiry }` for a fresh throwaway key,
  `expiry` = now plus `endpoint.consentSecs` less 120 s. Concurrent requests share the one prompt,
  across every `syncFetch` in the page. A failed prompt (rejected, or answered with a signature
  that is not 65 bytes with `v` 27/28, which throws `ValidationError` and stores nothing) is
  answered again for 30 s without a new prompt.
- **Stored in `localStorage`** under
  `vorq.sync-key.<chainId>.<registry address, lower case>.<wallet address, lower case>` as
  `{"key":"0x<private key>","expiry":<unix seconds>,"keySignature":"0x…"}`. Without
  `localStorage`, a call throws `ValidationError`.
- **Each call** is a `SyncCall` with `owner` the wallet and `expiry` the session's, signed by the
  stored key; the header adds the wallet's `keySignature`.
- **Renewed** with one new prompt when less than half its life plus ten minutes is left (the
  coordinator refuses a session with less than half left), when it has more than
  `endpoint.consentSecs` left (made under a fast clock), or when the stored entry is malformed: a
  key that is not a valid private key, or a `keySignature` that is not 65 bytes with `v` 27/28.
  It is checked on every request, so it renews mid-page.
- **What the stored key can do:** sign sync calls that spend the wallet's balance, until it
  expires. Nothing else.
- **To end it**, remove the storage entry: `localStorage.removeItem(key)`. A signature already
  sent stays valid until its expiry.

A `402` whose body names a `topup_url` throws [`TopUpRequired`](./errors.md#topuprequired).
Every other answer is returned as it came, other `402`s included (`payment_required`,
`invalid_payment`), which the `openai` package raises as `APIError`.

The `openai` package retries an error its `fetch` throws, so `TopUpRequired` and a rejected
wallet prompt arrive after its retries; set `maxRetries: 0` to have them at once.

A `syncFetch` holds the endpoint's rates and the protocol fee from when `syncEndpoint` answered.
If either rises, calls are answered `402` `invalid_payment` ("below this call's lock") until the
app calls `syncEndpoint` again and builds a new `syncFetch`.
