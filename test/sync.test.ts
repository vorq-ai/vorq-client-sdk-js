/**
 * The sync tier: the `sync` alias, `syncEndpoint`, and `syncFetch` driven by
 * the stock `openai` package against a stubbed provider endpoint.
 */
import OpenAI, { APIConnectionError, APIError } from "openai";
import { getAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SyncEndpoint, SyncEndpointOptions } from "../src/client.js";
import { TopUpRequired, ValidationError } from "../src/errors.js";
import { MEDIA_UNITS } from "../src/media-units.js";
import { TEXT_IMAGE_UNITS } from "../src/media.js";
import {
  PAYMENT_HEADER,
  SESSION_FAILURE_HOLD_SECS,
  SYNC_EXPIRY_SKEW_SECS,
  syncFetch,
  syncSessionKey,
} from "../src/openai-compat.js";
import { AccountSigner } from "../src/signer/account.js";
import { PrivateKeySigner } from "../src/signer/private-key.js";
import type { Signer } from "../src/signer/types.js";
import { jobWindow, normalizeSla, slaSeconds, tierOf } from "../src/sla.js";
import {
  ChainContext,
  SYNC_CALL_TYPES,
  SYNC_KEY_TYPES,
  orderDomain,
  syncKeyMessage,
  type SyncKey,
} from "../src/terms.js";
import { CHAIN, KEY, baseRoutes, client, json, type Route } from "./helpers/submit-harness.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the sync alias", () => {
  it("round-trips: the tier names the zero-length window, and the window names the tier", () => {
    expect(normalizeSla("sync")).toBe("0s");
    expect(slaSeconds("sync")).toBe(0);
    expect(tierOf(slaSeconds("sync"))).toBe("sync");
    expect(tierOf(slaSeconds("async"))).toBe("async");
    expect(tierOf(slaSeconds("batch"))).toBe("batch");
    expect(tierOf(1800)).toBeNull();
  });

  it("names a sync ask in the book", async () => {
    const { client: c } = client([
      [/\/evm\/asks/, () => json({ asks: [{ provider_id: 2, model_id: 7, sla: 0, rate_in: "1", rate_out: "2" }] })],
    ]);
    expect((await c.asks()).asks[0]).toMatchObject({ sla: 0, tier: "sync" });
  });

  it("is not a job window, however it is spelled", () => {
    for (const window of ["sync", "0s", "0h", "0m"]) {
      expect(() => jobWindow(window)).toThrow(ValidationError);
    }
    expect(jobWindow("async")).toBe("1h");
  });

  it("refuses a submission at sync before anything is sent", async () => {
    const h = client(baseRoutes());
    await expect(h.client.submit({ model: "m", input: "hi", sla: "sync" })).rejects.toThrow(
      /sync tier, which is not a job tier/,
    );
    expect(h.calls).toEqual([]);
  });

  it("refuses a batch at sync before anything is sent", async () => {
    const h = client(baseRoutes());
    await expect(h.client.batches.submit([{ body: { input: "hi" } }], "sync")).rejects.toThrow(
      /sync tier, which is not a job tier/,
    );
    expect(h.calls).toEqual([]);
  });
});

/** A provider entry as `GET /v1/sync/models` serves it. */
const entry = (provider: number, rateIn: string, rateOut: string, rateInCached = rateIn) => ({
  provider_id: provider,
  endpoint: `https://p${provider}.vorq.co`,
  rate_in: rateIn,
  rate_in_cached: rateInCached,
  rate_out: rateOut,
});

/** A model row: its limits, and its providers cheapest first. */
const row = (model: string, modelId: number, providers: unknown[], limits: Record<string, unknown> = {}) => ({
  model,
  model_id: modelId,
  context_length: 131072,
  max_output_tokens: 8192,
  input_modalities: ["text", "image"],
  supported_parameters: ["tools", "temperature"],
  ...limits,
  providers,
});

/** `GET /v1/sync/models`: the chain, and the rows named by `model=`, or all of them. */
const syncRoute = (rows: Record<string, unknown>[], chain: unknown = CHAIN): Route => [
  /\/v1\/sync\/models/,
  (_n, _b, url) => {
    const model = new URL(url).searchParams.get("model");
    return json({
      chain,
      models: model === null ? rows : rows.filter((r) => r.model === model),
      as_of_block: "100",
    });
  },
];

const path = (call: { method: string; url: string }) => {
  const url = new URL(call.url);
  return `${call.method} ${url.pathname}${url.search}`;
};

const M = [entry(3, "1", "1", "0.5"), entry(4, "0.5", "1.5"), entry(5, "3", "3")];

