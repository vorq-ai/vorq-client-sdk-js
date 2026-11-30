/**
 * The per-request wallet sign-in: the x402 `SIGN-IN-WITH-X` header (CAIP-122,
 * with EIP-4361 text for `eip155` chains).
 *
 * The header is `base64(JSON)` of the fields below. The coordinator rebuilds the
 * EIP-4361 message from those fields and checks the signature against
 * `address` — recovered for a key, ERC-1271 / ERC-6492 for a contract wallet —
 * so the header carries no text of its own. It is stateless: no nonce is
 * fetched, and a header is reusable until it expires, which is why the
 * coordinator refuses a lifetime over {@link SIGN_IN_MAX_TTL_SECONDS}.
 */

import { getAddress, isAddress, isHex } from "viem";
import { createSiweMessage, generateSiweNonce } from "viem/siwe";
import { toBase64 } from "./crypto/bytes.js";
import { ValidationError } from "./errors.js";
import { signedByKey } from "./signer/signature.js";
import type { Signer } from "./signer/types.js";

/** The header's name on the wire. */
export const SIGN_IN_HEADER = "SIGN-IN-WITH-X";

/** The longest lifetime the coordinator accepts, `expirationTime − issuedAt`, in seconds. */
export const SIGN_IN_MAX_TTL_SECONDS = 3600;

/**
 * A sign-in's lifetime when the caller names none: 5 minutes for a key, which
 * signs silently; the full hour for a signer in a page, where every header is a
 * wallet prompt.
 */
export const KEY_SIGN_IN_TTL_SECONDS = 300;

/** Re-sign this many seconds before a held header expires. */
export const REFRESH_SKEW_SECONDS = 60;

/** The lifetime a signer's headers get when the caller names none. */
export function defaultSignInTtl(signer: Signer | null): number {
  return signer?.signInOrigin !== undefined ? SIGN_IN_MAX_TTL_SECONDS : KEY_SIGN_IN_TTL_SECONDS;
}

export interface SignInOptions {
  /** The host (with port, if any) the sign-in is for; `uri`'s host must equal it. */
  domain: string;
  /** The origin signed in to, e.g. `https://api.vorq.co`. */
  uri: string;
  /** The deployment's chain id, from `GET /evm/chain`. */
  chainId: number;
  /** How long the header stays valid, in whole seconds, at most {@link SIGN_IN_MAX_TTL_SECONDS}. */
  ttlSeconds: number;
  /** A line shown to the signer in the wallet prompt. */
  statement?: string;
  /** Unix milliseconds the header is issued at. Defaults to now. */
  now?: number;
}

/**
 * Sign a `SIGN-IN-WITH-X` header value with `signer.signMessage`.
 *
 * The times are `Date#toISOString()` spellings, the only ones the coordinator
 * rebuilds the signed text from. The nonce is fresh per header.
 */
export async function signInHeader(signer: Signer, options: SignInOptions): Promise<string> {
  const ttl = options.ttlSeconds;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > SIGN_IN_MAX_TTL_SECONDS) {
    throw new ValidationError(
      `a sign-in lives 1 to ${SIGN_IN_MAX_TTL_SECONDS} whole seconds, got ${ttl}`,
      { type: "invalid_request_error" },
    );
  }
  const now = options.now ?? Date.now();
  const address = getAddress(signer.address);
  const nonce = generateSiweNonce();
  const issuedAt = new Date(now);
  const expirationTime = new Date(now + ttl * 1000);
  const message = createSiweMessage({
    domain: options.domain,
    address,
    statement: options.statement,
    uri: options.uri,
    version: "1",
    chainId: options.chainId,
    nonce,
    issuedAt,
    expirationTime,
  });
  const signature = await signer.signMessage(message);
  // Key order is the vector's (`siwx-v1.json`); `statement` only when present.
  const fields = {
    domain: options.domain,
    address,
    uri: options.uri,
    version: "1",
    chainId: `eip155:${options.chainId}`,
    type: "eip191",
    nonce,
    issuedAt: issuedAt.toISOString(),
    expirationTime: expirationTime.toISOString(),
    ...(options.statement === undefined ? {} : { statement: options.statement }),
    signature,
  };
  return toBase64(new TextEncoder().encode(JSON.stringify(fields)));
}

/** The header's JSON fields, own properties only; `null` when it is not base64(JSON) of an object. */
function decodeSignIn(header: string): Record<string, unknown> | null {
  try {
    const raw = atob(header);
    const fields: unknown = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0))),
    );
    return typeof fields === "object" && fields !== null ? (fields as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * When a header stops being accepted, in unix milliseconds — what a client
 * re-signs ahead of. Read from the header itself, so a header handed in
 * pre-signed is held to its own expiry.
 */
export function signInExpiry(header: string): number {
  const fields = decodeSignIn(header);
  const expiry =
    fields !== null && Object.hasOwn(fields, "expirationTime")
      ? Date.parse(String(fields.expirationTime))
      : Number.NaN;
  if (Number.isNaN(expiry)) {
    throw new ValidationError(
      "signInHeader is not a SIGN-IN-WITH-X value: base64(JSON) with an expirationTime",
      { type: "invalid_request_error" },
    );
  }
  return expiry;
}

/**
 * Whether a `SIGN-IN-WITH-X` header was signed by a plain key: its signature is
 * 65 bytes and recovers to its `address` over the EIP-4361 text rebuilt from
 * its fields. Local, no prompt and no RPC.
 *
 * The same rule `deriveResultCipher` applies, so it tells a page from the
 * sign-in alone whether the wallet derives its result key (`true`) or needs one
 * from `generateResultKey()` (`false`: a contract wallet, deployed or not). A
 * value that is not a well-formed header answers `false`.
 */
export async function signInSignedByKey(header: string): Promise<boolean> {
  const fields = decodeSignIn(header);
  if (fields === null) return false;
  const text = (key: string): string | undefined =>
    Object.hasOwn(fields, key) && typeof fields[key] === "string" ? (fields[key] as string) : undefined;
  const [address, signature, chainId] = [text("address"), text("signature"), text("chainId")];
  const [issuedAt, expirationTime] = [text("issuedAt"), text("expirationTime")];
  const chain = /^eip155:(\d+)$/.exec(chainId ?? "");
  if (
    address === undefined ||
    !isAddress(address) ||
    signature === undefined ||
    !isHex(signature) ||
    chain === null ||
    issuedAt === undefined ||
    expirationTime === undefined
  ) {
    return false;
  }
  let message: string;
  try {
    message = createSiweMessage({
      domain: text("domain") ?? "",
      address,
      statement: text("statement"),
      uri: text("uri") ?? "",
      version: "1",
      chainId: Number(chain[1]),
      nonce: text("nonce") ?? "",
      issuedAt: new Date(issuedAt),
      expirationTime: new Date(expirationTime),
    });
  } catch {
    return false;
  }
  return signedByKey(address, message, signature);
}
