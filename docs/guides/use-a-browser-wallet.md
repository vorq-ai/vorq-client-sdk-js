---
title: Use a browser wallet
description: Discover the user's wallets, connect one, and submit jobs from a web page.
---

In a browser the user's own wallet signs, and pays from its prepaid balance. Everything on the package's main entry runs
unchanged in the page; only the signer differs from Node.

## Discover and connect

Every installed wallet announces itself over EIP-6963, so `discover()` returns a **list**. With
one wallet, take it; with several, let the user choose.

```ts
import { BrowserWalletSigner } from "@vorq-ai/client-sdk";

const wallets = await BrowserWalletSigner.discover();
if (wallets.length === 0) throw new Error("no wallet found");

// More than one? Show `info.name` and `info.icon` and let the user pick.
for (const wallet of wallets) console.log(wallet.info.name, wallet.info.rdns);

const signer = await BrowserWalletSigner.from(wallets[0]); // prompts eth_requestAccounts
console.log(signer.address, signer.info.name);
```

- `discover()` listens for announcements for 100 ms by default (`{ timeoutMs }` changes it).
- If no wallet announces itself but `window.ethereum` exists, that injected provider is returned
  as the only entry, named `"Injected Wallet"` with `rdns: "unknown"`.
- `from()` binds the signer to the first account the wallet returns. A dismissed prompt raises
  `WalletRejectedError`; a wallet with no account raises `NoWalletError`.

## Switch to the right chain

The sign-in header, every order and every deposit are bound to the deployment's chain id. Wallets generally refuse to sign typed data for a chain other than the one
they are switched to, and the SDK does not switch networks for you. Read the chain id from the
coordinator and switch first:

```ts
import { Client } from "@vorq-ai/client-sdk";

const baseUrl = "https://api.vorq.co";
const { chainId } = await new Client({ baseUrl }).chainContext(); // no wallet needed for this read
await wallets[0].provider.request({
  method: "wallet_switchEthereumChain",
  params: [{ chainId: `0x${chainId.toString(16)}` }],
});
```

## Build the client

```ts
import { Verifier, deriveResultCipher } from "@vorq-ai/client-sdk";

const client = new Client({
  baseUrl,
  signer,
  cipher: await deriveResultCipher(signer), // one signing prompt
  verifier: new Verifier(baseUrl),          // only needed for open orders
});
```

