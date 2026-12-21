---
title: Use the openai package
description: Run the stock openai npm package against VORQ through the sealing transport, sealingFetch, or stream from a provider's sync endpoint with syncFetch.
---

The coordinator never accepts a plaintext prompt, so a plain `POST /v1/responses` is refused.
The stock `openai` package still works, unmodified, through `sealingFetch(…)`: a `fetch` you pass
to `new OpenAI({ fetch })`. It seals each Responses request in your process, submits the order,
waits or polls, and opens the result on the way back.

`openai` is not a dependency of this package; install it yourself:

```sh
npm install openai @vorq-ai/client-sdk
```

## Configure the client

```ts
import OpenAI from "openai";
import { sealingFetch } from "@vorq-ai/client-sdk";

const openai = new OpenAI({
  baseURL: "https://api.vorq.co/v1",
  apiKey: "unused",                             // the wallet signs in instead
  fetch: sealingFetch(),                        // signs with $VORQ_WALLET_KEY
});

const response = await openai.responses.create({
  model: "moonshotai/kimi-k3.1-pro:mxfp4",
  input: "Say hello.",
  // The openai types do not know the `vorq` field, so state the params type.
  vorq: { sla: "batch" },
} as OpenAI.Responses.ResponseCreateParamsNonStreaming);

console.log(response.output_text);
```

- **`sealingFetch()`** talks to `https://api.vorq.co` and signs with `$VORQ_WALLET_KEY`. In a
  browser, pass `sealingFetch({ signer })` with a browser wallet signer.
- **Two base URLs.** `new OpenAI({ baseURL })` takes the `/v1` suffix; `sealingFetch({ baseUrl })`,
  when you set it, takes the **bare coordinator origin**. The coordinator must be mounted at the root: a prefixed
  base such as `https://host/api/v1` matches no route and every call is refused.
- **`apiKey`** is not used; any non-empty string satisfies the constructor.
- **In a browser**, the `openai` package also needs `dangerouslyAllowBrowser: true`. No secret is
  exposed by it here: the key is unused and the wallet signs.
- To reuse a `Client` you already have, pass `sealingFetch({ client })` instead of the other
  options.

## Put VORQ terms in the `vorq` block

```ts
const response = await openai.responses.create({
  model: "moonshotai/kimi-k3.1-pro:mxfp4",
  input: "Say hello.",
  vorq: { sla: "batch", max_rate_in: "1.5" },   // never more than $1.50 per 1M input tokens
} as OpenAI.Responses.ResponseCreateParamsNonStreaming);
```

