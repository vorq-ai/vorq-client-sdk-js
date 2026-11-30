---
title: Signers and ciphers
description: The Signer and Cipher interfaces, PrivateKeySigner, AccountSigner, BrowserWalletSigner, SealedBoxCipher, result keys and deriveResultCipher.
---

## Interfaces

```ts
interface Signer {
  readonly address: Address;
  signOrderV2(terms: OrderTerms, ctx: ChainContext): Promise<Hex>;
  signCancel(jobId: Hex, issuedAt: bigint, ctx: ChainContext): Promise<Hex>;
  signSyncCall(call: SyncCall, ctx: ChainContext): Promise<Hex>;
  signSyncKey?(key: SyncKey, ctx: ChainContext): Promise<Hex>;
  signDepositAuthorization(
    amount: bigint, nonce: Hex, validBefore: bigint, ctx: ChainContext,
  ): Promise<Hex>;
  signMessage(message: string): Promise<Hex>;
  derivesResultKey(): Promise<boolean>;
  signInOrigin?(): string;
}

interface SyncCall {
  provider: number;   // the provider id the call goes to
  cap: bigint;        // the most it may debit, fee included, atomic units
  expiry: bigint;     // unix seconds
  nonce: Hex;         // 32 bytes
}

interface SyncKey {
  key: Address;       // the session key's address
  expiry: bigint;     // unix seconds
}

interface Cipher {
  readonly publicKey: string;          // 64 lowercase hex characters, no 0x
  encrypt(data: Uint8Array): Uint8Array;
  decrypt(data: Uint8Array): Uint8Array;
}
```

`Address` and `Hex` are viem's types. `OrderTerms` is built by the client and is not exported.
Every `Signer` method is asynchronous, because a wallet prompt is a promise; `Cipher` is
synchronous.

