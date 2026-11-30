/**
 * The signer and cipher interfaces.
 *
 * **`Signer` is asynchronous, and that is the port's decisive divergence.**
 * Python's protocol is synchronous because it holds the key in-process; here a
 * wallet prompt is a promise, and every call site is shaped by it.
 *
 * `Cipher` stays synchronous: sealing needs no wallet.
 */

import type { Address, Hex } from "viem";
import type { ChainContext, OrderTerms, SyncCall, SyncKey } from "../terms.js";

/**
 * Holds the wallet key; signs orders, balance moves and the sign-in header.
 *
 * Every chain-bound method takes the `ChainContext` explicitly. There is no
 * default deployment and no ambient one: the two VORQ domains differ only in
 * `verifyingContract`, so a signer that guessed would produce a signature that
 * recovers to a stranger and is refused by nothing until the chain refuses it.
 */
export interface Signer {
  readonly address: Address;

  signOrderV2(terms: OrderTerms, ctx: ChainContext): Promise<Hex>;

  signCancel(jobId: Hex, issuedAt: bigint, ctx: ChainContext): Promise<Hex>;

  /**
   * A sync call's `SyncCall` under the JobRegistry's domain, `owner` filled in
   * with this signer's address.
   */
  signSyncCall(call: SyncCall, ctx: ChainContext): Promise<Hex>;

  /**
   * A session's `SyncKey` under the JobRegistry's domain, `owner` filled in
   * with this signer's address. A signer that has it gets a session from
   * `syncFetch`: one signature, then a stored key signs each call.
   */
  signSyncKey?(key: SyncKey, ctx: ChainContext): Promise<Hex>;

  /**
   * A deposit into the prepaid balance: EIP-3009 `ReceiveWithAuthorization`
   * from this wallet to `ctx.jobRegistry` for `amount` atomic units, under the
   * payment token's own domain. `nonce` is a fresh random 32 bytes and
   * `validBefore` unix seconds.
   */
  signDepositAuthorization(
    amount: bigint,
    nonce: Hex,
    validBefore: bigint,
    ctx: ChainContext,
  ): Promise<Hex>;

  /**
   * EIP-191 `personal_sign`. Signs the sign-in header's EIP-4361 text
   * (`signInHeader`) and, for a signer that `derivesResultKey`, the result-key
   * derivation (`deriveResultCipher`). Every implementation must produce
   * identical bytes for the same input, or the derived result key differs by
   * runtime.
   */
  signMessage(message: string): Promise<Hex>;

  /**
   * Whether `deriveResultCipher` may derive this signer's result key: its
   * `personal_sign` must be deterministic ECDSA by a key with no code behind
   * it. A contract wallet answers `false`, and a client over it needs an
   * explicit `resultKey` (`generateResultKey()`).
   */
  derivesResultKey(): Promise<boolean>;

  /**
   * The origin a sign-in names, for a signer that runs in a page —
   * `BrowserWalletSigner` answers the page's. Absent, a client signs in to its
   * coordinator's base URL.
   */
  signInOrigin?(): string;
}

/**
 * Seals and opens end-to-end payloads. Implemented by spec `04`'s
 * `SealedBoxCipher`.
 */
export interface Cipher {
  /**
   * This cipher's Curve25519 public key as 64 lowercase hex characters,
   * **bare** — no `0x`. That is the spelling `GET /key` serves and the spelling
   * Python's `SealedBoxCipher.public_key` returns.
   */
  readonly publicKey: string;

  /**
   * Seal to a recipient **this interface cannot set**.
   *
   * That is not an oversight and it is not fixed by widening the interface:
   * Python's `Cipher` protocol (`vorq/_crypto.py:270-278`) has exactly these
   * three members and no `set_recipient` either, and its `SealedBoxCipher`
   * raises the same refusal on a null recipient. A recipient is set on the
   * concrete class — `new SealedBoxCipher(key, { recipientPublicKey })` or
   * `setRecipient()` — so a value typed only as `Cipher`, `Client.cipher`
   * included, has an `encrypt` that throws until somebody who holds the
   * concrete instance points it somewhere.
   *
   * **Nothing in this SDK calls it.** Sealing a seed to a provider or to the
   * coordinator's escrow is `sealSeedTo(recipientPublicKey, seed)`, which takes
   * its recipient as an argument and never touches a `Cipher`; the protocol is
   * reached only through `decrypt`, to open a result sealed to the caller's own
   * key. `encrypt` is here so the protocol is symmetric and so a caller with a
   * concrete cipher can seal with it.
   */
  encrypt(data: Uint8Array): Uint8Array;

  /** Open a box addressed to this cipher's own key. The member the SDK uses. */
  decrypt(data: Uint8Array): Uint8Array;
}
