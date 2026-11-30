import { describe, expect, it, vi } from "vitest";
import { AuthenticationError, ValidationError, VorqError } from "../src/errors.js";
import { verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { Client } from "../src/client.js";
import { generateResultKey, SealedBoxCipher } from "../src/crypto/cipher.js";
import { AccountSigner } from "../src/signer/account.js";
import { PrivateKeySigner } from "../src/signer/private-key.js";
import { signInHeader } from "../src/siwx.js";

const KEY = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a";
const ADDRESS = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";

const CHAIN = {
  chain_id: 84532,
  contracts: {
    job_registry: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
    provider_registry: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    ask_registry: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0",
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  },
  decimals: 6,
  token_domain: { name: "USDC", version: "2" },
  fee_bps: 100,
  head_block: 900,
  block_time_ms: 2000,
};

/** One route's answer. `Promise` so a test can hold a request in flight. */
type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** A fake coordinator: routes by `METHOD /path`, records every hit. */
function node(routes: Record<string, Route>) {
  const hits: string[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const key = `${init.method ?? "GET"} ${url.pathname}`;
    hits.push(`${key}${url.search}`);
    const handler = routes[key];
    if (handler === undefined) {
      return new Response(JSON.stringify({ error: { message: `no route ${key}` } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return handler(url, init);
  });
  return { fetch: fetchImpl as unknown as typeof globalThis.fetch, hits };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });

const SIGN_IN = "sign-in-with-x";

/** A header's fields, decoded. */
function fieldsOf(header: string): Record<string, string> {
  return JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Record<string, string>;
}

/** Whether a header's signature signs the EIP-4361 text its fields describe, for its address. */
async function signsItsFields(header: string): Promise<boolean> {
  const f = fieldsOf(header);
  const message = createSiweMessage({
    domain: f.domain!,
    address: f.address as `0x${string}`,
    statement: f.statement,
    uri: f.uri!,
    version: "1",
    chainId: Number(f.chainId!.split(":")[1]),
    nonce: f.nonce!,
    issuedAt: new Date(f.issuedAt!),
    expirationTime: new Date(f.expirationTime!),
  });
  return verifyMessage({
    address: f.address as `0x${string}`,
    message,
    signature: f.signature as `0x${string}`,
  });
}

const BALANCE = {
  owner: ADDRESS,
  balance: "1",
  reserved: "0",
  available: "1",
  deposit_fee: "0.002",
  exit_at: null,
};

const REFUSED = () =>
  json(
    { error: { message: "expired", type: "authentication", code: "invalid_sign_in" } },
    { status: 401 },
  );

function client(
  routes: Record<string, Route>,
  options: ConstructorParameters<typeof Client>[0] = {},
) {
  const { fetch, hits } = node(routes);
  return {
    hits,
    client: new Client({
      baseUrl: "http://node.test",
      signer: new PrivateKeySigner(KEY),
      fetch,
      ...options,
    }),
  };
}

describe("the sign-in header", () => {
  it("signs a gated door with the base URL's host and origin and the chain's id, and reuses it", async () => {
    const seen: Array<string | null> = [];
    const { client: c, hits } = client({
      "GET /evm/chain": () => json(CHAIN),
      "GET /v1/balance": (_u, init) => {
        seen.push(new Headers(init.headers).get(SIGN_IN));
        return json(BALANCE);
      },
    });
    await c.balance();
    await c.balance();
    expect(seen[0]).toBeTruthy();
    expect(seen[1]).toBe(seen[0]);
    expect(c.signInHeader).toBe(seen[0]);
    const f = fieldsOf(seen[0]!);
    expect(Object.keys(f)).toEqual([
      "domain",
      "address",
      "uri",
      "version",
      "chainId",
      "type",
      "nonce",
      "issuedAt",
      "expirationTime",
      "signature",
    ]);
    expect(f).toMatchObject({
      domain: "node.test",
      address: ADDRESS,
      uri: "http://node.test",
      version: "1",
      chainId: "eip155:84532",
      type: "eip191",
    });
    expect(Date.parse(f.expirationTime!) - Date.parse(f.issuedAt!)).toBe(300_000);
    expect(new Date(f.issuedAt!).toISOString()).toBe(f.issuedAt);
    expect(await signsItsFields(seen[0]!)).toBe(true);
    // The balance is the signer's: no owner rides on the query.
    expect(hits.filter((h) => h.startsWith("GET /v1/balance"))).toEqual([
      "GET /v1/balance",
      "GET /v1/balance",
    ]);
  });

  it("sends no header on a public read, and signs nothing for one", async () => {
    const signer = new PrivateKeySigner(KEY);
    const spy = vi.spyOn(signer, "signMessage");
    const headers: Array<string | null> = [];
    const { client: c } = client(
      {
        "GET /evm/chain": (_u, init) => {
          headers.push(new Headers(init.headers).get(SIGN_IN));
          return json(CHAIN);
        },
        "GET /evm/asks": (_u, init) => {
          headers.push(new Headers(init.headers).get(SIGN_IN));
          return json({ asks: [], as_of_block: 1 });
        },
      },
      { signer },
    );
    await c.chainContext();
    await c.asks();
    expect(headers).toEqual([null, null]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("re-signs ahead of expiry: a header with under a minute left is not sent", async () => {
    const seen: string[] = [];
    const { client: c } = client(
      {
        "GET /evm/chain": () => json(CHAIN),
        "GET /v1/balance": (_u, init) => {
          seen.push(new Headers(init.headers).get(SIGN_IN)!);
          return json(BALANCE);
        },
      },
      { signInTtlSeconds: 30 },
    );
    await c.balance();
    await c.balance();
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
    expect(fieldsOf(seen[0]!).nonce).not.toBe(fieldsOf(seen[1]!).nonce);
  });

  it("shares one signature between concurrent gated requests", async () => {
    const signer = new PrivateKeySigner(KEY);
    const spy = vi.spyOn(signer, "signMessage");
    const seen = new Set<string>();
    const { client: c } = client(
      {
        "GET /evm/chain": () => json(CHAIN),
        "GET /v1/balance": (_u, init) => {
          seen.add(new Headers(init.headers).get(SIGN_IN)!);
          return json(BALANCE);
        },
      },
      { signer },
    );
    await Promise.all([c.balance(), c.balance(), c.balance()]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(seen.size).toBe(1);
  });

  it("re-signs once on a 401 invalid_sign_in, and the retry carries the new header", async () => {
    const seen: string[] = [];
    const { client: c } = client({
      "GET /evm/chain": () => json(CHAIN),
      "GET /v1/balance": (_u, init) => {
        seen.push(new Headers(init.headers).get(SIGN_IN)!);
        return seen.length === 1 ? REFUSED() : json(BALANCE);
      },
    });
    await expect(c.balance()).resolves.toMatchObject({ available: "1" });
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
    expect(c.signInHeader).toBe(seen[1]);
  });

  it("lets a second 401 stand rather than re-signing forever", async () => {
    let hits = 0;
    const { client: c } = client({
      "GET /evm/chain": () => json(CHAIN),
      "GET /v1/balance": () => {
        hits += 1;
        return REFUSED();
      },
    });
    await expect(c.balance()).rejects.toBeInstanceOf(AuthenticationError);
    expect(hits).toBe(2);
  });

  it("does not re-sign on a 401 that is not about the sign-in", async () => {
    let hits = 0;
    const { client: c } = client({
      "GET /evm/chain": () => json(CHAIN),
      "GET /v1/balance": () => {
        hits += 1;
        return json({ error: { message: "other", code: "something_else" } }, { status: 401 });
      },
    });
    await expect(c.balance()).rejects.toBeInstanceOf(AuthenticationError);
    expect(hits).toBe(1);
  });

  it("does not re-sign for a 401 another request already re-signed past", async () => {
    const signer = new PrivateKeySigner(KEY);
    const spy = vi.spyOn(signer, "signMessage");
    let first: string | null = null;
    let release: (() => void) | null = null;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refused = 0;
    const { client: c } = client(
      {
        "GET /evm/chain": () => json(CHAIN),
        // Refuses the first header it sees and accepts any newer one; the
        // second refusal is held until the first request has re-signed.
        "GET /v1/balance": async (_u, init) => {
          const header = new Headers(init.headers).get(SIGN_IN)!;
          first ??= header;
          if (header === first) {
            refused += 1;
            if (refused > 1) await held;
            return REFUSED();
          }
          return json(BALANCE);
        },
      },
      { signer },
    );
    const a = c.balance();
    const b = c.balance();
    await a;
    release!();
    await b;
    expect(spy).toHaveBeenCalledTimes(2); // the first header, and exactly one re-sign
  });

  it("clears the signing guard when a signature fails, rather than wedging the client", async () => {
    const signer = new PrivateKeySigner(KEY);
    vi.spyOn(signer, "signMessage").mockRejectedValueOnce(new Error("declined"));
    const { client: c } = client(
      { "GET /evm/chain": () => json(CHAIN), "GET /v1/balance": () => json(BALANCE) },
      { signer },
    );
    await expect(c.balance()).rejects.toThrowError("declined");
    await expect(c.balance()).resolves.toMatchObject({ available: "1" });
  });

  it("uses a pre-signed header as it is with no signer, and lets its 401 stand", async () => {
    const header = await signInHeader(new PrivateKeySigner(KEY), {
      domain: "node.test",
      uri: "http://node.test",
      chainId: 84532,
      ttlSeconds: 600,
    });
    const seen: Array<string | null> = [];
    let refuse = false;
    const { fetch, hits } = node({
      "GET /v1/balance": (_u, init) => {
        seen.push(new Headers(init.headers).get(SIGN_IN));
        return refuse ? REFUSED() : json(BALANCE);
      },
    });
    const c = new Client({ baseUrl: "http://node.test", signInHeader: header, fetch });
    expect(c.signer).toBeNull();
    expect(c.signInHeader).toBe(header);
    await c.balance();
    expect(seen).toEqual([header]);
    refuse = true;
    await expect(c.balance()).rejects.toBeInstanceOf(AuthenticationError);
    // Nothing else was read: no chain context, no second attempt.
    expect(hits).toEqual(["GET /v1/balance", "GET /v1/balance"]);
  });

  it("refuses a gated door with neither a signer nor a header, before the request", async () => {
    const { fetch, hits } = node({});
    const c = new Client({ baseUrl: "http://node.test", fetch });
    expect(c.signer).toBeNull();
    await expect(c.balance()).rejects.toBeInstanceOf(ValidationError);
    expect(hits).toEqual([]);
  });

  it("refuses a signInTtlSeconds outside 1 to 3600, and a pre-signed value that is not a header", () => {
    for (const ttl of [0, 3601, 1.5, -1]) {
      expect(() => client({}, { signInTtlSeconds: ttl })).toThrowError(ValidationError);
    }
    expect(() => client({}, { signInTtlSeconds: 3600 })).not.toThrow();
    expect(() => client({}, { signInHeader: "not-a-header" })).toThrowError(ValidationError);
  });
});

describe("the result key", () => {
  it("takes an explicit resultKey and opens with it", async () => {
    const key = generateResultKey();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    const c = new Client({ baseUrl: "http://node.test", signer: new AccountSigner(privateKeyToAccount(KEY)), resultKey: key });
    const cipher = await c.resultCipher();
    expect(cipher!.publicKey).toBe(new SealedBoxCipher(key).publicKey);
  });

  it("refuses to derive one for an AccountSigner, before any prompt", async () => {
    const account = privateKeyToAccount(KEY);
    const spy = vi.spyOn(account, "signMessage");
    const c = new Client({ baseUrl: "http://node.test", signer: new AccountSigner(account) });
    const error = await c.resultCipher().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).code).toBe("result_key_required");
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses cipher and resultKey together", () => {
    expect(
      () =>
        new Client({ baseUrl: "http://node.test", cipher: SealedBoxCipher.generate(), resultKey: generateResultKey() }),
    ).toThrowError(ValidationError);
  });
});

describe("chainContext", () => {
  it("reads GET /evm/chain once and caches it for the client's life", async () => {
    const { client: c, hits } = client({ "GET /evm/chain": () => json(CHAIN) });
    const first = await c.chainContext();
    const second = await c.chainContext();
    expect(second).toBe(first);
    expect(hits.filter((h) => h.startsWith("GET /evm/chain"))).toHaveLength(1);
  });

  it("refuses a body missing a contract instead of signing against a guess", async () => {
    const { job_registry, ...rest } = CHAIN.contracts;
    const { client: c } = client({
      "GET /evm/chain": () => json({ ...CHAIN, contracts: rest }),
    });
    await expect(c.chainContext()).rejects.toBeInstanceOf(ValidationError);
  });

  it("shares one read between concurrent callers, never handing out two contexts", async () => {
    // Caching the value rather than the promise leaves a window in which both
    // callers see an empty cache. Two contexts in flight is the thing the cache
    // exists to prevent: they can disagree about the registry being signed against.
    const { client: c, hits } = client({ "GET /evm/chain": () => json(CHAIN) });
    const [first, second] = await Promise.all([c.chainContext(), c.chainContext()]);
    expect(second).toBe(first);
    expect(hits.filter((h) => h.startsWith("GET /evm/chain"))).toHaveLength(1);
  });

  it("does not latch a failed read — the next call retries it", async () => {
    // Caching the promise must not cache a rejection: one bad minute on the relay
    // would otherwise take the client down for its whole life.
    let failing = true;
    const { client: c, hits } = client({
      "GET /evm/chain": () => {
        if (failing) {
          failing = false;
          return json({ error: { message: "relay unavailable" } }, { status: 500 });
        }
        return json(CHAIN);
      },
    });
    await expect(c.chainContext()).rejects.toBeInstanceOf(VorqError);
    expect((await c.chainContext()).chainId).toBe(84532);
    expect(hits.filter((h) => h.startsWith("GET /evm/chain"))).toHaveLength(2);
  });
});

describe("the reads", () => {
  it("reads ask rates as the USD strings the node sent", async () => {
    const { client: c, hits } = client({
      "GET /evm/asks": () =>
        json({
          asks: [{ provider_id: 7, model_id: 3, sla: 3600, rate_in: "340282366920938463463374607431768.211455", rate_out: "0" }],
          as_of_block: 900,
        }),
    });
    const book = await c.asks({ model: 3 });
    expect(hits.at(-1)).toContain("?model=3");
    // Past any double, and exact: a string is never rounded on the way in.
    expect(book.asks[0]!.rateIn).toBe("340282366920938463463374607431768.211455");
    expect(book.asks[0]!.rateOut).toBe("0");
    expect(book.asks[0]!.providerId).toBe(7);
    expect(book.asOfBlock).toBe(900n);
  });

  it("reads an ask rate that is not a USD string as zero, and a double past 2^53 as no block", async () => {
    // `1e30` does not survive a double: it comes back as
    // 1000000000000000019884624838656, thirteen digits invented, so the
    // block number is refused. A rate as a JSON number is not a USD string at
    // all; the display listing's policy is "0".
    const { client: c } = client({
      "GET /evm/asks": () =>
        new Response(
          '{"asks":[{"provider_id":1,"model_id":1,"sla":1,"rate_in":1e30,' +
            '"rate_out":"0.05"}],"as_of_block":1e30}',
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const book = await c.asks();
    expect(book.asOfBlock).toBeNull();
    expect(book.asks[0]!.rateIn).toBe("0");
    expect(book.asks[0]!.rateOut).toBe("0.05");
    expect(book.asks[0]!.providerId).toBe(1);
  });

  it("filters the job book by chain-state name, model id, provider id and owner", async () => {
    const { client: c, hits } = client({
      "GET /evm/jobs": () => json({ jobs: [], as_of_block: 900 }),
    });
    await c.jobs({ state: "Open", model: 3, provider: 7, owner: ADDRESS, limit: 50 });
    const query = hits.at(-1)!;
    expect(query).toContain("state=Open");
    expect(query).toContain("model=3");
    expect(query).toContain("provider=7");
    expect(query).toContain(`owner=${encodeURIComponent(ADDRESS)}`);
    expect(query).toContain("limit=50");
  });

  it("reads a job's client-shaped status straight off the node", async () => {
    const { client: c } = client({
      "GET /v1/jobs/0xdead": () =>
        json({
          id: "0xdead",
          object: "job",
          model: "a/model",
          status: "in_progress",
          in_progress_at: "1786000000",
          result_cid: null,
          vorq: { job_id: "0xdead", sla_secs: 3600, rate_in: "10", rate_out: "20", gas_fee: "0.03", fee: "0" },
          as_of_block: 900,
        }),
    });
    // `Client.job` hands back the real `JobHandle`, whose `status()` is the wire
    // status string — the row itself is the handle's to hold and re-read, and
    // `result()` is what reads the terms off it.
    expect(await c.job("0xdead").status()).toBe("in_progress");
  });

  it("percent-encodes a job id into the path", async () => {
    // The chain-shaped read is where this is still assertable. `JobHandle`'s own
    // reads interpolate the id unescaped, exactly as the authority does
    // (`vorq/_handles.py:88`), and a job id is 32 hex bytes for which the two
    // spellings are the same string — so pinning an escape there would be this
    // SDK answering differently from the other for an id neither can be handed.
    const { client: c, hits } = client({
      "GET /evm/jobs/a%2Fb": () => json({ job_id: "a/b", gas_fee: "0.03", fee: "0" }),
    });
    await c.evmJob("a/b");
    expect(hits.at(-1)).toBe("GET /evm/jobs/a%2Fb");
  });

  it("reads the chain-shaped job row through evmJob, passed through untouched", async () => {
    const row = { job_id: "0xdead", state: 1, provider_id: 7, model_id: 3, gas_fee: "0.03", fee: "0", as_of_block: 900 };
    const { client: c, hits } = client({
      "GET /evm/jobs/0xdead": () => json(row),
    });
    // The chain shape is the node's, not the client's: no camel-casing and no
    // coercion, so a column this spec never named still reaches the caller.
    expect(await c.evmJob("0xdead")).toEqual(row);
    expect(hits.at(-1)).toBe("GET /evm/jobs/0xdead");
  });

  it("reads a provider record and an allowlist", async () => {
    const { client: c } = client({
      "GET /evm/providers/7": () =>
        json({ provider_id: 7, operator: ADDRESS, name: "Acme", endpoint: "https://acme.vorq.co", box_key: `0x${"ab".repeat(32)}`, listed: true, as_of_block: 900 }),
      "GET /evm/providers/8": () =>
        json({ provider_id: 8, operator: ADDRESS, name: null, endpoint: null, box_key: `0x${"ab".repeat(32)}`, listed: true, as_of_block: 900 }),
      "GET /evm/providers/9": () =>
        json({ provider_id: 9, operator: ADDRESS, name: 9, endpoint: null, box_key: `0x${"ab".repeat(32)}`, listed: true, as_of_block: 900 }),
      "GET /evm/providers/10": () =>
        json({ provider_id: 10, operator: ADDRESS, name: null, endpoint: 10, box_key: `0x${"ab".repeat(32)}`, listed: true, as_of_block: 900 }),
      "GET /evm/allowlist": () =>
        json({ entries: [{ key: `0x${"cd".repeat(32)}`, status: 1, entry: {} }], as_of_block: 900 }),
    });
    expect(await c.providers(7)).toMatchObject({ providerId: 7, name: "Acme", endpoint: "https://acme.vorq.co" });
    expect(await c.providers(8)).toMatchObject({ name: null, endpoint: null });
    await expect(c.providers(10)).rejects.toThrow(/GET \/evm\/providers\/10: endpoint is not a string or null/);
    await expect(c.providers(9)).rejects.toThrow(/GET \/evm\/providers\/9: name is not a string or null/);
    expect((await c.allowlist()).entries).toHaveLength(1);
  });

  it("reads the escrow key announcement, which serves its key bare", async () => {
    const bare = "ab".repeat(32);
    const { client: c } = client({
      "GET /key": () => json({ escrow_public_key: bare, evidence: { kind: "mock" }, issued_at: 1786000000 }),
    });
    const announcement = await c.escrowKey();
    // No 0x: `GET /key` builds this by hand, while every `bytes` column on the
    // /evm wire is prefixed. Spec 04 normalizes both at one door.
    expect(announcement.escrowPublicKey).toBe(bare);
  });

  it("retrieves a model whose name spans path segments", async () => {
    const { client: c, hits } = client({
      // The fake node keys on the raw pathname, so the key carries the `%3A`
      // that `encodeURIComponent` produces for `:`. The real node decodes the
      // wildcard remainder (`catalog.ts:70`), so both spellings land on the
      // one stored name; the slashes stay literal so the wildcard spans them.
      "GET /v1/models/org/model%3Afp8": () =>
        json({ id: "org/model:fp8", object: "model", owned_by: "vorq", vorq: { model_id: 3, enabled: true } }),
    });
    await c.models.retrieve("org/model:fp8");
    expect(hits.at(-1)).toBe("GET /v1/models/org/model%3Afp8");
  });

  it("refuses a job row whose gas_fee is not a USD string, on every job read", async () => {
    // `gas_fee` is money the owner paid on claim; a row without it cannot say
    // what the job cost.
    const row = { job_id: "0xdead", state: 1, gas_fee: "0.03", fee: "0" };
    const book = (jobs: unknown[]) =>
      client({ "GET /evm/jobs": () => json({ jobs, as_of_block: 900 }) }).client.jobs();
    const one = (body: unknown) =>
      client({ "GET /evm/jobs/0xdead": () => json(body) }).client.evmJob("0xdead");
    const status = (vorq: unknown) =>
      client({
          "GET /v1/jobs/0xdead": () => json({ id: "0xdead", status: "queued", vorq }),
      }).client.job("0xdead").status();
    await expect(book([row])).resolves.toBeDefined();
    await expect(one(row)).resolves.toEqual(row);
    await expect(status({ gas_fee: "0.03", fee: "0" })).resolves.toBe("queued");
    for (const gas_fee of [1, undefined, "1e30", "-1", "$0.03"]) {
      await expect(book([{ ...row, gas_fee }])).rejects.toBeInstanceOf(VorqError);
      await expect(one({ ...row, gas_fee })).rejects.toBeInstanceOf(VorqError);
      await expect(status({ gas_fee, fee: "0" })).rejects.toBeInstanceOf(VorqError);
    }
    await expect(book([null])).rejects.toBeInstanceOf(VorqError);
    await expect(status(null)).rejects.toBeInstanceOf(VorqError);
  });

  it("refuses a job row whose fee is not a USD string, on every job read", async () => {
    // `fee` is the protocol fee settlement took; a row without it cannot say
    // what the job cost.
    const row = { job_id: "0xdead", state: 4, gas_fee: "0.03", fee: "0.00125" };
    const book = (jobs: unknown[]) =>
      client({ "GET /evm/jobs": () => json({ jobs, as_of_block: 900 }) }).client.jobs();
    const one = (body: unknown) =>
      client({ "GET /evm/jobs/0xdead": () => json(body) }).client.evmJob("0xdead");
    const status = (vorq: unknown) =>
      client({
          "GET /v1/jobs/0xdead": () => json({ id: "0xdead", status: "queued", vorq }),
      }).client.job("0xdead").status();
    await expect(book([row])).resolves.toBeDefined();
    await expect(one(row)).resolves.toEqual(row);
    await expect(status({ gas_fee: "0.03", fee: "0" })).resolves.toBe("queued");
    for (const fee of [1, undefined, null, "1e30", "-1", "$0.03"]) {
      await expect(book([{ ...row, fee }])).rejects.toThrow(/fee is not a USD decimal string/);
      await expect(one({ ...row, fee })).rejects.toThrow(/fee is not a USD decimal string/);
      await expect(status({ gas_fee: "0.03", fee })).rejects.toThrow(/vorq\.fee is not a USD decimal string/);
    }
  });

  it("sends the job order the caller asked for, and nothing when it did not", async () => {
    const { client: c, hits } = client({
      "GET /evm/jobs": () => json({ jobs: [], as_of_block: 900 }),
    });
    await c.jobs({ owner: ADDRESS, order: "newest", limit: 50 });
    expect(hits.at(-1)).toContain("order=newest");
    await c.jobs({ owner: ADDRESS });
    expect(hits.at(-1)).not.toContain("order=");
  });

  it("reads a wallet's summary: counts as numbers, the sum as a USD string", async () => {
    const { client: c, hits } = client({
      "GET /evm/jobs/summary": () =>
        json({
          jobs: 4,
          completed: 1,
          escrowed: "0.000213",
          by_model: [
            { model_id: 3, jobs: 2, completed: 0, escrowed: "0.000001" },
            { model_id: 7, jobs: 2, completed: 1, escrowed: "0.000212" },
          ],
          as_of_block: 900,
        }),
    });
    const summary = await c.jobsSummary({ owner: ADDRESS });
    expect(hits.at(-1)).toContain(`owner=${encodeURIComponent(ADDRESS)}`);
    expect(summary).toEqual({
      jobs: 4,
      completed: 1,
      escrowed: "0.000213",
      byModel: [
        { modelId: 3, jobs: 2, completed: 0, escrowed: "0.000001" },
        { modelId: 7, jobs: 2, completed: 1, escrowed: "0.000212" },
      ],
      asOfBlock: 900n,
    });
  });

  it("refuses a summary whose figures are unreadable, rather than printing zero", async () => {
    const bad = (body: Record<string, unknown>) =>
      client({ "GET /evm/jobs/summary": () => json(body) }).client.jobsSummary({
        owner: ADDRESS,
      });
    const base = { jobs: 1, completed: 0, escrowed: "5", by_model: [], as_of_block: 1 };
    await expect(bad(base)).resolves.toBeDefined();
    await expect(bad({ ...base, escrowed: 5 })).rejects.toBeInstanceOf(VorqError);
    await expect(bad({ ...base, escrowed: "5." })).rejects.toBeInstanceOf(VorqError);
    await expect(bad({ ...base, jobs: "1" })).rejects.toBeInstanceOf(VorqError);
    await expect(bad({ ...base, jobs: 1e30 })).rejects.toBeInstanceOf(VorqError);
    await expect(bad({ ...base, by_model: "none" })).rejects.toBeInstanceOf(VorqError);
    // A `null` row, not a `TypeError` out of `Object.hasOwn(null, …)`.
    await expect(bad({ ...base, by_model: [null] })).rejects.toBeInstanceOf(VorqError);
  });

  it("refuses a summary owner that is not a string, with nothing on the wire", async () => {
    const { client: c, hits } = client({
      "GET /evm/jobs/summary": () => json({}),
    });
    // The owner is the whole filter: a non-string one is either a wallet the
    // caller did not name or a whole-book scan, and neither is worth a request.
    await expect(
      c.jobsSummary({ owner: 7 as unknown as string }),
    ).rejects.toBeInstanceOf(VorqError);
    await expect(
      c.jobsSummary({} as { owner: string }),
    ).rejects.toBeInstanceOf(VorqError);
    // No query at all: a `VorqError`, not a `TypeError` out of `Object.hasOwn(undefined, …)`.
    await expect(
      c.jobsSummary(undefined as unknown as { owner: string }),
    ).rejects.toBeInstanceOf(VorqError);
    expect(hits).toEqual([]);
  });
});

describe("models.list", () => {
  it("hands back a copy, so a caller sorting it does not rewrite the cache", async () => {
    // Sorting or splicing a returned list is the ordinary thing to do with it.
    // Returning the cache itself makes that rewrite the catalog every later
    // `paramsSchema` lookup reads — and an emptied cache is not a *null* one,
    // so nothing re-fetches: the lookup just quietly stops finding the model.
    const schema = { type: "object", properties: {} };
    const { client: c, hits } = client({
      "GET /v1/models": () =>
        json({
          object: "list",
          data: [
            { id: "b/model", object: "model", vorq: { model_id: 2 } },
            { id: "a/model", object: "model", vorq: { model_id: 1, params_schema: schema } },
          ],
        }),
    });
    const first = await c.models.list();
    expect(first.map((m) => m.id)).toEqual(["b/model", "a/model"]);

    first.sort((x, y) => x.id.localeCompare(y.id));
    first.splice(0, first.length);

    // The catalog is untouched, and answers from cache without re-reading.
    expect(await c.models.paramsSchema("a/model")).toEqual(schema);
    expect(hits.filter((h) => h.startsWith("GET /v1/models"))).toHaveLength(1);

    // And each call gets its own array.
    const second = await c.models.list();
    expect(second).not.toBe(first);
    expect(second.map((m) => m.id)).toEqual(["b/model", "a/model"]);
    expect(await c.models.list()).not.toBe(second);
  });
});

describe("models.paramsSchema", () => {
  it("returns null for every model today — no schema, never wrong validation", async () => {
    const { client: c, hits } = client({
      "GET /v1/models": () =>
        json({ object: "list", data: [{ id: "a/model", object: "model", vorq: { model_id: 3, enabled: true } }] }),
    });
    expect(await c.models.paramsSchema("a/model")).toBeNull();
    // Cached: the second lookup does not re-read the catalog.
    expect(await c.models.paramsSchema("a/model")).toBeNull();
    expect(hits.filter((h) => h.startsWith("GET /v1/models"))).toHaveLength(1);
  });

  it("returns null for a model the catalog does not carry", async () => {
    const { client: c } = client({
      "GET /v1/models": () => json({ object: "list", data: [] }),
    });
    expect(await c.models.paramsSchema("nope")).toBeNull();
  });
});
