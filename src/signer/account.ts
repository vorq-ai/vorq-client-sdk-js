/**
 * `AccountSigner` — a signer over any viem-style account: a local account, or a
 * smart account (`viem/account-abstraction`) whose signatures the coordinator
 * and the chain check with ERC-1271 (ERC-6492 for one not yet deployed).
 *
 * It never derives a result key. A smart account's `personal_sign` is whatever
 * its contract accepts, not deterministic ECDSA, so a client over one needs an
 * explicit `resultKey` (`generateResultKey()`), kept by the caller.
 */

import type { Address, Hex, LocalAccount } from "viem";
import {
  CANCEL_TYPES,
  ORDER_TYPES,
  RECEIVE_AUTHORIZATION_TYPES,
  SYNC_CALL_TYPES,
  orderDomain,
  paymentDomain,
  syncCallMessage,
  type ChainContext,
  type OrderTerms,
  type SyncCall,
} from "../terms.js";
import { asSignature } from "./signature.js";
import type { Signer } from "./types.js";

/** The three members of a viem account this signer uses. Smart accounts have the same three. */
export type SigningAccount = Pick<LocalAccount, "address" | "signMessage" | "signTypedData">;

export class AccountSigner implements Signer {
  readonly address: Address;
  private readonly account: SigningAccount;

  constructor(account: SigningAccount) {
    this.account = account;
    this.address = account.address;
  }

  async signMessage(message: string): Promise<Hex> {
    return asSignature(await this.account.signMessage({ message }), "the account", "personal_sign");
  }

  /** Never: the result key of an account is the caller's, passed as `resultKey`. */
  async derivesResultKey(): Promise<boolean> {
    return false;
  }

  async signOrderV2(terms: OrderTerms, ctx: ChainContext): Promise<Hex> {
    return asSignature(
      await this.account.signTypedData({
        domain: orderDomain(ctx),
        types: ORDER_TYPES,
        primaryType: "Order",
        message: terms.message(this.address),
      }),
      "the account",
      "Order",
    );
  }

  async signCancel(jobId: Hex, issuedAt: bigint, ctx: ChainContext): Promise<Hex> {
    return asSignature(
      await this.account.signTypedData({
        domain: orderDomain(ctx),
        types: CANCEL_TYPES,
        primaryType: "Cancel",
        message: { jobId, issuedAt },
      }),
      "the account",
      "Cancel",
    );
  }

  async signSyncCall(call: SyncCall, ctx: ChainContext): Promise<Hex> {
    return asSignature(
      await this.account.signTypedData({
        domain: orderDomain(ctx),
        types: SYNC_CALL_TYPES,
        primaryType: "SyncCall",
        message: syncCallMessage(this.address, call),
      }),
      "the account",
      "SyncCall",
    );
  }

  /**
   * A deposit: EIP-3009 `ReceiveWithAuthorization` into the prepaid balance. The
   * payment token takes a `bytes` signature and checks a contract wallet's by
   * ERC-1271.
   */
  async signDepositAuthorization(
    amount: bigint,
    nonce: Hex,
    validBefore: bigint,
    ctx: ChainContext,
  ): Promise<Hex> {
    return asSignature(
      await this.account.signTypedData({
        domain: paymentDomain(ctx),
        types: RECEIVE_AUTHORIZATION_TYPES,
        primaryType: "ReceiveWithAuthorization",
        message: {
          from: this.address,
          to: ctx.jobRegistry,
          value: amount,
          validAfter: 0n,
          validBefore,
          nonce,
        },
      }),
      "the account",
      "ReceiveWithAuthorization",
    );
  }
}
