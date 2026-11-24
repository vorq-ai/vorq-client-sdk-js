/**
 * What a wallet or an account handed back, if it is a signature at all.
 *
 * An unchecked cast is what makes a misbehaving wallet somebody else's bug: a
 * `null`, an object, or a string that is not whole bytes travels as a `Hex` and
 * fails much later — at the `keccak256` in the result cipher's derivation, or
 * inside the coordinator's recovery — with a message about hex parsing and no
 * mention of the signer that caused it. The signer is named here, where it is
 * still known.
 *
 * **No length is fixed.** An owner signature from a contract wallet (ERC-1271,
 * or ERC-6492 for one not yet deployed) is whatever that wallet's
 * `isValidSignature` reads, not 65 bytes.
 */

import { isAddressEqual, recoverMessageAddress, size, type Address, type Hex } from "viem";
import { VorqError } from "../errors.js";

/**
 * Whether `signature` over `message` is a plain 65-byte ECDSA `personal_sign`
 * that recovers to `address` — the one kind of signature a result key may be
 * derived from. Local: no RPC. A contract wallet's (ERC-1271), an undeployed
 * one's (ERC-6492) and anything that does not recover answer `false`.
 */
export async function signedByKey(address: Address, message: string, signature: Hex): Promise<boolean> {
  if (size(signature) !== 65) return false;
  try {
    return isAddressEqual(await recoverMessageAddress({ message, signature }), address);
  } catch {
    return false;
  }
}

export function asSignature(result: unknown, signer: string, what: string): Hex {
  if (typeof result !== "string" || !/^0x([0-9a-fA-F]{2})+$/.test(result)) {
    throw new VorqError(
      `${signer} answered the ${what} request with ` +
        `${typeof result === "string" ? JSON.stringify(result) : String(result)}, which is ` +
        "not a 0x-prefixed signature of whole bytes",
      { type: "invalid_wallet_response" },
    );
  }
  return result as Hex;
}
