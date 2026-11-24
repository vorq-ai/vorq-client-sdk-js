import { describe, expect, it, vi } from "vitest";
import {
  AuthenticationError,
  TransportError,
  ValidationError,
  VorqError,
} from "../src/errors.js";
import { DEFAULT_TIMEOUT_MS, Transport, signedDoor } from "../src/transport.js";

/** A fetch stub that answers a scripted queue and records what it was asked. */
function scripted(responses: Response[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (next === undefined) throw new Error("fetch called more times than scripted");
    return next;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

const ok = (body: unknown = { ok: true }) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const fail = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const RETRYABLE = { "x-vorq-retryable": "true" };

function build(responses: Response[], extra: Partial<ConstructorParameters<typeof Transport>[0]> = {}) {
  const { fetch, calls } = scripted(responses);
  const slept: number[] = [];
  const transport = new Transport({
    baseUrl: "http://node.test",
    fetch,
    sleep: async (ms) => void slept.push(ms),
    random: () => 0.5,
    ...extra,
  });
  return { transport, calls, slept };
}

describe("Transport", () => {
  it("joins the base url and the path, and appends params", async () => {
    const { transport, calls } = build([ok()]);
    await transport.request("GET", "/evm/asks", { params: { model: 7, skip: undefined } });
    expect(calls[0]!.url).toBe("http://node.test/evm/asks?model=7");
  });

  it("strips a trailing slash from the base url", async () => {
    const { transport, calls } = build([ok()], { baseUrl: "http://node.test/" });
    await transport.request("GET", "/key");
    expect(calls[0]!.url).toBe("http://node.test/key");
  });

  it("sends SIGN-IN-WITH-X on a gated door and on nothing else", async () => {
    const signIn = vi.fn(async () => "aGVhZGVy");
    const { transport, calls } = build([ok(), ok(), ok(), ok()], { hooks: { signIn } });
    await transport.request("GET", "/v1/balance");
    await transport.request("GET", "/v1/files/file_1/content");
    await transport.request("GET", "/v1/models");
    await transport.request("POST", "/v1/jobs");
    const headerOf = (i: number) => new Headers(calls[i]!.init.headers).get("sign-in-with-x");
    expect([headerOf(0), headerOf(1), headerOf(2), headerOf(3)]).toEqual([
      "aGVhZGVy",
      "aGVhZGVy",
      null,
      null,
    ]);
    // A public read does not even ask for the header, so it never prompts a wallet.
    expect(signIn).toHaveBeenCalledTimes(2);
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBeNull();
  });

  it("knows the gated doors by method and path", () => {
    for (const [method, path] of [
      ["GET", "/v1/balance"],
      ["POST", "/v1/deposits"],
      ["POST", "/v1/files"],
      ["GET", "/v1/files/f"],
      ["GET", "/v1/files/f/content"],
      ["POST", "/v1/batches"],
      ["GET", "/v1/batches"],
      ["GET", "/v1/batches/b"],
      ["POST", "/v1/batches/b/cancel"],
    ] as const) {
      expect(signedDoor(method, path)).toBe(true);
    }
    for (const [method, path] of [
      ["GET", "/evm/chain"],
      ["GET", "/evm/jobs"],
      ["GET", "/v1/jobs/0x1"],
      ["POST", "/v1/jobs"],
      ["POST", "/v1/jobs/0x1/cancel"],
      ["GET", "/v1/files"],
      ["GET", "/v1/files/"],
      ["POST", "/v1/balance"],
    ] as const) {
      expect(signedDoor(method, path)).toBe(false);
    }
  });

  it("retries only when x-vorq-retryable is true", async () => {
    const { transport, calls } = build([
      fail(503, { error: { message: "later" } }, RETRYABLE),
      ok(),
    ]);
    const resp = await transport.request("GET", "/evm/jobs");
    expect(resp.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("does not retry a 503 without the header", async () => {
    const { transport, calls } = build([fail(503, { error: { message: "later" } })]);
    await expect(transport.request("GET", "/evm/jobs")).rejects.toBeInstanceOf(VorqError);
    expect(calls).toHaveLength(1);
  });

  it("does not retry when the call opted out, even with the header", async () => {
    // Submissions pass retry:false so a job that already exists is never duplicated.
    const { transport, calls } = build([fail(503, { error: { message: "later" } }, RETRYABLE)]);
    await expect(
      transport.request("POST", "/v1/jobs", { retry: false }),
    ).rejects.toBeInstanceOf(VorqError);
    expect(calls).toHaveLength(1);
  });

  it("gives up after maxRetries and throws the last error", async () => {
    const { transport, calls } = build(
      Array.from({ length: 3 }, () => fail(503, { error: { message: "later" } }, RETRYABLE)),
      { maxRetries: 2 },
    );
    await expect(transport.request("GET", "/evm/jobs")).rejects.toThrowError("later");
    expect(calls).toHaveLength(3); // the first try plus two retries
  });

  it("backs off 0.5·2^attempt seconds plus jitter in [0, 0.25)", async () => {
    const { transport, slept } = build([
      fail(503, { error: { message: "later" } }, RETRYABLE),
      fail(503, { error: { message: "later" } }, RETRYABLE),
      ok(),
    ]);
    await transport.request("GET", "/evm/jobs");
    // random() is pinned at 0.5, so jitter is 0.125 s on both attempts.
    expect(slept).toEqual([625, 1125]);
  });

  /**
   * A re-signing client: `signInRefused` swaps the header the way the `Client`
   * does, so the retry can be shown to go out with the *new* one.
   */
  function resigning() {
    let header = "old";
    const signInRefused = vi.fn(async () => {
      header = "new";
      return true;
    });
    return { signInRefused, hooks: { signInRefused, signIn: async () => header } };
  }

  const refused = () =>
    fail(401, { error: { message: "expired", type: "authentication", code: "invalid_sign_in" } });
  const signInOf = (call: { init: RequestInit }) =>
    new Headers(call.init.headers).get("sign-in-with-x");

  it("re-signs on a 401 invalid_sign_in exactly once, then retries with the new header", async () => {
    const { signInRefused, hooks } = resigning();
    const { transport, calls } = build([refused(), ok()], { hooks });
    const resp = await transport.request("GET", "/v1/balance");
    expect(resp.status).toBe(200);
    expect(signInRefused).toHaveBeenCalledTimes(1);
    expect(signInRefused).toHaveBeenCalledWith("old");
    expect(signInOf(calls[0]!)).toBe("old");
    expect(signInOf(calls[1]!)).toBe("new");
  });

  it("re-signs a 401 even for a call that opted out of retries", async () => {
    // The door refused the request before reading its body, so nothing happened.
    const { signInRefused, hooks } = resigning();
    const { transport, calls } = build([refused(), ok()], { hooks });
    await expect(
      transport.request("POST", "/v1/deposits", { retry: false }),
    ).resolves.toBeTruthy();
    expect(signInRefused).toHaveBeenCalledTimes(1);
    expect(signInOf(calls[1]!)).toBe("new");
  });

  it("raises on a second 401 rather than re-signing again", async () => {
    const { signInRefused, hooks } = resigning();
    const { transport, calls } = build([refused(), refused()], { hooks });
    await expect(transport.request("GET", "/v1/balance")).rejects.toBeInstanceOf(
      AuthenticationError,
    );
    expect(signInRefused).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(signInOf(calls[1]!)).toBe("new");
  });

  it("re-signs again on a later request: the one-shot flag is per call, not per client", async () => {
    const { signInRefused, hooks } = resigning();
    const { transport, calls } = build([refused(), ok(), refused(), ok()], { hooks });
    await transport.request("GET", "/v1/balance");
    await transport.request("GET", "/v1/balance");
    expect(signInRefused).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(4);
  });

  it("does not re-sign a 401 with another code, or a 401 on a public door", async () => {
    const { signInRefused, hooks } = resigning();
    const other = build([fail(401, { error: { message: "no", code: "other" } })], { hooks });
    await expect(other.transport.request("GET", "/v1/balance")).rejects.toBeInstanceOf(
      AuthenticationError,
    );
    const open = build([refused()], { hooks });
    await expect(open.transport.request("GET", "/v1/jobs/0x1")).rejects.toBeInstanceOf(
      AuthenticationError,
    );
    expect(signInRefused).not.toHaveBeenCalled();
    expect(other.calls).toHaveLength(1);
    expect(open.calls).toHaveLength(1);
  });

  it("lets the 401 stand when the hook declines", async () => {
    const { transport, calls } = build([refused()], {
      hooks: { signIn: async () => "h", signInRefused: async () => false },
    });
    await expect(transport.request("GET", "/v1/balance")).rejects.toBeInstanceOf(
      AuthenticationError,
    );
    expect(calls).toHaveLength(1);
  });

  it("returns an allowed status to the caller instead of throwing", async () => {
    const { transport } = build([fail(402, { error: { message: "pay" } })]);
    const resp = await transport.request("POST", "/v1/jobs", { allowStatuses: [402] });
    expect(resp.status).toBe(402);
    await expect(resp.json()).resolves.toMatchObject({ error: { message: "pay" } });
  });

  it("maps the error class from the status and carries x-request-id", async () => {
    const { transport } = build([
      fail(400, { error: { message: "bad model", type: "invalid_request_error" } }, {
        "x-request-id": "req-9",
      }),
    ]);
    const err = await transport.request("GET", "/v1/models").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).requestId).toBe("req-9");
    expect((err as ValidationError).statusCode).toBe(400);
  });

  it("degrades when the error body is not JSON at all", async () => {
    const { fetch } = scripted([new Response("<html>502</html>", { status: 502 })]);
    const transport = new Transport({ baseUrl: "http://node.test", fetch });
    await expect(transport.request("GET", "/v1/models")).rejects.toThrowError("HTTP 502");
  });

  it("sends JSON with the right content-type", async () => {
    const { transport, calls } = build([ok()]);
    await transport.request("POST", "/v1/batches", { json: { a: 1 } });
    expect(new Headers(calls[0]!.init.headers).get("content-type")).toBe("application/json");
    expect(calls[0]!.init.body).toBe(JSON.stringify({ a: 1 }));
  });

  it("json() parses the body for the caller", async () => {
    const { transport } = build([ok({ chain_id: 84532 })]);
    await expect(transport.json("GET", "/evm/chain")).resolves.toEqual({ chain_id: 84532 });
  });
});

describe("a request that never becomes a response", () => {
  /** A fetch that always rejects with `reason`, counting its calls. */
  function refusing(reason: unknown) {
    const fetch = vi.fn(async () => {
      throw reason;
    });
    const transport = new Transport({
      baseUrl: "http://node.test",
      fetch: fetch as unknown as typeof globalThis.fetch,
      sleep: async () => {},
    });
    return { transport, fetch };
  }

  it("surfaces a dropped connection as a TransportError, not a bare TypeError", async () => {
    // Without the wrap this escapes as `TypeError: fetch failed`, which a caller
    // cannot tell apart from a TypeError thrown by a bug in this SDK.
    const dropped = new TypeError("fetch failed");
    const { transport } = refusing(dropped);
    const error = await transport.request("GET", "/evm/chain").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TransportError);
    expect(error).toBeInstanceOf(VorqError);
    expect(error).not.toBeInstanceOf(TypeError);
    expect((error as TransportError).cause).toBe(dropped);
    expect((error as TransportError).statusCode).toBeNull();
    expect((error as TransportError).message).toContain("could not be reached");
    expect((error as TransportError).message).toContain("http://node.test/evm/chain");
  });

  it("says timed out for the transport's own abort, and reached for a dead socket", async () => {
    // The two remedies differ — raise timeoutMs, or find the coordinator — so
    // the message has to say which happened. A single "request failed" for both
    // would pass any assertion that only checked the class.
    const timeout = new DOMException("The operation was aborted.", "TimeoutError");
    const timedOut = (await refusing(timeout)
      .transport.request("GET", "/evm/chain")
      .catch((e: unknown) => e)) as TransportError;
    expect(timedOut.message).toMatch(new RegExp(`timed out after ${DEFAULT_TIMEOUT_MS} ms`));
    expect(timedOut.message).not.toMatch(/could not be reached/);
    expect(timedOut.cause).toBe(timeout);

    const aborted = (await refusing(new DOMException("aborted", "AbortError"))
      .transport.request("GET", "/evm/chain")
      .catch((e: unknown) => e)) as TransportError;
    expect(aborted.message).toMatch(/aborted before it answered/);
  });

  it("does not retry it — a request that died on the wire may have landed", async () => {
    // `retry` is left at its default and the transport has its full three
    // retries available; a transport failure carries no `x-vorq-retryable`
    // marking, so it is thrown on the first attempt and the count says so.
    const { transport, fetch } = refusing(new TypeError("fetch failed"));
    await expect(transport.request("POST", "/v1/jobs")).rejects.toBeInstanceOf(TransportError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("discarded responses", () => {
  /** A response whose body records the moment it is cancelled. */
  function tracked(status: number, headers: Record<string, string> = {}) {
    const state = { cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode('{"error":{}}')),
      cancel: () => {
        state.cancelled = true;
      },
    });
    return {
      state,
      response: new Response(body, {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
    };
  }

  it("cancels the body of a response it retries past", async () => {
    // Under undici an abandoned body holds its connection until the socket is
    // garbage-collected, so a retry loop that never drains leaks one per attempt.
    const first = tracked(503, RETRYABLE);
    const { transport } = build([first.response, ok()]);
    await transport.request("GET", "/evm/jobs");
    expect(first.state.cancelled).toBe(true);
  });

  it("reads the body of the 401 it re-signs past, so nothing holds the connection", async () => {
    const signInRefused = vi.fn(async () => true);
    const expired = new Response(
      JSON.stringify({ error: { message: "expired", code: "invalid_sign_in" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
    const { transport } = build([expired, ok()], {
      hooks: { signInRefused, signIn: async () => "h" },
    });
    await transport.request("GET", "/v1/balance");
    expect(signInRefused).toHaveBeenCalledTimes(1);
    expect(expired.bodyUsed).toBe(true);
  });

  it("leaves the body of the response it raises from intact, so the error reads", async () => {
    // The last response is the one `errorFor` parses; cancelling that one would
    // trade a leak for an unreadable error.
    const { transport } = build([fail(400, { error: { message: "bad model" } })]);
    await expect(transport.request("GET", "/v1/models")).rejects.toThrowError("bad model");
  });
});

