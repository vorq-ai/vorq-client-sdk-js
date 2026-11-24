---
title: Pricing and payment
description: How rates, unit counts, the cap and the prepaid balance fit together.
---

Every order states its own price. You name the most you will pay for each side of the job, and
the order signs the ask of a provider at or under it.

## Cap what you pay

The simplest order names one ceiling and no provider:

```ts
const handle = await client.submit({
  model: "moonshotai/kimi-k3.1-pro:mxfp4",
  input: "Summarize the plot of Hamlet in three bullet points.",
  maxRateIn: "1.5",       // never more than $1.50 per 1M input tokens
});
```

`maxRateIn` protects you from being overcharged: the order never signs an input rate above it,
whatever providers are asking when it is posted, and when a provider asks less you pay that. It
caps the input side only; the output side pays the matched provider's ask unless you name
`maxRateOut` too. This matters most in a [batch](../guides/submit-a-batch.md), where every line
is signed and priced in one call.

Set it too low and no provider matches: the order
[rests](../reference/submit.md#how-the-rates-are-chosen) and may expire without being served.

## Rates are USD per 1M units

A rate is **USD per 1 000 000 units of work**, written as a decimal string: `"0.05"` is five
cents per million units. A unit of work is a token for text and embeddings, a pixel for images
and a pixel-second for video.

Every amount the SDK takes or returns is a USD decimal string: ASCII digits, an optional
fraction, no sign, exponent or leading zeros. A `number` or `bigint` rate is refused, and so is
a fraction finer than the payment token carries (6 digits for a 6-decimal token); it is never
rounded. The chain signs atomic token units, and the SDK converts at the token's `decimals`
from `client.chainContext()`: `"0.05"` is `50000` at 6 decimals.

`maxRateIn` and `maxRateOut` are **ceilings**, each optional. `submit` asks the coordinator for
the live asks within them and signs the first one's own rates, so you pay the ask and never
more than a ceiling. A side you leave out has no ceiling: you pay the provider's ask there,
whatever it is. When no provider is within the ceilings the order
[rests](../reference/submit.md#how-the-rates-are-chosen) at them instead.

## Two sides, two unit counts

The order signs two rates, `rateIn` and `rateOut`, and two unit counts the SDK derives from the request
before sealing:

- **`units_in`**: the most input the job may bill. For text and embeddings, the byte length of
  the canonical JSON input: a ceiling that sits above the model's own prompt count, chat
  template included, for anything but a few-word prompt. Each image part adds 32,768, inline
  or by URL, since an image's token count has nothing to do with its bytes. For image and video, the reference
  assets you attach, in pixel-seconds.
- **`units_out`**: the most output the job may bill. For text, the output-token ceiling you set;
  for images, pixels per image times the image count; for video, frame pixels times seconds.

The exact rules are in [Units](../reference/submit.md#units). `unitsOut` on `submit` overrides
the derived output count.

## The cap and the payment

The signed terms fix the most a job can cost, its **cap**:

```
cap = ceil((rateIn × units_in + rateOut × units_out) / 1 000 000)     (at least 1)
```

The chain computes this in atomic units, so the cap is at least one atomic unit
(`"0.000001"` USD for a 6-decimal token).

Settlement charges what the job used, never more than the cap:

```
charge = ceil(((promptTok − cachedTok) × rateIn
              + cachedTok × rateInCached
              + completionTok × rateOut) / 1 000 000)            (at least 1)
```

`promptTok` is the model's own prompt count, at most `units_in`; for media it is the declared
reference units. `cachedTok` is the part of the prompt the model served from its cache, billed at
`rateInCached`, which is never above `rateIn` (0 when the model reports none, always 0 for media).
`completionTok` is the delivered output, at most `units_out`.

At submission the coordinator quotes the **amount** the job locks, in USD. For a batch the client
computes the same amount per line itself:

```
amount = cap + floor(cap × feeBps / 10 000) + gas fee
```

`feeBps` is the protocol fee from `client.chainContext()`, and the gas fee comes from the quote.

## The prepaid balance

Jobs are paid from a balance the JobRegistry holds for your wallet. A deposit is a gasless
EIP-3009 `ReceiveWithAuthorization` in the deployment's USDC token, payable only to the job
registry and single-use by its random nonce; the coordinator relays it, so **the wallet never
needs ETH**. Each deposit pays a flat deposit fee, credited to the relayer that lands it; the
rest is your balance.

```ts
const funds = await client.balance();   // { balance, reserved, available, depositFee, exitAt, owner }
await client.deposit("10");             // signs $10 + the deposit fee; $10 is credited
const call = await client.requestWithdrawCall(); // a transaction your wallet sends
```

`reserved` is what your open orders will lock when a provider claims them; `available` is the
rest, what a new submission can use.

A withdrawal takes the whole balance; there is no partial withdrawal. Your wallet sends
`JobRegistry.requestWithdraw()` itself, so it needs a little ETH on Base for gas. 24 hours later
the coordinator pays the whole balance to the wallet, and `exitAt` shows when. Until then new
orders are refused (`409 owner_exiting`). See
[The prepaid balance](../reference/client.md#the-prepaid-balance).

You rarely deposit by hand. When the quote says the available balance is short, it names the
deposit to make first, the shortfall plus the deposit fee, and `submit` signs one deposit
authorization for exactly that value before it posts the job. A batch checks its summed lock
against `balance()` before the upload and deposits any shortfall once. Build the client with
`autoDeposit: false` to decide yourself: a short balance then raises `InsufficientBalance`,
carrying `balance`, `required` and `shortfall` as USD strings, and nothing is posted.

A quote whose non-zero `deposit` is not above `deposit_fee` or is above `amount + deposit_fee` is
refused.

Nothing moves while the order is open. The chain locks the amount from your balance when a
provider claims the job, and job rows report the gas fee it used as `gas_fee` and the protocol
fee settlement took as `fee` (`"0"` until the job settles). How the job ends decides who keeps
what:

| Ending | Provider | Treasury | Relayer of the claim | Back to your balance |
| --- | --- | --- | --- | --- |
| Settled | the charge | `floor(charge × feeBps / 10 000)` | gas fee | the rest |
| Provider failed, or reclaimed after the window | nothing | nothing | gas fee | cap + protocol fee on the cap |
| Cancelled or expired while open | nothing | nothing | nothing | nothing was locked |

## What a result reports

Each result's `.cost` is the charge formula above, computed locally from the counts and rates the
job settled on (the job row's `prompt_tok`, `cached_tok`, `completion_tok`, `rate_in`,
`rate_in_cached` and `rate_out`), as an exact decimal string in **USD**, never rounded. It covers the rate charge only; the protocol fee and
gas fee are not included. They are reported separately as `.fee` (the protocol fee settlement
took) and `.gasFee`, both USD strings.

## Finding a price

`client.asks({ model })` lists each provider's published rates per window. It takes the model's
integer id (`Number(model.vorq.model_id)` from `client.models.list()`), not its name. See
[Chain and market reads](../reference/chain-and-market.md).