`max_rate_in` protects you from being overcharged: the order never signs an input rate above
it, and pays less when a provider asks less. Set it too low and no provider matches: the order
[rests](../reference/submit.md#how-the-rates-are-chosen) and may expire without being served.

| Key | Meaning |
| --- | --- |
| `sla` | The completion window, `"1h"` or `"24h"` (tier names `"async"` / `"batch"` also work). Defaults to `"1h"`. |
| `max_rate_in` / `max_rate_out` | The most the order pays, in USD per 1M units as decimal strings (`"0.05"`). Each is optional; the order signs the ask of the first provider within them. See [How the rates are chosen](../reference/submit.md#how-the-rates-are-chosen). |
| `provider` | A provider id. Only its ask is considered, and the request is sealed to that provider. Without one, an order no provider is within the ceilings of rests as an [open order](./post-an-open-order.md), which needs `sealingFetch({ verifier })`. |

When such an order would rest with no `vorq.provider` and no verifier, the request comes back as a `400`
(`openai.BadRequestError`) whose message names the escrow key; nothing is posted.

## Wait, or run in the background

Without `background`, `responses.create` waits for the job, bounded by its window. A `"24h"` job
usually takes minutes to a few hours but can hold the call for up to a day, so use `background: true` whenever the wait might outlive the
connection or, in a browser, the page:

```ts
let response = await openai.responses.create({
  model: "moonshotai/kimi-k3.1-pro:mxfp4",
  input: "Summarize the attached notes in three bullet points.",
  background: true,
  vorq: { sla: "batch" },
} as OpenAI.Responses.ResponseCreateParamsNonStreaming);

// store response.id here if the process might not outlive the job
while (response.status === "queued" || response.status === "in_progress") {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  response = await openai.responses.retrieve(response.id);
}
console.log(response.output_text);
```

`responses.cancel(id)` cancels a job no provider has claimed yet; a claimed one is refused with
`openai.ConflictError`.

A job that fails while you wait comes back as a normal response with `status: "failed"` and an
`error` object, not as an exception.

## Batches

Creating a batch uploads a JSONL of prompts, so `files.create({ purpose: "batch" })` is refused.
Create it with the native `client.batches.submit(requests, …)`, which seals every line (see
[Submit a batch](./submit-a-batch.md)). Everything after that works with the stock client:

```ts
let batch = await openai.batches.retrieve(batchId);
// …poll until batch.status is terminal, then:
if (batch.status === "completed" && batch.output_file_id) {
  const jsonl = await (await openai.files.content(batch.output_file_id)).text();
}
```

The output file's rows reference sealed results; the native `batchHandle.results()` fetches and
opens them for you.

## Stream from a sync endpoint

The sync tier is served by a provider's own OpenAI-compatible endpoint: a direct, streamed
Chat Completions call, charged from the same prepaid balance when it ends. Nothing is sealed
on this path; the provider sees the request. Find the endpoint with `client.syncEndpoint(model)`
and pass `syncFetch` as the client's `fetch`:

```ts
import OpenAI from "openai";
import { Client, PrivateKeySigner, syncFetch } from "@vorq-ai/client-sdk";

const signer = new PrivateKeySigner();          // $VORQ_WALLET_KEY
const sync = await new Client({ signer }).syncEndpoint("moonshotai/kimi-k3.1-pro:mxfp4");

const openai = new OpenAI({
  baseURL: `${sync.url}/v1`,
  apiKey: "unused",
  fetch: syncFetch(sync, { signer }),
});

const stream = await openai.chat.completions.create({
  model: sync.model,
  messages: [{ role: "user", content: "Say hello." }],
  stream: true,
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? "");
```

`sync.rateIn`, `sync.rateInCached` and `sync.rateOut` are the provider's sync rates. Every call
carries a typed signature in the x402 `PAYMENT-SIGNATURE` header: the provider, the most that
call may cost, fee included (priced from its body at those rates), and a fresh nonce. Either
way the wallet can spend its whole balance.

- **A key wallet** (`PrivateKeySigner`) signs each call itself. The signature is valid for 72
  hours (`sync.consentSecs`) and lets the settlement batch debit the wallet during that time.
- **A browser wallet** (`BrowserWalletSigner`) signs once per session: one prompt approves a
  throwaway key kept in `localStorage`, and that key signs each call. See
  [the session](../reference/sealing-fetch.md#the-browser-session).

Sync calls need a key wallet, or a browser wallet that is one. A smart account cannot make sync
calls; it can still deposit, run jobs and withdraw. When the balance does not cover the call,
the `openai` client throws `APIConnectionError` whose `cause` is a
[`TopUpRequired`](../reference/errors.md#topuprequired) naming the top-up URL, after its retries;
set `maxRetries: 0` to have it at once.

`syncEndpoint` answers the cheapest provider, in one request. To choose, name one or set rate
ceilings; with no ask left it raises `ValidationError` (`no_sync_ask`):

```ts
const sync = await new Client({ signer }).syncEndpoint("moonshotai/kimi-k3.1-pro:mxfp4", {
  provider: 3,
  maxRateIn: "0.40",
  maxRateOut: "2.00",
});
```

`client.syncEndpoints()` lists every model's sync endpoints in one request, each with the
model's `contextLength`, `maxOutputTokens`, `inputModalities` and `supportedParameters`
(`null` where the catalog states none).

`syncFetch` holds the rates and protocol fee from when `syncEndpoint` answered. If either rises,
calls are answered `402` `invalid_payment` until the app calls `syncEndpoint` again and builds a
new `syncFetch`.

## What is not available

- `stream: true` on the sealed surface, on create or retrieve: a sealed result is one object
  delivered at settlement. Streaming is the [sync endpoint](#stream-from-a-sync-endpoint)'s.
- `metadata` on a response: a caller-chosen identifier would link your jobs across providers.
- Chat Completions, audio, images, moderations, file uploads and every other route outside the
  short forwarded list.

All of these are refused with a `400` before the request body is read. The complete behaviour,
including the forwarded routes and error mapping, is in the
[sealingFetch reference](../reference/sealing-fetch.md).
