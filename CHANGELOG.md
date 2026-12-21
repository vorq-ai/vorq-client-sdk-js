# Changelog

All notable changes to `@vorq-ai/client-sdk` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Versioning

Semver, with two points spelled out:

- **`0.x` means the public surface can change in a minor release.** The surface is exactly
  what `@vorq-ai/client-sdk` exports.
- **Deep imports are not covered at any version.** Reaching past the package's exports into
  `dist/` is reaching into an implementation.

Every release bumps the patch version (`0.2.0`, `0.2.1`, …), so the `^0.2.0` range that
`npm install` records picks up each one. A breaking change bumps the minor (`0.3.0`), which a
`^0.2.x` range does not take.

## [0.4.4] — 2026-12-21

### Changed

- A sync call's input units no longer count the inline data of a user message's images:
  `units_in` is the body's bytes as sent, plus the per-image units, less the inline base64 data
  URL of each `image_url` part, `image_url.url`, in a user message's content. Image data
  anywhere else or in any other spelling stays counted as bytes. The signed `cap` for a call carrying such images drops to match the endpoint's lock. A
  job's `units_in` is unchanged.

## [0.4.3] — 2026-12-21

### Changed

- Releases are published from CI by npm trusted publishing, with no stored npm token. No change
  to the code.

## [0.4.2] — 2026-12-21

### Added

- `client.syncEndpoints()`: every sync endpoint on the network in one request
  (`GET /v1/sync/models`, every page read), one `SyncEndpoint` per model and provider, models
  by name and each model's providers cheapest first.
- `SyncEndpoint` gains the model's `contextLength`, `maxOutputTokens`, `inputModalities` and
  `supportedParameters`, each `null` where the catalog states none. `ModelRecord.vorq` types
  the same four fields (`context_length`, `max_output_tokens`, `input_modalities`,
  `supported_parameters`).

### Changed

- `client.syncEndpoint(model, options)` makes one request, `GET /v1/sync/models?model=…`, in
  place of four (`/evm/chain`, the model list, the asks and the provider record). The
  signature, the options and the ranking are unchanged. The coordinator answers only asks whose
  provider lists an endpoint, so the `no_sync_ask` refusal "… lists an endpoint" is gone: a
  model with no such ask raises "no provider lists a sync ask for …".
- `submit`'s market probe names the model by name, and the coordinator answers its numeric
  `model_id` with the candidates; the order signs that id. A submission no longer reads
  the model list for the model's id: probe, provider record, quote and post (the params check
  reads the catalog once, cached five minutes; `validateParams: false` skips it). An unknown or disabled name raises `NotFoundError`
  (`model_not_found`); a probe answer without a numeric `model_id` raises `ValidationError`.

## [0.4.1] — 2026-12-03

### Added

- The sync tier: a provider's own OpenAI-compatible endpoint, called directly and paid from the
  prepaid balance. `client.syncEndpoint(model)` answers the cheapest provider listing a sync ask
  for the model with an endpoint (`SyncEndpoint`: `url`, `providerId`, `model`, `modelId`,
  `rateIn`, `rateInCached`, `rateOut`, `chain`, `consentSecs`), or raises `ValidationError`
  (`no_sync_ask`). `{ provider }` takes only that provider's ask, and `{ maxRateIn, maxRateOut }`
  pass over asks above them (`SyncEndpointOptions`). `consentSecs` is `GET /evm/chain`'s
  `sync_consent_secs`; without it, `ValidationError`.
- `syncFetch(endpoint, { signer })`: a `fetch` for the stock `openai` package. Each request with
  a body carries a typed `SyncCall` (`owner`, `provider`, `cap`, `expiry`, `nonce`) in the x402
  v2 `PAYMENT-SIGNATURE` header, a payment under the scheme `vorq-balance` whose `amount` is the
  cap: the most that call may debit, fee included. A key wallet signs each call; its signature is
  valid for 72 hours, during which the settlement batch may debit the wallet. A browser wallet
  signs one `SyncKey` per session (one prompt) for a throwaway key kept in `localStorage`, which
  signs each call; the session is renewed when less than half its life plus ten minutes is
  left. Either way the wallet can spend its whole balance. Sync calls need a key wallet or a
  browser wallet that is one: a smart account cannot make sync calls (it can still deposit, run
  jobs and withdraw). A `402` naming a top-up URL raises `TopUpRequired` (`owner`, `available`,
  `lock`, `topupUrl`); any other answer, other `402`s included, is returned as it came.
- `Signer.signSyncCall(call, ctx)` on every signer, the optional `Signer.signSyncKey(key, ctx)`
  (on `BrowserWalletSigner`), and the `SyncCall` and `SyncKey` types.
