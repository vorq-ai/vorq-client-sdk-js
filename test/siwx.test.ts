import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import { ValidationError } from "../src/errors.js";
import { AccountSigner } from "../src/signer/account.js";
import { PrivateKeySigner } from "../src/signer/private-key.js";
import {
  SIGN_IN_MAX_TTL_SECONDS,
  signInExpiry,
  signInHeader,
  signInSignedByKey,
} from "../src/siwx.js";

/**
 * `siwx-v1.json` — the shared SIGN-IN-WITH-X vector every repo asserts. Its
 * nonces are fixed, so the nonce source is pinned per case; everything else is
 * `signInHeader`'s own output.
 */
const nonce = vi.hoisted(() => ({ next: "" }));
vi.mock("viem/siwe", async (original) => ({
  ...(await original<typeof import("viem/siwe")>()),
  generateSiweNonce: () => nonce.next,
}));

interface Case {
  name: string;
  payload: Record<string, string>;
  message: string;
  signature: string;
  header_json: string;
  header: string;
}

const VECTOR = JSON.parse(
  readFileSync(fileURLToPath(new URL("./vectors/siwx-v1.json", import.meta.url)), "utf8"),
) as {
  private_key: string;
  address: string;
  key_order: string[];
  max_lifetime_seconds: number;
  cases: Case[];
};

/** The options a case's payload stands for. */
function optionsOf(c: Case) {
  const p = c.payload;
  return {
    domain: p.domain!,
    uri: p.uri!,
    chainId: Number(p.chainId!.split(":")[1]),
    ttlSeconds: (Date.parse(p.expirationTime!) - Date.parse(p.issuedAt!)) / 1000,
    statement: p.statement,
    now: Date.parse(p.issuedAt!),
  };
}

describe("siwx-v1.json", () => {
  it("states the lifetime cap this SDK enforces", () => {
    expect(VECTOR.max_lifetime_seconds).toBe(SIGN_IN_MAX_TTL_SECONDS);
    expect(new PrivateKeySigner(VECTOR.private_key).address).toBe(VECTOR.address);
  });

  it.each(VECTOR.cases.map((c) => [c.name, c] as const))(
    "%s: signs the vector's message and produces its header byte for byte",
    async (_name, c) => {
      const signer = new PrivateKeySigner(VECTOR.private_key);
      const signed: string[] = [];
      const signMessage = signer.signMessage.bind(signer);
      signer.signMessage = async (message: string) => {
        signed.push(message);
        return signMessage(message);
      };
      nonce.next = c.payload.nonce!;
      const header = await signInHeader(signer, optionsOf(c));
      expect(signed).toEqual([c.message]);
      expect(await signMessage(c.message)).toBe(c.signature);
      expect(Buffer.from(header, "base64").toString("utf8")).toBe(c.header_json);
      expect(header).toBe(c.header);
      expect(Object.keys(JSON.parse(c.header_json) as object)).toEqual(
        VECTOR.key_order.filter((k) => k in c.payload),
      );
      expect(signInExpiry(header)).toBe(Date.parse(c.payload.expirationTime!));
    },
  );

  it("an AccountSigner over the vector's key produces the same header", async () => {
    const c = VECTOR.cases[0]!;
    nonce.next = c.payload.nonce!;
    const account = new AccountSigner(privateKeyToAccount(VECTOR.private_key as `0x${string}`));
    expect(await signInHeader(account, optionsOf(c))).toBe(c.header);
  });
});

describe("signInHeader", () => {
  it("refuses a lifetime the coordinator would refuse", async () => {
    const signer = PrivateKeySigner.generate();
    for (const ttlSeconds of [0, SIGN_IN_MAX_TTL_SECONDS + 1, 2.5]) {
      await expect(
        signInHeader(signer, { domain: "vorq.co", uri: "https://vorq.co", chainId: 8453, ttlSeconds }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it("does not sign for a single-label host, which EIP-4361 cannot name", async () => {
    nonce.next = "abcdefgh12345678";
    await expect(
      signInHeader(PrivateKeySigner.generate(), {
        domain: "coordinator:8402",
        uri: "http://coordinator:8402",
        chainId: 8453,
        ttlSeconds: 60,
      }),
    ).rejects.toThrow();
  });
});

describe("signInSignedByKey", () => {
  const options = { domain: "vorq.co", uri: "https://vorq.co", chainId: 8453, ttlSeconds: 300 };
  const reencode = (fields: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(fields), "utf8").toString("base64");
  const fieldsOf = (header: string) =>
    JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Record<string, unknown>;

  it("is true for every vector header: a key signed it", async () => {
    for (const c of VECTOR.cases) expect(await signInSignedByKey(c.header)).toBe(true);
  });

  it("is true for a statement-bearing header a key signs now", async () => {
    nonce.next = "abcdefgh12345678";
    const header = await signInHeader(PrivateKeySigner.generate(), { ...options, statement: "Sign in" });
    expect(await signInSignedByKey(header)).toBe(true);
  });

  it("is false for a contract wallet's signature: not 65 bytes, or recovering to its owner", async () => {
    nonce.next = "abcdefgh12345678";
    const owner = PrivateKeySigner.generate();
    const wallet = { ...owner, address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const, signMessage: owner.signMessage.bind(owner) };
    const header = await signInHeader(wallet as unknown as PrivateKeySigner, options);
    expect(await signInSignedByKey(header)).toBe(false);
    const wrapped = fieldsOf(header);
    wrapped.signature = `${wrapped.signature as string}${"6492".repeat(16)}`;
    expect(await signInSignedByKey(reencode(wrapped))).toBe(false);
  });

  it("is false when a signed field was changed", async () => {
    const fields = fieldsOf(VECTOR.cases[0]!.header);
    fields.domain = "evil.example";
    expect(await signInSignedByKey(reencode(fields))).toBe(false);
  });

  it("is false for a value that is not a header", async () => {
    for (const value of ["", "not base64!", Buffer.from("[]").toString("base64"), reencode({ address: VECTOR.address })]) {
      expect(await signInSignedByKey(value)).toBe(false);
    }
  });
});