describe("syncEndpoint", () => {
  it("takes the first entry in one request", async () => {
    const { client: c, calls } = client([syncRoute([row("m", 7, M)])]);
    expect(await c.syncEndpoint("m")).toEqual({
      url: "https://p3.vorq.co",
      providerId: 3,
      model: "m",
      modelId: 7,
      rateIn: "1",
      rateInCached: "0.5",
      rateOut: "1",
      chain: ChainContext.fromWire(CHAIN),
      consentSecs: CHAIN.sync_consent_secs,
      contextLength: 131072,
      maxOutputTokens: 8192,
      inputModalities: ["text", "image"],
      supportedParameters: ["tools", "temperature"],
    });
    expect(calls.map(path)).toEqual(["GET /v1/sync/models?model=m&limit=100"]);
  });

  it("refuses a model no provider lists a sync ask for", async () => {
    const { client: c, calls } = client([syncRoute([row("other", 8, M)])]);
    await expect(c.syncEndpoint("m")).rejects.toMatchObject({
      name: "ValidationError",
      code: "no_sync_ask",
      message: 'no provider lists a sync ask for "m"',
    });
    expect(calls).toHaveLength(1);
  });

  it("narrows the choice to a named provider and to rate ceilings", async () => {
    const chosen = async (options?: SyncEndpointOptions) => {
      const { client: c, calls } = client([syncRoute([row("m", 7, M)])]);
      const picked = (await c.syncEndpoint("m", options)).providerId;
      expect(calls).toHaveLength(1);
      return picked;
    };
    expect(await chosen()).toBe(3);
    expect(await chosen({ provider: 5 })).toBe(5);
    expect(await chosen({ maxRateIn: "0.5" })).toBe(4);
    expect(await chosen({ maxRateIn: "1", maxRateOut: "1" })).toBe(3); // a ceiling is inclusive
    await expect(chosen({ provider: 5, maxRateOut: "2" })).rejects.toMatchObject({
      code: "no_sync_ask",
      message: 'no sync ask for "m" matches provider 5, maxRateOut "2"',
    });
    await expect(chosen({ provider: 2 })).rejects.toMatchObject({
      code: "no_sync_ask",
      message: 'no sync ask for "m" matches provider 2',
    });
  });

  it("carries null limits as null", async () => {
    const nulls = {
      context_length: null,
      max_output_tokens: null,
      input_modalities: null,
      supported_parameters: null,
    };
    const { client: c } = client([syncRoute([row("m", 7, M, nulls)])]);
    expect(await c.syncEndpoint("m")).toMatchObject({
      contextLength: null,
      maxOutputTokens: null,
      inputModalities: null,
      supportedParameters: null,
    });
  });

  it.each([
    { context_length: 0 },
    { max_output_tokens: "8192" },
    { input_modalities: "text" },
    { supported_parameters: [1] },
    { model_id: null },
  ])("refuses a row with the malformed figure %j", async (bad) => {
    const { client: c } = client([syncRoute([row("m", 7, M, bad)])]);
    await expect(c.syncEndpoint("m")).rejects.toThrow(/GET \/v1\/sync\/models/);
  });

  it("refuses a provider entry with no endpoint or an unreadable rate", async () => {
    for (const bad of [{ ...entry(3, "1", "1"), endpoint: null }, { ...entry(3, "1", "1"), rate_in_cached: 0.5 }]) {
      const { client: c } = client([syncRoute([row("m", 7, [bad])])]);
      await expect(c.syncEndpoint("m")).rejects.toThrow(/GET \/v1\/sync\/models/);
    }
  });

  it.each([
    { provider: "3" },
    { provider: 0 },
    { provider: 1.5 },
    { maxRateIn: 1 },
    { maxRateOut: "1e3" },
  ])("refuses the malformed limit %j before anything is read", async (options) => {
    const { client: c, calls } = client([syncRoute([row("m", 7, M)])]);
    await expect(c.syncEndpoint("m", options as never)).rejects.toThrow(ValidationError);
    expect(calls).toEqual([]);
  });

  it("refuses a chain that serves no sync_consent_secs", async () => {
    const { sync_consent_secs: _drop, ...chain } = CHAIN;
    const { client: c } = client([syncRoute([row("m", 7, M)], chain)]);
    await expect(c.syncEndpoint("m")).rejects.toThrow(ValidationError);
    await expect(c.syncEndpoint("m")).rejects.toThrow(/sync_consent_secs/);
  });
});

describe("syncEndpoints", () => {
  it("lists every model and provider in the coordinator's order, in one request", async () => {
    const { client: c, calls } = client([
      syncRoute([row("a/one", 2, [entry(1, "0.1", "0.2")], { context_length: null }), row("b/two", 9, M)]),
    ]);
    const all = await c.syncEndpoints();
    expect(all.map((e) => [e.model, e.modelId, e.providerId, e.url])).toEqual([
      ["a/one", 2, 1, "https://p1.vorq.co"],
      ["b/two", 9, 3, "https://p3.vorq.co"],
      ["b/two", 9, 4, "https://p4.vorq.co"],
      ["b/two", 9, 5, "https://p5.vorq.co"],
    ]);
    expect(all[0]).toMatchObject({ contextLength: null, maxOutputTokens: 8192, consentSecs: CHAIN.sync_consent_secs });
    expect(all[0]!.chain).toEqual(ChainContext.fromWire(CHAIN));
    expect(all[1]).toMatchObject({ rateIn: "1", rateInCached: "0.5", rateOut: "1", contextLength: 131072 });
    expect(calls.map(path)).toEqual(["GET /v1/sync/models?limit=100"]);
  });

  it("walks every page, one request per page", async () => {
    const page = (n: number) => row(`m/${String(n).padStart(3, "0")}`, n + 1, [entry(1, "1", "1")]);
    const { client: c, calls } = client([
      [
        /\/v1\/sync\/models/,
        (_n, _b, url) => {
          const offset = Number(new URL(url).searchParams.get("offset") ?? 0);
          const rows = offset === 0 ? Array.from({ length: 100 }, (_, i) => page(i)) : [page(100)];
          return json({ chain: CHAIN, models: rows, as_of_block: "100" });
        },
      ],
    ]);
    const all = await c.syncEndpoints();
    expect(all).toHaveLength(101);
    expect(all.at(-1)!.model).toBe("m/100");
    expect(calls.map(path)).toEqual([
      "GET /v1/sync/models?limit=100",
      "GET /v1/sync/models?limit=100&offset=100",
    ]);
  });

  it("answers an empty list when no model is served at sync", async () => {
    const { client: c } = client([syncRoute([])]);
    expect(await c.syncEndpoints()).toEqual([]);
  });
});