- The `sync` tier alias (window `0`). `Ask` gains `tier`; `ProviderRecord` gains `endpoint`.

### Changed

- `submit` and `sealLine` refuse a zero-length window (`"sync"`, `"0s"`) with
  `ValidationError` before anything is sent: sync is not a job tier.

## [0.4.0] — not published; shipped in 0.4.1

### Changed

- **Breaking:** sessions are gone. A gated door (`/v1/balance`, `/v1/deposits`, `/v1/files`,
  `/v1/batches`) carries the x402 `SIGN-IN-WITH-X` header
  (CAIP-122, EIP-4361 text) signed with `personal_sign`; every other route goes out unsigned.
  A header lives `signInTtlSeconds` (default 300, 3600 for `BrowserWalletSigner`, at most
  3600), is re-signed a minute before it expires, and is re-signed once on a
  `401 invalid_sign_in`. Removed: `mintSessionToken`, `Client.fromSessionToken`,
  `Client.sessionToken`, `Client.ensureSession`, the `sessionToken` option and
  `Signer.signNonce`. Added: `signInHeader()`, `Client.signIn()`, the `Client.signInHeader`
  getter and the `signInHeader` option (a pre-signed header for a keyless process).
- **Breaking:** `Order` signs `owner` as its first member, filled in by the signer. Matches the
  redeployed JobRegistry.
- **Breaking:** a withdrawal is a full-balance exit the owner requests itself.
  `client.withdraw(amount)`, `Signer.signWithdraw`, the `Withdraw` typed data and
  `POST /v1/withdrawals` are removed. `client.requestWithdrawCall()` builds
  `JobRegistry.requestWithdraw()` for the owner's wallet to send (it pays ETH gas); 24 h later
  the whole balance is paid to the owner, and new orders are refused meanwhile
  (`409 owner_exiting`). `client.withdrawCall(owner)` builds `JobRegistry.withdraw(owner)`, the
  payout anyone may send once the exit time has passed. Both answer `{ to, data, value: 0n }`;
  nothing is signed or sent. There is no partial withdrawal.
- **Breaking:** `Signer` gains `derivesResultKey()` and the optional `signInOrigin()`.
  `BrowserWalletSigner` signs in to the page's origin. A wallet derives its result key only if
  its signature is plain ECDSA recovering to its own address: `BrowserWalletSigner` refuses
  code other than an EIP-7702 delegation before the prompt, and `deriveResultCipher` refuses a
  signature that is not 65 bytes or recovers to another address (an undeployed smart wallet)
  after it, both with `result_key_required`.
- `balance()` sends no `owner`: the coordinator answers for the signed-in wallet.
- **Breaking:** `Balance` gains `exitAt` (`Date | null`): when a requested withdrawal pays out.

### Added

- `AccountSigner` over any viem account, smart accounts included; owner signatures of any
  length.
- `generateResultKey()` and the `resultKey` option. A signer that derives no result key (a
  contract wallet, any `AccountSigner`) raises `ValidationError` (`result_key_required`)
  without one.
- `signInSignedByKey(header)`: whether a `SIGN-IN-WITH-X` header's signature is 65 bytes and
  recovers to its address, so a page tells a deriving wallet from one that needs
  `generateResultKey()` without a prompt.
- The `WithdrawCall` type, the answer of `requestWithdrawCall()` and `withdrawCall(owner)`.

## [0.3.1] — 2026-11-19

### Changed

- An image in a text request adds 32,768 to `units_in`, inline or by URL, so the order covers
  the model's image tokens. A text request carrying audio, video or file parts, or more than 64
  images, raises `ValidationError` before signing.

## [0.3.0] — 2026-11-19

### Changed

- **Breaking:** jobs are paid from a prepaid balance held by the JobRegistry. A submission no
  longer signs a payment: the complete `POST /v1/jobs` sends `amount` (what the job locks at
  claim) and no `auth_sig`. The `402`/`409` quote carries `amount`, `balance`, `deposit` and
  `deposit_fee` (USD strings) and no `authorization` block; a quote whose non-zero `deposit` is
  not above `deposit_fee` or is above `amount + deposit_fee` is refused.
- **Breaking:** when the quote's `deposit` is above zero, `submit` first signs one gasless
  deposit authorization for exactly that value and sends it to `POST /v1/deposits`; a `409`
  re-quote does the same inside the existing attempt cap. The wallet never needs ETH.
- **Breaking:** batch lines carry `amount` and no `auth_sig`. Before the file is uploaded the
  lines' summed lock is checked against `balance()` and any shortfall is deposited once.
  `payLine` is synchronous and signs nothing.
- **Breaking:** `Signer.signPaymentAuthorization` is replaced by
  `signDepositAuthorization(amount, nonce, validBefore, ctx)` (random 32-byte nonce, one-hour
  deadline when the client signs it).