`deriveResultCipher` asks for one `personal_sign` signature over a fixed message and derives the
result key from it. The same wallet always derives the same key, so results stay readable after a
reload or on another device, and there is nothing else to store. See
[Sealing and keys](../concepts/sealing-and-keys.md#the-result-key).

A wallet derives its result key only if its signatures are plain ECDSA recovering to its own
address. Anything else — a **contract wallet**, deployed or not — makes `deriveResultCipher` raise
`ValidationError` (`result_key_required`): an account with code is refused before the prompt
(`eth_getCode`; an EIP-7702 delegation still counts as a key), and a smart wallet not yet deployed,
which has no code, is refused once it has signed. Generate a key, keep it, and pass it instead;
clearing the page's storage loses every result sealed to it:

```ts
import { generateResultKey } from "@vorq-ai/client-sdk";

const slot = `vorq.resultKey.${signer.address}`;
const resultKey = localStorage.getItem(slot) ?? generateResultKey();
localStorage.setItem(slot, resultKey);
const client = new Client({ baseUrl, signer, resultKey });
```

A page that already holds the wallet's sign-in header can tell which path applies without a
prompt: `await signInSignedByKey(header)` is `true` when the header's signature is 65 bytes and
recovers to its address (derive), `false` otherwise (generate).

## Sign in

The account doors (balance, deposits, files, batches) need the x402 Sign-In-With-X
header. The client signs it with `personal_sign` on the first such request: an EIP-4361 message
naming the page's own origin, so the wallet shows no domain warning, valid for one hour. To keep
the sign-in across a reload within that hour, store `client.signInHeader` and pass it back as the
`signInHeader` option:

```ts
await client.signIn();                                         // one prompt
sessionStorage.setItem("vorq.signIn", client.signInHeader!);

// after a reload:
const restored = new Client({
  baseUrl, signer, cipher,
  signInHeader: sessionStorage.getItem("vorq.signIn") ?? undefined,
});
```

The coordinator accepts a sign-in only for a domain in its `SIWX_DOMAINS` list. The hosted API lists its own host, its private network host and `vorq.co`, and
nothing else: **a page served from any other origin cannot sign in to the hosted API.** Its
balance, deposit, file and batch calls are refused with `AuthenticationError`
(`invalid_sign_in`).

## Let the user fund the balance

By default `submit` tops up a short balance by itself, which adds a deposit prompt to that
submission. An app that wants the user to deposit explicitly builds the client with
`autoDeposit: false` and offers a deposit when a submission comes back short:

```ts
import { InsufficientBalance } from "@vorq-ai/client-sdk";

const client = new Client({ baseUrl, signer, cipher, autoDeposit: false });
try {
  await client.submit({ model, input });
} catch (error) {
  if (!(error instanceof InsufficientBalance)) throw error;
  // error.balance, error.required, error.shortfall: USD strings for the UI
  await client.deposit(error.shortfall);   // on the user's click
}
```

`client.balance()` reads `available` for a balance display.

## Withdraw

A withdrawal takes the whole balance; there is no partial withdrawal. The owner's own wallet
sends the request, `JobRegistry.requestWithdraw()`, with no signature and no coordinator in
between, so it needs a little ETH on Base for gas. `client.requestWithdrawCall()` builds it:

```ts
const call = await client.requestWithdrawCall(); // { to, data, value: 0n }
await wallets[0].provider.request({
  method: "eth_sendTransaction",
  params: [{ from: signer.address, to: call.to, data: call.data, value: "0x0" }],
});
```

With viem, `walletClient.sendTransaction(call)` sends the same thing. 24 hours later the
coordinator pays the whole balance to the wallet; `(await client.balance()).exitAt` shows when.
Until then new orders are refused with `409 owner_exiting`. If nothing has paid it after
`exitAt`, the wallet sends the payout itself: `client.withdrawCall(signer.address)`, sent the
same way.

## What the user is asked to sign

| When | Prompt |
| --- | --- |
| `BrowserWalletSigner.from()` | Connect (`eth_requestAccounts`). |
| `deriveResultCipher()` | `personal_sign` over a fixed message, on every call. |
| The first balance, deposit, file or batch request | `personal_sign` over the sign-in message. Repeated a minute before the hour runs out. |
| Each `submit` | `Order` typed data; when the balance is short, `ReceiveWithAuthorization` typed data too (the deposit). A re-quote that names a new deposit asks for one more. |
| `client.deposit(amount)` | `ReceiveWithAuthorization` typed data (the deposit). |
| Sending `client.requestWithdrawCall()` | A transaction (`eth_sendTransaction`), paid in ETH gas. |
| Each `handle.cancel()` | `Cancel` typed data. |
| The first sync call through `syncFetch` | `SyncKey` typed data: one [session](../reference/sealing-fetch.md#the-browser-session), renewed when half its 72 hours is left. |

Any prompt the user dismisses raises `WalletRejectedError` and sends nothing further.

## Store job ids across reloads

A page reload loses the handle but never the job. Save the id as soon as `submit` returns:

```ts
const handle = await client.submit({ model, input, sla: "async", maxRateIn, maxRateOut, provider });
localStorage.setItem("vorq:pending", handle.id);

// after a reload:
const jobId = localStorage.getItem("vorq:pending");
if (jobId !== null) {
  const result = await client.job(jobId).result();
}
```

See [Persist and resume jobs](./persist-and-resume-jobs.md).

## Browser specifics

- **CORS.** A page on another origin needs the coordinator to allow that origin.
- **Retries.** Automatic retries depend on the `x-vorq-retryable` response header, which a
  cross-origin page can read only if the coordinator exposes it.
- **Cancel clock check.** Before signing a cancel, the SDK compares your clock with the
  coordinator's `Date` header. Cross-origin, that header is not readable unless exposed, so the
  local check is skipped and the chain enforces its ±600 s bound on its own.
- **No environment.** `PrivateKeySigner` cannot read `$VORQ_WALLET_KEY` in a page; use
  `BrowserWalletSigner`.
- **Result bytes** are read from a content-addressed storage gateway, not from the coordinator.
  See [Client reference](../reference/client.md#reading-result-bytes).