| Method | Signs |
| --- | --- |
| `signOrderV2` | `Order { owner, c, modelId, slaSecs, rateIn, rateOut, unitsIn, unitsOut, designated, expiresAt }` under `"VORQ Jobs"`, version `"2"`, verifying contract `ctx.jobRegistry`. `owner` is the signer's own address. |
| `signCancel` | `Cancel { jobId, issuedAt }` under the same domain as orders. |
| `signSyncCall` | `SyncCall { owner, provider, cap, expiry, nonce }` under the same domain as orders, `owner` the signer's own address: a key wallet's consent to one [sync call](./sealing-fetch.md#syncfetch). |
| `signSyncKey` | Optional. `SyncKey { owner, key, expiry }` under the same domain as orders, `owner` the signer's own address: consent for a session key to sign sync calls until `expiry`. A signer that has it gets a [session](./sealing-fetch.md#the-browser-session) from `syncFetch`. `BrowserWalletSigner` has it. |
| `signDepositAuthorization` | A deposit: EIP-3009 `ReceiveWithAuthorization` under the payment token's own domain (`ctx.tokenDomain`, `ctx.usdc`): `from` the wallet, `to` `ctx.jobRegistry`, `value` the amount in atomic units, `validAfter` 0, `validBefore` and `nonce` as given. The client passes a random 32-byte nonce and a deadline one hour out. |
| `signMessage` | An EIP-191 `personal_sign` message: the [sign-in header](./client.md#the-sign-in-header)'s EIP-4361 text, and `deriveResultCipher`'s message. |

| Member | Meaning |
| --- | --- |
| `derivesResultKey()` | Whether `deriveResultCipher` may ask to derive this signer's result key, before any prompt: `false` for a deployed contract wallet. `deriveResultCipher` still checks the signature itself. |
| `signInOrigin()` | Optional. The origin a sign-in names, for a signer in a page. Absent, the client signs in to its `baseUrl`. |

Owner signatures (orders, cancels, deposits) may be any length: a contract wallet's
is checked on chain with ERC-1271. `SyncCall` and `SyncKey` are checked by recovery only: sync
calls need a key wallet, or a browser wallet that is one. A smart account cannot make sync calls;
it can still deposit, run jobs and withdraw.

Implement `Signer` yourself only to keep the key elsewhere (a KMS, an HSM, a remote signer). Use a
**dedicated wallet funded with your inference budget, never a main wallet's key**.

## `PrivateKeySigner`

For Node and standalone use. Holds a secp256k1 private key in the process; only signatures and
the address leave it.

```ts
new PrivateKeySigner();                                  // key from $VORQ_WALLET_KEY
new PrivateKeySigner("0x…");                             // explicit; the 0x prefix is optional
new PrivateKeySigner(undefined, { keyEnv: "MY_KEY" });   // key from another variable
PrivateKeySigner.generate();                             // a fresh random wallet
```

`.address` is the wallet address. No key, and no variable set, throws a plain `Error`. In a
browser there is no environment, so the key must be passed; use `BrowserWalletSigner` there.

## `AccountSigner`

Over any viem account with `address`, `signMessage` and `signTypedData`: a local account, or a
smart account from `viem/account-abstraction`, whose signatures the coordinator and the chain
check with ERC-1271 (ERC-6492 for one not yet deployed).

```ts
import { AccountSigner, Client, generateResultKey } from "@vorq-ai/client-sdk";

const signer = new AccountSigner(smartAccount);   // SigningAccount: Pick<LocalAccount, "address" | "signMessage" | "signTypedData">
const client = new Client({ signer, resultKey });  // resultKey from generateResultKey(), kept by you
```

An `AccountSigner` never derives a result key (`derivesResultKey()` is `false`), so its client
needs `resultKey` or `cipher`. A smart account can sign in before it is deployed, but deposits
and orders need its code on chain.

An `AccountSigner` has no sync session: over a wallet-backed account that prompts per signature,
every `syncFetch` call prompts. In a page, use `BrowserWalletSigner`.

## `BrowserWalletSigner`

For browsers, over EIP-6963 discovery and EIP-1193 providers.

```ts
BrowserWalletSigner.discover(options?: { window?: Window; timeoutMs?: number }): Promise<DiscoveredWallet[]>
BrowserWalletSigner.from(wallet: DiscoveredWallet): Promise<BrowserWalletSigner>
signer.address   // the bound account, checksummed
signer.info      // { uuid, name, icon, rdns } as announced by the wallet
```

- `discover()` collects `eip6963:announceProvider` events for `timeoutMs` (default 100 ms) and
  returns one entry per wallet. If none announced itself and `window.ethereum` exists, it
  returns that provider alone, as `{ uuid: "injected", name: "Injected Wallet", icon: "", rdns:
  "unknown" }`. Outside a browser it returns `[]`.
- `DiscoveredWallet` is `{ info, provider }`; `provider` is the wallet's `Eip1193Provider`.
- `from()` calls `eth_requestAccounts` and binds to the first account. No account raises
  `NoWalletError`.
- Typed data is signed with `eth_signTypedData_v4`, messages with `personal_sign`.
- A prompt the user dismisses (EIP-1193 error `4001`) raises `WalletRejectedError`; other wallet
  errors propagate as thrown. An answer that is not a hex signature raises `VorqError`.
- `signInOrigin()` is the page's `window.location.origin`: the sign-in names the page, so the
  wallet shows no domain warning. A realm with no page raises `VorqError`.
- `signSyncKey()` is the one prompt of a `syncFetch` session. The session key it approves is
  kept in `localStorage` and signs each sync call; see
  [the session](./sealing-fetch.md#the-browser-session).
- `derivesResultKey()` reads `eth_getCode` through the wallet: no code, or an EIP-7702
  delegation (`0xef0100` + 20 bytes), answers `true`; any other code (a contract wallet) answers
  `false`, and its client needs `resultKey`. A smart wallet not yet deployed has no code; it is
  refused by its signature in `deriveResultCipher`.
- The signer does not switch networks. See
  [Use a browser wallet](../guides/use-a-browser-wallet.md#switch-to-the-right-chain).

## `SealedBoxCipher`

A Curve25519 sealed-box cipher (libsodium-compatible `crypto_box_seal`): anonymous sender,
authenticated recipient.

```ts
new SealedBoxCipher(privateKey: Uint8Array | string, options?: { recipientPublicKey?: string | Uint8Array })
SealedBoxCipher.generate()                 // random key
SealedBoxCipher.fromSeed(seed: Uint8Array) // deterministic, from the first 32 bytes
cipher.publicKey                           // 64 lowercase hex, no 0x
cipher.privateKeyHex
cipher.setRecipient(key: string | Uint8Array)
cipher.encrypt(data) / cipher.decrypt(data)
```

`decrypt` opens data sealed to this key; the SDK uses it to open results. `encrypt` seals to the
recipient set on the instance and throws until one is set.

The private key is held in a private field: `JSON.stringify` and Node's `console.log` show only
the public key. `privateKeyHex` returns it on request.

## Result keys

```ts
generateResultKey(): string   // 64 hex characters of X25519 private key
```

Results are sealed to the client's result key. **A wallet derives its result key only if its
signatures are plain ECDSA recovering to its own address**: a key signer, and an EOA (or an
EIP-7702 account) in a browser wallet (`deriveResultCipher`). A contract wallet, deployed or not,
cannot: its signature is checked by ERC-1271 or ERC-6492, not recovered, and need not be the same
bytes twice. For one, generate a key once, keep it, and
pass it as `resultKey`: results sealed to it open only with it. A client over a signer whose
`derivesResultKey()` is `false` and with no `resultKey` or `cipher` raises `ValidationError`
(`code` `result_key_required`) before anything is signed.

```ts
signInSignedByKey(header: string): Promise<boolean>
```

The same rule, read from a `SIGN-IN-WITH-X` header the page already holds, with no prompt and no
RPC: `true` when the header's signature is 65 bytes and recovers to its `address` over the
EIP-4361 text rebuilt from its fields (the wallet derives), `false` otherwise (pass
`generateResultKey()`). A value that is not a well-formed header is `false`.

## `deriveResultCipher`

```ts
deriveResultCipher(signer: Pick<Signer, "address" | "signMessage" | "derivesResultKey">): Promise<SealedBoxCipher>
```

Asks the wallet to `personal_sign` the fixed message `VORQ-ENC-V1`, and derives the X25519 key
from the `keccak256` of the signature. The same wallet derives the same key every time. See
[Sealing and keys](../concepts/sealing-and-keys.md#the-result-key). A signer whose
`derivesResultKey()` is `false` is refused with `ValidationError` (`result_key_required`) before
the prompt; a signature that is not 65 bytes or does not recover to `signer.address` (an
undeployed smart wallet's ERC-6492 wrapper, say) is refused the same way after it, locally.

If the same address derives a different key within one process (a wallet whose signatures are
not deterministic), `DerivedKeyMismatch` is raised; pass an explicit cipher instead.
