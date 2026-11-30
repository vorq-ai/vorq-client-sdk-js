---
title: Errors
description: The VorqError hierarchy, what raises each class, and the job end causes JobFailed reports.
---

Every error the SDK raises about a network, protocol or wallet condition descends from
`VorqError`, and every class below is exported:

```ts
import { VorqError } from "@vorq-ai/client-sdk";

try {
  await client.submit({ model, input, provider: 7 });
} catch (error) {
  if (error instanceof VorqError) console.error(error.name, error.type, error.statusCode, error.requestId);
  else throw error;
}
```

```
VorqError                  # base; .type, .code, .statusCode, .requestId
├── AuthenticationError    # 401: a missing or refused SIGN-IN-WITH-X header
├── TransportError         # the request never became a response; .cause
├── NotFoundError          # 404: unknown job, file, model or batch id
├── StateConflictError     # 409: illegal state change, e.g. cancelling a claimed job
├── ValidationError        # 400, and every local refusal before a request
├── VerificationError      # attestation evidence failed verification
│   └── EscrowKeyUnverified  # an open order could not be sealed to a verified escrow key
├── ResultIntegrityError   # a settled job's result cannot be read as a result
├── WaitTimeout            # a wait ran out; .jobId
├── JobFailed              # a job ended failed or cancelled; .errorType, .jobId
├── BatchFailed            # a batch's input file was refused; .batchId
├── InsufficientBalance    # autoDeposit is off and the balance is short; .balance, .required, .shortfall
├── TopUpRequired          # a sync endpoint's 402: the balance does not cover the call; .topupUrl, .available, .lock
├── ContainerError         # a malformed sealed container; .fault
├── DerivedKeyMismatch     # a wallet derived a different result key for the same address
├── NoWalletError          # the wallet exposed no account
└── WalletRejectedError    # the user dismissed a wallet prompt
```

## `VorqError`

| Member | Type | Meaning |
| --- | --- | --- |
| `type` | `string \| null` | The error type from the response body (`error.type`), or a local one. |
| `code` | `string \| null` | The response body's `error.code`, which tells refusals of one type apart, or `null`. |
| `statusCode` | `number \| null` | The HTTP status, or `null` for a local error. |
| `requestId` | `string \| null` | The `x-request-id` response header. Include it in bug reports. |

A coordinator error maps by status: `400` → `ValidationError`, `401` → `AuthenticationError`,
`404` → `NotFoundError`, `409` → `StateConflictError`. Any other status (`403`, `429`, `5xx`, …)
is a plain `VorqError` with its `statusCode`.

Codes worth branching on:

| Class | `code` | Meaning |
| --- | --- | --- |
| `AuthenticationError` | `invalid_sign_in` | The sign-in header was missing, expired, for another domain or chain, or did not verify. A client with a signer has already re-signed once; a client with only a pre-signed `signInHeader` never re-signs. |
| `StateConflictError` | `wallet_not_deployed` | A contract wallet with no code yet: it can sign in, but cannot deposit or order until it is deployed. |
| `StateConflictError` | `owner_exiting` | The wallet requested a withdrawal: new orders and batch lines are refused until its whole balance is paid out at `Balance.exitAt`. |
| `VorqError` (`503`) | `owner_code_read`, `owner_signature_read`, `sign_in_read` | The coordinator could not read the chain to check a signature. Retryable. |
| `ValidationError` | `result_key_required` | Local: the signer derives no result key and the client was given no `resultKey` or `cipher`. |

## Classes

- **`TransportError`**: DNS, refused connection, TLS, timeout or abort. The original error is on
  `.cause`. Never retried automatically.
- **`ValidationError`**: a `400`, and every local refusal: a submission without signer and cipher,
  a gated request with neither a signer nor a `signInHeader`, a contract-wallet signer with no
  `resultKey`,
  a malformed rate or unit count, a param the model's schema refuses, a reasoning budget that
  consumes the whole output cap, a reference asset over a limit, `confidential: true` without a
  verifier, a cancel without a wallet or with a drifted clock, an invalid batch window or line.
- **`VerificationError`**: evidence that does not verify, or a provider with no published key.
- **`EscrowKeyUnverified`**: raised before anything is posted when an open order has no verifier
  or the escrow key fails verification (the underlying error is on `.cause`).
- **`ResultIntegrityError`**: a `completed` job that names no result, bytes that are not a
  result or do not open with this client's key, or a frame that is not valid base64.
- **`WaitTimeout`**: `.jobId` is the job (or batch) id, so you can re-attach. Timing out cancels
  nothing.
- **`BatchFailed`**: `.batchId`. Per-line failures are `JobError` values, not exceptions.
- **`InsufficientBalance`**: see [below](#insufficientbalance).
- **`ContainerError`**: `.fault` is `"too_short"`, `"bad_version"` or `"commitment_mismatch"`.
- **`NoWalletError`**, **`WalletRejectedError`**: from `BrowserWalletSigner`.

## `JobFailed`

`.errorType` is the job's end cause. Branch on it, not on the status:

| `.errorType` | Status | Meaning |
| --- | --- | --- |
| `provider_fail` | `failed` | The provider reported it could not deliver. |
| `reclaim` | `failed` | A provider claimed it and did not settle within the window. |
| `cancelled` | `cancelled` | You cancelled it. |
| `expired` | `cancelled` | No provider claimed it before it expired. |

An end cause this release does not know falls back to the status.

## `InsufficientBalance`

Raised by `submit` and `batches.submit` on a client built with `autoDeposit: false` when the
prepaid balance does not cover the job (or the batch's summed lock). Nothing was posted,
uploaded or deposited. `.type` is `"insufficient_balance"`, `.statusCode` is `null`, and three
members are USD decimal strings:

| Member | Meaning |
| --- | --- |
| `balance` | What the wallet has available. |
| `required` | What the submission locks. |
| `shortfall` | `required − balance`: what `client.deposit(shortfall)` has to credit. |

```ts
import { InsufficientBalance } from "@vorq-ai/client-sdk";

const client = new Client({ signer, autoDeposit: false });
try {
  await client.submit({ model, input });
} catch (error) {
  if (error instanceof InsufficientBalance) {
    await client.deposit(error.shortfall);   // one wallet prompt, then submit again
  } else throw error;
}
```

## `TopUpRequired`

Thrown by [`syncFetch`](./sealing-fetch.md#syncfetch) when a provider's sync endpoint
answers `402` because the wallet's available balance does not cover the call's lock. Nothing
was charged, and nothing is paid by the SDK. `.type` and `.code` are `"insufficient_funds"`,
`.statusCode` is `402`.

| Member | Meaning |
| --- | --- |
| `owner` | The wallet. |
| `available` | Its available balance, in USD. |
| `lock` | What the call locks, in USD. |
| `topupUrl` | The coordinator's x402 top-up door for this wallet; an `exact` payment there credits the balance. |

The `openai` package retries an error thrown by its `fetch` (two retries by default), then
reports it as `APIConnectionError`, with the `TopUpRequired` as `cause`; a rejected wallet prompt
in `syncFetch` arrives the same way. Set `maxRetries: 0` on the `openai` client to have it at
once instead of after its retries.

## Plain `Error`

Programming mistakes raise a plain `Error`, not a `VorqError`, so a `catch` for network
conditions does not hide integration bugs: no key for `PrivateKeySigner`, a key of the wrong
length or a non-hex string, an unknown `Verifier` mode or invalid option, `encrypt` on a
`SealedBoxCipher` with no recipient, and passing both `client` and other options to
`sealingFetch`.
