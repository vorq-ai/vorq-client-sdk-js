---
title: Chain and market reads
description: The deployment context, provider asks, the job book, wallet summaries, provider records and the escrow key.
---

Reads of on-chain state, served by the coordinator. Model and provider filters take **integer
ids**, not names; get a model's id from `Number(model.vorq.model_id)`.

| Method | Returns |
| --- | --- |
| `chainContext()` | [`ChainContext`](#chaincontext) |
| `asks({ model?, limit?, offset? })` | [`AskBook`](#asks) |
| `jobs({ state?, model?, provider?, owner?, postedBefore?, order?, limit?, offset? })` | [`JobBook`](#jobs) |
| `jobsSummary({ owner })` | [`JobsSummary`](#jobssummary) |
| `evmJob(jobId)` | One job row in its on-chain shape ([`EvmJob`](#jobs), a plain record). |
| `providers(id)` | [`ProviderRecord`](#providers) |
| `syncEndpoint(model, { provider?, maxRateIn?, maxRateOut? })` | [`SyncEndpoint`](#syncendpoint) |
| `syncEndpoints()` | [`SyncEndpoint[]`](#syncendpoints) |
| `allowlist({ limit?, offset? })` | [`Allowlist`](#allowlist) |
| `escrowKey()` | [`EscrowKeyAnnouncement`](#escrowkey) |

## `ChainContext`

The deployment every signature is bound to, from `GET /evm/chain`. Read once and cached for the
client's lifetime.

| Member | Type |
| --- | --- |
| `chainId` | `number` |
| `jobRegistry`, `providerRegistry`, `askRegistry`, `usdc` | `Address` |
| `decimals` | `number` (the payment token's) |
| `tokenDomain` | `{ name: string; version: string }` (the payment token's EIP-712 domain) |
| `feeBps` | `number` (the protocol fee, in basis points) |

## Paging

`AskBook`, `JobBook` and `Allowlist` are pages. Each carries `asOfBlock`
(`bigint | null`), `truncated` and `nextOffset`:

- Loop on `nextOffset`, passing it back as `offset`, until it is `null`. `truncated` alone (the
  page was cut by the response size budget) does not tell you whether more rows exist.
- `limit` defaults to 100 and is at most 1000.
- The coordinator refuses offsets past 1 000 000 with a `400`; narrow the query instead.

```ts
const rows = [];
for (let offset: number | null = 0; offset !== null; ) {
  const page = await client.jobs({ owner, offset });
  rows.push(...page.jobs);
  offset = page.nextOffset;
}
```

## `asks`

Published provider asks. `AskBook.asks` is a list of:

| Member | Type |
| --- | --- |
| `providerId`, `modelId` | `number` |
| `sla` | `number` (window seconds; `0` is the sync tier) |
| `tier` | `"sync"`, `"async"`, `"batch"`, or `null` for a window no tier names |
| `rateIn`, `rateOut` | `string` (USD per 1M units) |
| `rateInCached` | `string` (USD per 1M cached input units, at most `rateIn`; equal to it when the provider lists no discount) |

## `jobs`

On-chain job rows (`JobBook.jobs`, plain records, typed `EvmJob`). Every row carries `gas_fee`,
the flat relay gas fee fixed when the job was claimed, and `fee`, the protocol fee settlement took
on top of the provider's charge (`"0"` for a job that did not settle), both in USD. A row whose
`gas_fee` or `fee` is missing or not a USD decimal string raises `VorqError`; `evmJob` checks its
row the same way.

| Filter | Meaning |
| --- | --- |
| `state` | `"Open"`, `"Claimed"`, `"Settled"` or `"Cancelled"`. |
| `model`, `provider` | Integer ids. |
| `owner` | A wallet address. |
| `postedBefore` | A block number; only jobs posted at or before it. |
| `order` | `"oldest"` (default) or `"newest"`. |

## `jobsSummary`

One wallet's totals. `owner` is required and must be a string, else `ValidationError`.

| Member | Type | Meaning |
| --- | --- | --- |
| `jobs`, `completed` | `number` | Counts. |
| `escrowed` | `string` | What each job's claim locks (cap + protocol fee on the cap + `gas_fee`), summed over every row, in USD. |
| `byModel` | `{ modelId, jobs, completed, escrowed }[]` | The same, per model. |
| `asOfBlock` | `bigint \| null` | |

A count that is not an integer, or an `escrowed` that is not a USD decimal string, raises `VorqError`.

## `providers`

`ProviderRecord`: `providerId`, `operator` (address), `name` (the curated display name, or
`null`), `boxKey` (the Curve25519 key designated
orders are sealed to, `0x`-prefixed), `listed`, `endpoint` (the provider's own base URL,
`https://<name>.provider.vorq.co`, or `null` for a provider with no sync endpoint) and `raw` (the full
record, including any attestation evidence).

## `syncEndpoint`

Where a model's sync tier is served. Takes a model **name** and makes one request,
`GET /v1/sync/models?model=…`, which answers the model's sync asks (`sla: 0`) of listed providers
with an endpoint, ranked cheapest first: lowest `rateIn + rateOut`, then the lower provider id.
`syncEndpoint` answers the first that passes the options.

| Option | Meaning |
| --- | --- |
| `provider` | A provider's registry id: only its sync ask is taken. |
| `maxRateIn` | The most the ask may charge for the input side, in USD per 1,000,000 units as a decimal string (`"0.05"`). An ask above it is passed over. |
| `maxRateOut` | The same for the output side. |

The answer:

| Member | Type |
| --- | --- |
| `url` | `string` (the provider's base URL; the OpenAI base URL is `` `${url}/v1` ``) |
| `providerId`, `modelId` | `number` |
| `model` | `string` (the name `chat.completions` takes) |
| `rateIn`, `rateInCached`, `rateOut` | `string` (USD per 1M units) |
| `chain` | `ChainContext` (read afresh with the asks, from the answer's `chain` object: a call's signature is under its JobRegistry's domain, and its `decimals` and `feeBps` price the call's cap) |
| `consentSecs` | `number` (how long a call's signature is valid, `sync_consent_secs`: 259200, 72 hours) |
| `contextLength`, `maxOutputTokens` | `number \| null` (the model's context window and the most tokens one answer may carry; `null` where the catalog states none) |
| `inputModalities`, `supportedParameters` | `string[] \| null` (the input types the model takes, like `"text"` and `"image"`, and the request parameters it honours, like `"tools"`; `null` where the catalog states none) |

No sync ask for the model, or none matching `provider` and the ceilings, raises
`ValidationError` with `code: "no_sync_ask"`. An answer without `sync_consent_secs` raises
`ValidationError`. Pass the answer to [`syncFetch`](./sealing-fetch.md#syncfetch).

## `syncEndpoints`

Every sync endpoint on the network in one request, `GET /v1/sync/models` (paged; every page is
read). One [`SyncEndpoint`](#syncendpoint) per model and provider: models by name, and each
model's providers cheapest first, as `syncEndpoint` ranks them. An empty list when no model is
served at sync.

```ts
for (const e of await client.syncEndpoints()) {
  console.log(e.model, e.providerId, e.rateIn, e.rateOut, e.contextLength);
}
```

## `allowlist`

The on-chain measurement allowlist the [Verifier](./verifier.md) checks against. `entries` is a
list of `{ key, status, entry }`; `status` `2` is a revoked entry.

## `escrowKey`

The coordinator's escrow key announcement, **unverified**: `escrowPublicKey` (64 hex characters,
no `0x`), `evidence` and `issuedAt` (unix seconds). Open orders verify it themselves before
sealing; see [Verifier](./verifier.md#escrow-key).