### Added

- `ClientOptions.autoDeposit` (default `true`). With `false`, a short balance raises
  `InsufficientBalance` (`balance`, `required`, `shortfall` as USD strings, `type`
  `insufficient_balance`) before anything is posted or uploaded.
- `client.balance()` (`GET /v1/balance`), `client.deposit(amount)` (`POST /v1/deposits`, signs
  `amount` plus the deposit fee) and `client.withdraw(amount)` (`POST /v1/withdrawals`), each
  answering a `Balance`: `owner`, `balance`, `reserved`, `available`, `depositFee`.
- `Signer.signWithdraw(amount, issuedAt, ctx)` over `Withdraw(uint128 amount,uint64 issuedAt)`
  on the JobRegistry's domain.
- `VorqError.code` (`string | null`), the wire `error.code`. A withdrawal over `available` is a
  `StateConflictError` with `code` `insufficient_balance`.

## [0.2.3] — 2026-11-18

### Added

- `Ask.rateInCached`: the provider's listed rate for cached input on each `asks()` row, USD per
  1M units, at most `rateIn` (equal to it when the provider lists no discount).

## [0.2.2] — 2026-11-18

### Changed

- **Breaking:** text and embedding `units_in` is the byte length of the canonical JSON input
  (was one unit per four bytes). It is a ceiling: settlement bills the model's own prompt count
  under it and refunds the rest.
- **Breaking:** `.cost` is the chain's charge off the job row's settled counts,
  `((promptTok − cachedTok) × rateIn + cachedTok × rateInCached + completionTok × rateOut) / 1 000 000`,
  for every result type. A job row or batch line without `prompt_tok`, `cached_tok` and
  `completion_tok` is refused.

### Added

- `promptTok`, `cachedTok`, `completionTok` and `rateInCached` on `TextResult`, `MediaResult`
  and `EmbeddingResult`.

## [0.2.1] — 2026-11-18

### Changed

- The network runs on Base mainnet. The docs describe funding a wallet with USDC on Base, and
  the examples use `moonshotai/kimi-k3.1-pro:mxfp4`. Model ids carry a precision suffix.
  No code change.

## [0.2.0] — 2026-10-19

The first stable release. Releases are stable from here, one patch per release; `1.0.0` still
waits on the cross-language round trip against the Python SDK being green in CI.

### Changed

- **Breaking:** `batches.submit`'s `providers` is an allow-list, and the options are optional.
  Lines are planned only onto the listed providers, cheapest first; `provider` in a line's body
  restricts that line to exactly that provider and overrides the list. A restricted line never
  rests: if any cannot be placed, the whole batch raises `ValidationError` before anything is
  signed. `{ providers: [] }` is refused; an unrestricted line the plan cannot place rests as an
  open order, which needs a `verifier`. Resting lines are no longer spread round-robin.

### Added

- `SealLineArgs.memo` (`SealMemo`): a batch reads each distinct provider's registry record and
  each model's id once per submit, not once per line.
- `ProviderRecord.name`: the provider's curated display name, or `null`.

### Removed

- **Breaking:** `client.floors()` and the `Floor`, `FloorBook` and `SlaWindow` types. The
  coordinator no longer serves `GET /evm/asks/floors`; `submit` and `batches.submit` price
  orders from the market themselves, and `client.asks()` lists each provider's rates.

## [0.1.0-rc.3] — 2026-10-07

### Changed

- Waiting on a batch, or on a single `24h` job, now polls once a minute for the first 15
  minutes of the wait, every 3 minutes for the rest of the first hour, and every 10 minutes
  after that. It used to poll once a minute throughout. Windows under 24 hours are unchanged.

## [0.1.0-rc.2] — 2026-10-07

### Changed

- **Breaking:** `rateIn` / `rateOut` on `submit` are now `maxRateIn` / `maxRateOut`, and
  `rate_in` / `rate_out` on batch lines and in the `vorq` block of `sealingFetch` are now
  `max_rate_in` / `max_rate_out`. The old names are not accepted.
- The two are ceilings: an order signs the ask of the first provider within them and never
  more. Each is optional, and a side left out has no ceiling.
- An order no provider is within rests at its ceilings. With one ceiling named, the other side
  rests at the market rate, the cheapest live ask's. It used to be signed as zero, which no
  provider claims.
- An order with ceilings and no `provider` is matched to a provider when one is within them;
  it used to rest as an open order regardless.
- Every batch line is planned within its ceilings before sealing; `providers` spreads only the
  lines that rest, and a batch needs a `verifier` only when a line would rest open.
- **Breaking:** `sealLine` requires `rateIn` and `rateOut`: the rates the order signs.

## [0.1.0-rc.1] — 2026-10-01

Initial public release.