const CONSENT = 259200;

const ENDPOINT: SyncEndpoint = {
  url: "https://p1.vorq.co",
  providerId: 1,
  model: "m",
  modelId: 7,
  rateIn: "1",
  rateInCached: "0.5",
  rateOut: "2",
  chain: ChainContext.fromWire({ ...CHAIN, chain_id: 8453 }),
  consentSecs: CONSENT,
  contextLength: null,
  maxOutputTokens: null,
  inputModalities: null,
  supportedParameters: null,
};

/** A streamed chat completion, as the endpoint relays it. */
const sse = (): Response => {
  const chunk = (delta: Record<string, unknown>, usage: unknown = null) =>
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      choices: usage === null ? [{ index: 0, delta, finish_reason: null }] : [],
      ...(usage === null ? {} : { usage }),
    })}\n\n`;
  const body =
    chunk({ role: "assistant", content: "hel" }) +
    chunk({ content: "lo" }) +
    chunk({}, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }) +
    "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
};

/** The endpoint stub: every request recorded with its payment header and its body. */
function endpoint(answer: () => Response = sse) {
  const seen: { url: string; payment: string | null; body: Uint8Array }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const body = new Uint8Array(await new Response(init?.body ?? null).arrayBuffer());
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), payment: headers.get(PAYMENT_HEADER), body });
    return answer();
  });
  return { seen, fetch: fetchImpl as unknown as typeof globalThis.fetch };
}

/** A signer that counts its typed sync calls and its session prompts. */
function counting<S extends Signer>(signer: S) {
  const counter = { calls: 0, keys: 0 };
  const signSyncCall = signer.signSyncCall.bind(signer);
  signer.signSyncCall = async (call, ctx) => {
    counter.calls += 1;
    return signSyncCall(call, ctx);
  };
  const signSyncKey = signer.signSyncKey?.bind(signer);
  if (signSyncKey !== undefined) {
    signer.signSyncKey = async (key, ctx) => {
      counter.keys += 1;
      return signSyncKey(key, ctx);
    };
  }
  return { signer, counter };
}

const countingSigner = () => counting(new PrivateKeySigner(KEY));

/**
 * A wallet that signs a `SyncKey`, as `BrowserWalletSigner` does, backed by `key`
 * (the harness key by default); `answer` reshapes or refuses its signature.
 */
const sessionSigner = (key: Hex = KEY, answer: (signature: Hex) => Hex = (signature) => signature) => {
  const wallet = privateKeyToAccount(key);
  const signer: Signer = new PrivateKeySigner(key);
  signer.signSyncKey = async (sessionKey: SyncKey, ctx: ChainContext) =>
    answer(
      await wallet.signTypedData({
        domain: orderDomain(ctx),
        types: SYNC_KEY_TYPES,
        primaryType: "SyncKey",
        message: syncKeyMessage(wallet.address, sessionKey),
      }),
    );
  return counting(signer);
};

/** An in-memory `localStorage`. */
class MemoryStorage {
  readonly items = new Map<string, string>();
  get length(): number {
    return this.items.size;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, String(value));
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
  clear(): void {
    this.items.clear();
  }
}

const withStorage = (): MemoryStorage => {
  const store = new MemoryStorage();
  vi.stubGlobal("localStorage", store);
  return store;
};

interface Payment {
  x402Version: number;
  accepted: {
    scheme: string;
    network: string;
    amount: string;
    asset: string;
    payTo: string;
    maxTimeoutSeconds: number;
    extra: { name: string; version: string; provider: number; consentSecs: number };
  };
  payload: { owner: Hex; expiry: number; nonce: Hex; signature: Hex; keySignature?: Hex };
}

const decode = (header: string): Payment => JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Payment;

/** The domain and `SyncCall` a header states, rebuilt from its own fields. */
function typedCall(header: string) {
  const { accepted, payload } = decode(header);
  return {
    domain: {
      name: accepted.extra.name,
      version: accepted.extra.version,
      chainId: Number(accepted.network.split(":")[1]),
      verifyingContract: accepted.payTo as Address,
    },
    types: SYNC_CALL_TYPES,
    primaryType: "SyncCall",
    message: {
      owner: payload.owner,
      provider: accepted.extra.provider,
      cap: BigInt(accepted.amount),
      expiry: BigInt(payload.expiry),
      nonce: payload.nonce,
    },
  } as const;
}

/** The address a header's `signature` recovers to. */
const recoverCall = (header: string): Promise<Address> =>
  recoverTypedDataAddress({ ...typedCall(header), signature: decode(header).payload.signature });

/** The address a header's `keySignature` recovers to, over `SyncKey{owner, key, expiry}`. */
const recoverKey = (header: string, key: Address): Promise<Address> => {
  const { domain, message } = typedCall(header);
  return recoverTypedDataAddress({
    domain,
    types: SYNC_KEY_TYPES,
    primaryType: "SyncKey",
    message: { owner: message.owner, key, expiry: message.expiry },
    signature: decode(header).payload.keySignature!,
  });
};

async function streamOnce(openai: OpenAI): Promise<string> {
  const stream = await openai.chat.completions.create({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  });
  let text = "";
  for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? "";
  return text;
}

const openaiOver = (fetch: typeof globalThis.fetch, maxRetries?: number) =>
  new OpenAI({ baseURL: `${ENDPOINT.url}/v1`, apiKey: "unused", fetch, maxRetries });

/** The lock the endpoint's hold takes: rate_in 1 and rate_out 2 USD per 1M units, plus the 1% fee. */
const lockOf = (unitsIn: number, unitsOut: number): bigint => {
  const cap = BigInt(unitsIn + 2 * unitsOut);
  return cap + (cap * 100n) / 10000n;
};

const NOW = Date.parse("2026-11-27T12:00:00.000Z");

describe("syncFetch with a key", () => {
  it("streams through the stock openai client with an x402 payment that recovers to the wallet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const stub = endpoint();
    const { signer, counter } = countingSigner();
    expect(await streamOnce(openaiOver(syncFetch(ENDPOINT, { signer, fetch: stub.fetch })))).toBe("hello");
    expect(stub.seen).toHaveLength(1);
    expect(stub.seen[0]!.url).toBe("https://p1.vorq.co/v1/chat/completions");
    expect(counter).toEqual({ calls: 1, keys: 0 });
    const header = stub.seen[0]!.payment!;
    // Standard padded base64 of compact JSON.
    expect(header).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(header.length % 4).toBe(0);
    const { payload } = decode(header);
    expect(payload.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(payload.signature).toMatch(/^0x[0-9a-fA-F]{130}$/);
    // The exact shape, keys in order.
    expect(Buffer.from(header, "base64").toString("utf8")).toBe(
      JSON.stringify({
        x402Version: 2,
        accepted: {
          scheme: "vorq-balance",
          network: "eip155:8453",
          amount: String(lockOf(stub.seen[0]!.body.length, MEDIA_UNITS.defaults.units_out)),
          asset: getAddress(CHAIN.contracts.usdc),
          payTo: getAddress(CHAIN.contracts.job_registry),
          maxTimeoutSeconds: 300,
          extra: { name: "VORQ Jobs", version: "2", provider: ENDPOINT.providerId, consentSecs: CONSENT },
        },
        payload: {
          owner: signer.address,
          expiry: NOW / 1000 + CONSENT - 120,
          nonce: payload.nonce,
          signature: payload.signature,
        },
      }),
    );
    expect(typedCall(header).domain).toEqual(orderDomain(ENDPOINT.chain));
    expect(await recoverCall(header)).toBe(signer.address);
  });

  it("signs every call afresh, each with its own nonce", async () => {
    const stub = endpoint();
    const { signer, counter } = countingSigner();
    const openai = openaiOver(syncFetch(ENDPOINT, { signer, fetch: stub.fetch }));
    await Promise.all([streamOnce(openai), streamOnce(openai)]);
    await streamOnce(openai);
    expect(counter).toEqual({ calls: 3, keys: 0 });
    const nonces = stub.seen.map((s) => decode(s.payment!).payload.nonce);
    expect(new Set(nonces).size).toBe(3);
    for (const s of stub.seen) expect(await recoverCall(s.payment!)).toBe(signer.address);
  });

  it.each([
    ["text", {}, 0, MEDIA_UNITS.defaults.units_out],
    ["max_tokens", { max_tokens: 50 }, 0, 50],
    ["max_completion_tokens", { max_completion_tokens: 70 }, 0, 70],
    ["max_tokens first", { max_tokens: 50, max_completion_tokens: 70 }, 0, 50],
    ["image", {}, 1, MEDIA_UNITS.defaults.units_out],
  ] as const)("%s: the amount is what the call's hold locks", async (_name, extra, images, unitsOut) => {
    const stub = endpoint();
    const { signer } = countingSigner();
    const openai = openaiOver(syncFetch(ENDPOINT, { signer, fetch: stub.fetch }));
    const content: OpenAI.Chat.ChatCompletionContentPart[] = [{ type: "text", text: "what is this?" }];
    for (let i = 0; i < images; i += 1) {
      content.push({ type: "image_url", image_url: { url: "https://example.com/a.png" } });
    }
    const stream = await openai.chat.completions.create({
      model: "m",
      messages: [{ role: "user", content }],
      stream: true,
      ...extra,
    });
    for await (const _chunk of stream) void _chunk;
    const lock = lockOf(stub.seen[0]!.body.length + TEXT_IMAGE_UNITS * images, unitsOut);
    expect(decode(stub.seen[0]!.payment!).accepted.amount).toBe(String(lock));
    expect(await recoverCall(stub.seen[0]!.payment!)).toBe(signer.address);
  });

  it("prices an inline image at its image ceiling, not its base64 bytes", async () => {
    const stub = endpoint();
    const { signer } = countingSigner();
    const openai = openaiOver(syncFetch(ENDPOINT, { signer, fetch: stub.fetch }));
    const data = `data:image/png;base64,${"A".repeat(4096)}`;
    const stream = await openai.chat.completions.create({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this?" },
            { type: "image_url", image_url: { url: data } },
          ],
        },
      ],
      stream: true,
    });
    for await (const _chunk of stream) void _chunk;
    const sent = stub.seen[0]!.body;
    expect(new TextDecoder().decode(sent)).toContain(data);
    const lock = lockOf(sent.length - data.length + TEXT_IMAGE_UNITS, MEDIA_UNITS.defaults.units_out);
    expect(decode(stub.seen[0]!.payment!).accepted.amount).toBe(String(lock));
    expect(await recoverCall(stub.seen[0]!.payment!)).toBe(signer.address);
  });

  it("measures a body handed in as a Request or a stream, and sends the bytes it measured", async () => {
    const stub = endpoint();
    const { signer } = countingSigner();
    const signed = syncFetch(ENDPOINT, { signer, fetch: stub.fetch });
    const text = '{"model":"m","messages":[],"max_tokens":10}';
    await signed(new Request("https://p1.vorq.co/v1/chat/completions", { method: "POST", body: text }));
    await signed("https://p1.vorq.co/v1/chat/completions", {
      method: "POST",
      body: new Blob([text]).stream(),
      duplex: "half",
    } as RequestInit);
    expect(stub.seen).toHaveLength(2);
    for (const s of stub.seen) {
      expect(new TextDecoder().decode(s.body)).toBe(text);
      expect(decode(s.payment!).accepted.amount).toBe(String(lockOf(text.length, 10)));
    }
  });

  it("sends a request with no body unsigned", async () => {
    const stub = endpoint(() => json({ object: "list", data: [] }));
    const { signer, counter } = countingSigner();
    await syncFetch(ENDPOINT, { signer, fetch: stub.fetch })("https://p1.vorq.co/v1/models");
    expect(stub.seen.map((s) => s.payment)).toEqual([null]);
    expect(counter).toEqual({ calls: 0, keys: 0 });
  });

  it.each([
    ["not json", /must be JSON/],
    ["[1]", /JSON object/],
    ['{"max_tokens": 0}', /'max_tokens' must be a positive integer/],
    ['{"max_completion_tokens": true}', /'max_completion_tokens' must be a positive integer/],
  ])("refuses %s before it is signed or sent", async (body, message) => {
    const stub = endpoint();
    const { signer, counter } = countingSigner();
    const signed = syncFetch(ENDPOINT, { signer, fetch: stub.fetch });
    await expect(signed("https://p1.vorq.co/v1/chat/completions", { method: "POST", body })).rejects.toThrow(
      message,
    );
    expect(stub.seen).toEqual([]);
    expect(counter.calls).toBe(0);
  });

  it("sends a yParity signature (v 0/1) as v 27/28", async () => {
    const key = privateKeyToAccount(KEY);
    const yParity = (sig: Hex): Hex => `${sig.slice(0, -2)}0${Number.parseInt(sig.slice(-2), 16) - 27}` as Hex;
    const account = {
      address: key.address,
      signMessage: key.signMessage,
      signTypedData: async (p: Parameters<typeof key.signTypedData>[0]) => yParity(await key.signTypedData(p)),
    };
    const stub = endpoint();
    const { signer, counter } = counting(new AccountSigner(account as never));
    await streamOnce(openaiOver(syncFetch(ENDPOINT, { signer, fetch: stub.fetch })));
    expect(counter).toEqual({ calls: 1, keys: 0 });
    const header = stub.seen[0]!.payment!;
    expect(decode(header).payload.signature).toMatch(/(1b|1c)$/);
    expect(await recoverCall(header)).toBe(key.address);
  });
});

describe("syncFetch with a session", () => {
  const ZERO_KEY: Hex = `0x${"00".repeat(32)}`;
  const ORDER_KEY: Hex = "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141";
  const PLANTED_KEY: Hex = `0x${"11".repeat(32)}`;
  /** A well-formed stored session, with `fields` replaced. */
  const planted = (fields: { key?: Hex; expiry?: number; keySignature?: Hex }): string =>
    JSON.stringify({ key: PLANTED_KEY, expiry: NOW / 1000 + CONSENT - 120, keySignature: `0x${"ab".repeat(64)}1b`, ...fields });
  const STORAGE_KEY = `vorq.sync-key.8453.${CHAIN.contracts.job_registry.toLowerCase()}.${privateKeyToAccount(KEY).address.toLowerCase()}`;

  it("prompts once for many calls, concurrent ones included; a stored key signs each", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const store = withStorage();
    const stub = endpoint();
    const { signer, counter } = sessionSigner();
    const openai = openaiOver(syncFetch(ENDPOINT, { signer, fetch: stub.fetch }));
    await Promise.all([streamOnce(openai), streamOnce(openai), streamOnce(openai)]);
    await streamOnce(openai);
    expect(counter).toEqual({ calls: 0, keys: 1 });
    expect(stub.seen).toHaveLength(4);

    expect(syncSessionKey(ENDPOINT, signer.address)).toBe(STORAGE_KEY);
    expect([...store.items.keys()]).toEqual([STORAGE_KEY]);
    const stored = JSON.parse(store.getItem(STORAGE_KEY)!) as { key: Hex; expiry: number; keySignature: Hex };
    expect(Object.keys(stored)).toEqual(["key", "expiry", "keySignature"]);
    expect(SYNC_EXPIRY_SKEW_SECS).toBe(120);
    expect(stored.expiry).toBe(NOW / 1000 + CONSENT - 120);
    const sessionAddress = privateKeyToAccount(stored.key).address;

    const nonces = new Set<string>();
    for (const s of stub.seen) {
      const header = s.payment!;
      const { payload } = decode(header);
      expect(Object.keys(payload)).toEqual(["owner", "expiry", "nonce", "signature", "keySignature"]);
      expect(payload.owner).toBe(signer.address);
      expect(payload.expiry).toBe(stored.expiry);
      expect(payload.keySignature).toBe(stored.keySignature);
      expect(await recoverCall(header)).toBe(sessionAddress);
      expect(await recoverKey(header, sessionAddress)).toBe(signer.address);
      nonces.add(payload.nonce);
    }
    expect(nonces.size).toBe(4);
  });

  it("reuses a stored session from a new syncFetch until half its life plus ten minutes is left", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const store = withStorage();
    const stub = endpoint();
    const first = sessionSigner();
    await streamOnce(openaiOver(syncFetch(ENDPOINT, { signer: first.signer, fetch: stub.fetch })));
    const stored = store.getItem(STORAGE_KEY)!;

    // The last second it is still used.
    vi.setSystemTime(NOW + (CONSENT / 2 - 720) * 1000);
    const second = sessionSigner();
    await streamOnce(openaiOver(syncFetch(ENDPOINT, { signer: second.signer, fetch: stub.fetch })));
    expect(second.counter.keys).toBe(0);
    expect(store.getItem(STORAGE_KEY)).toBe(stored);
    expect(decode(stub.seen[1]!.payment!).payload.keySignature).toBe(decode(stub.seen[0]!.payment!).payload.keySignature);

    // One second later it is replaced, with one prompt, mid-page.
    vi.setSystemTime(NOW + (CONSENT / 2 - 719) * 1000);
    const openai = openaiOver(syncFetch(ENDPOINT, { signer: second.signer, fetch: stub.fetch }));
    await Promise.all([streamOnce(openai), streamOnce(openai)]);
    expect(second.counter.keys).toBe(1);
    const renewed = JSON.parse(store.getItem(STORAGE_KEY)!) as { key: Hex; expiry: number };
    expect(renewed.key).not.toBe((JSON.parse(stored) as { key: Hex }).key);
    expect(renewed.expiry).toBe(NOW / 1000 + CONSENT / 2 - 719 + CONSENT - 120);
    for (const s of stub.seen.slice(2)) {
      expect(decode(s.payment!).payload.expiry).toBe(renewed.expiry);
      expect(await recoverCall(s.payment!)).toBe(privateKeyToAccount(renewed.key).address);
    }
  });

  it.each([
    ["not JSON", "{"],
    ["a short key", JSON.stringify({ key: "0x12", expiry: 2_000_000_000, keySignature: `0x${"ab".repeat(65)}` })],
    ["an expiry string", JSON.stringify({ key: `0x${"11".repeat(32)}`, expiry: "2000000000", keySignature: `0x${"ab".repeat(65)}` })],
    ["no keySignature", JSON.stringify({ key: `0x${"11".repeat(32)}`, expiry: 2_000_000_000 })],
    ["a zero key", planted({ key: ZERO_KEY })],
    ["a key at the curve order", planted({ key: ORDER_KEY })],
    ["a 64-byte keySignature", planted({ keySignature: `0x${"ab".repeat(64)}` })],
    ["a keySignature ending in v 0", planted({ keySignature: `0x${"ab".repeat(64)}00` })],
    ["more than consentSecs left", planted({ expiry: NOW / 1000 + CONSENT + 1 })],
  ])("replaces a stored session with %s, with one prompt", async (_name, raw) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const store = withStorage();
    store.setItem(STORAGE_KEY, raw);
    const stub = endpoint();
    const { signer, counter } = sessionSigner();
    const answer = await streamOnce(openaiOver(syncFetch(ENDPOINT, { signer, fetch: stub.fetch }), 0)).catch(
      (error: unknown) => error,
    );
    expect(answer).toBe("hello");
    expect(counter.keys).toBe(1);
    const stored = JSON.parse(store.getItem(STORAGE_KEY)!) as { key: Hex };
    expect(store.getItem(STORAGE_KEY)).not.toBe(raw);
    expect(await recoverCall(stub.seen[0]!.payment!)).toBe(privateKeyToAccount(stored.key).address);
  });

  it("uses a well-formed stored session with exactly consentSecs left", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const store = withStorage();
    const raw = planted({ expiry: NOW / 1000 + CONSENT });
    store.setItem(STORAGE_KEY, raw);
    const stub = endpoint();
    const { signer, counter } = sessionSigner();
    await streamOnce(openaiOver(syncFetch(ENDPOINT, { signer, fetch: stub.fetch })));
    expect(counter.keys).toBe(0);
    expect(store.getItem(STORAGE_KEY)).toBe(raw);
    expect(await recoverCall(stub.seen[0]!.payment!)).toBe(privateKeyToAccount(PLANTED_KEY).address);
  });

  it("never prints a malformed stored key in an error", async () => {
    const owner = generatePrivateKey();
    const store = withStorage();
    const storageKey = syncSessionKey(ENDPOINT, privateKeyToAccount(owner).address);
    store.setItem(storageKey, planted({ key: ORDER_KEY }));
    const stub = endpoint();
    const { signer, counter } = sessionSigner(owner, () => {
      throw new Error("user rejected");
    });
    const error = (await syncFetch(ENDPOINT, { signer, fetch: stub.fetch })("https://p1.vorq.co/v1/chat/completions", {
      method: "POST",
      body: "{}",
    }).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("user rejected");
    expect(counter.keys).toBe(1);
    for (const form of [ORDER_KEY, ORDER_KEY.slice(2), BigInt(ORDER_KEY).toString()]) {
      expect(String(error)).not.toContain(form);
      expect(String(error.stack)).not.toContain(form);
    }
    expect(stub.seen).toEqual([]);
  });

  it("shares one prompt across syncFetch instances", async () => {
    const store = withStorage();
    const stub = endpoint();
    const a = sessionSigner();
    const b = sessionSigner();
    await Promise.all([
      streamOnce(openaiOver(syncFetch(ENDPOINT, { signer: a.signer, fetch: stub.fetch }))),
      streamOnce(openaiOver(syncFetch(ENDPOINT, { signer: b.signer, fetch: stub.fetch }))),
      streamOnce(openaiOver(syncFetch(ENDPOINT, { signer: b.signer, fetch: stub.fetch }))),
    ]);
    expect(a.counter.keys + b.counter.keys).toBe(1);
    const stored = JSON.parse(store.getItem(STORAGE_KEY)!) as { key: Hex };
    for (const s of stub.seen) expect(await recoverCall(s.payment!)).toBe(privateKeyToAccount(stored.key).address);
  });

  it("answers a rejected prompt again for 30 s without prompting, then prompts again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const owner = generatePrivateKey();
    const store = withStorage();
    const stub = endpoint();
    let reject = true;
    const { signer, counter } = sessionSigner(owner, (signature) => {
      if (reject) throw new Error("user rejected");
      return signature;
    });
    const call = () =>
      syncFetch(ENDPOINT, { signer, fetch: stub.fetch })("https://p1.vorq.co/v1/chat/completions", {
        method: "POST",
        body: "{}",
      });
    expect(SESSION_FAILURE_HOLD_SECS).toBe(30);

    await expect(call()).rejects.toThrow("user rejected");
    vi.setSystemTime(NOW + 10_000);
    await expect(call()).rejects.toThrow("user rejected");
    vi.setSystemTime(NOW + 29_999);
    await expect(call()).rejects.toThrow("user rejected");
    expect(counter.keys).toBe(1);
    expect(stub.seen).toEqual([]);

    reject = false;
    vi.setSystemTime(NOW + 30_000);
    expect((await call()).status).toBe(200);
    expect(counter.keys).toBe(2);
    expect(store.getItem(syncSessionKey(ENDPOINT, signer.address))).not.toBeNull();
  });

  it("prompts once through the openai package's retries when the prompt is rejected", async () => {
    const owner = generatePrivateKey();
    withStorage();
    const stub = endpoint();
    const { signer, counter } = sessionSigner(owner, () => {
      throw new Error("user rejected");
    });
    const error = await streamOnce(openaiOver(syncFetch(ENDPOINT, { signer, fetch: stub.fetch }), 2)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(counter.keys).toBe(1);
  });

  it("refuses a wallet's 64-byte SyncKey signature and stores nothing", async () => {
    const owner = generatePrivateKey();
    const store = withStorage();
    const stub = endpoint();
    const { signer, counter } = sessionSigner(owner, (signature) => signature.slice(0, -2) as Hex);
    const error = await syncFetch(ENDPOINT, { signer, fetch: stub.fetch })("https://p1.vorq.co/v1/chat/completions", {
      method: "POST",
      body: "{}",
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).message).toMatch(/64-byte signature.*do not support/);
    expect(counter.keys).toBe(1);
    expect(store.length).toBe(0);
    expect(stub.seen).toEqual([]);
  });

  it("keeps one session per chain, registry and wallet", async () => {
    const store = withStorage();
    const stub = endpoint();
    const { signer, counter } = sessionSigner();
    const otherChain: SyncEndpoint = { ...ENDPOINT, chain: ChainContext.fromWire({ ...CHAIN, chain_id: 84532 }) };
    const otherRegistry: SyncEndpoint = {
      ...ENDPOINT,
      chain: ChainContext.fromWire({
        ...CHAIN,
        chain_id: 8453,
        contracts: { ...CHAIN.contracts, job_registry: "0x00000000000000000000000000000000000000aa" },
      }),
    };
    for (const e of [ENDPOINT, otherChain, otherRegistry, ENDPOINT]) {
      await syncFetch(e, { signer, fetch: stub.fetch })("https://p1.vorq.co/v1/chat/completions", {
        method: "POST",
        body: "{}",
      });
    }
    expect(counter.keys).toBe(3);
    expect([...store.items.keys()].sort()).toEqual(
      [ENDPOINT, otherChain, otherRegistry].map((e) => syncSessionKey(e, signer.address)).sort(),
    );
    expect(syncSessionKey(ENDPOINT, getAddress("0x000000000000000000000000000000000000beef"))).not.toBe(STORAGE_KEY);
  });

  it("sends a request with no body unsigned, and starts no session", async () => {
    const store = withStorage();
    const stub = endpoint(() => json({ object: "list", data: [] }));
    const { signer, counter } = sessionSigner();
    await syncFetch(ENDPOINT, { signer, fetch: stub.fetch })("https://p1.vorq.co/v1/models");
    expect(stub.seen.map((s) => s.payment)).toEqual([null]);
    expect(counter.keys).toBe(0);
    expect(store.length).toBe(0);
  });

  it("refuses without localStorage, before any prompt or request", async () => {
    vi.stubGlobal("localStorage", undefined);
    const stub = endpoint();
    const { signer, counter } = sessionSigner();
    const signed = syncFetch(ENDPOINT, { signer, fetch: stub.fetch });
    await expect(
      signed("https://p1.vorq.co/v1/chat/completions", { method: "POST", body: "{}" }),
    ).rejects.toThrow(ValidationError);
    await expect(
      signed("https://p1.vorq.co/v1/chat/completions", { method: "POST", body: "{}" }),
    ).rejects.toThrow(/localStorage/);
    expect(counter.keys).toBe(0);
    expect(stub.seen).toEqual([]);
  });
});

describe("syncFetch answers", () => {
  const signers = [
    ["a key", countingSigner],
    ["a session", sessionSigner],
  ] as const;

  it.each(signers)("raises TopUpRequired on a balance-short 402 with %s", async (_name, make) => {
    withStorage();
    const short = {
      error: { message: "balance short", type: "insufficient_funds", param: null, code: "insufficient_funds" },
      accepts: [{ scheme: "vorq-balance" }],
      owner: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      available: "0.01",
      lock: "0.2",
      topup_url: "https://api.vorq.co/v1/deposits/x402/0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    };
    const stub = endpoint(() => json(short, 402));
    const { signer } = make();
    const signed = syncFetch(ENDPOINT, { signer, fetch: stub.fetch });
    const direct = await signed("https://p1.vorq.co/v1/chat/completions", { method: "POST", body: "{}" }).catch(
      (error: unknown) => error,
    );
    expect(direct).toBeInstanceOf(TopUpRequired);
    expect(direct).toMatchObject({
      message: "balance short",
      statusCode: 402,
      owner: short.owner,
      available: "0.01",
      lock: "0.2",
      topupUrl: short.topup_url,
    });

    const error = await streamOnce(openaiOver(signed, 0)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(APIConnectionError);
    expect((error as APIConnectionError).cause).toBeInstanceOf(TopUpRequired);
  });

  it.each(signers.flatMap(([name, make]) => [
    [name, "payment_required", make],
    [name, "invalid_payment", make],
  ] as const))("returns any other 402 as it came, with %s: %s", async (_name, code, make) => {
    withStorage();
    const refusal = {
      error: { message: "refused", type: "invalid_request_error", param: null, code },
      accepts: [{ scheme: "vorq-balance" }],
    };
    const stub = endpoint(() => json(refusal, 402));
    const { signer } = make();
    const signed = syncFetch(ENDPOINT, { signer, fetch: stub.fetch });
    const direct = await signed("https://p1.vorq.co/v1/chat/completions", { method: "POST", body: "{}" });
    expect(direct.status).toBe(402);
    expect(await direct.json()).toEqual(refusal);
    const error = await streamOnce(openaiOver(signed, 0)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(APIError);
    expect(error).toMatchObject({ status: 402, code });
  });
});
