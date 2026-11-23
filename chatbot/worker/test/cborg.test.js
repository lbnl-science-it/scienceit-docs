import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessConfigError, cborgHeaders } from "../src/cborg.js";
import { embed } from "../src/rag/embed.js";
import { runIndexer } from "../src/rag/indexer.js";

const access = { CF_ACCESS_CLIENT_ID: "id.access", CF_ACCESS_CLIENT_SECRET: "s3cret" };

describe("cborgHeaders", () => {
  it("sends only the API key when no Access token is configured (local dev)", () => {
    const h = cborgHeaders({ CBORG_API_KEY: "k" });
    expect(h.Authorization).toBe("Bearer k");
    expect(h).not.toHaveProperty("CF-Access-Client-Id");
    expect(h).not.toHaveProperty("CF-Access-Client-Secret");
  });

  it("adds both Access headers when the service token is configured", () => {
    const h = cborgHeaders({ CBORG_API_KEY: "k", ...access });
    expect(h["CF-Access-Client-Id"]).toBe("id.access");
    expect(h["CF-Access-Client-Secret"]).toBe("s3cret");
  });

  it("refuses half a token rather than silently sending neither", () => {
    expect(() => cborgHeaders({ CBORG_API_KEY: "k", CF_ACCESS_CLIENT_ID: "id.access" }))
      .toThrow(/CF_ACCESS_CLIENT_SECRET/);
  });
});

describe("accessConfigError", () => {
  it("accepts both or neither", () => {
    expect(accessConfigError({})).toBeNull();
    expect(accessConfigError(access)).toBeNull();
  });

  it("names the missing half", () => {
    expect(accessConfigError({ CF_ACCESS_CLIENT_ID: "x" })).toBe("CF_ACCESS_CLIENT_SECRET");
    expect(accessConfigError({ CF_ACCESS_CLIENT_SECRET: "x" })).toBe("CF_ACCESS_CLIENT_ID");
  });
});

describe("embed through Access", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the service token and refuses to follow redirects", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ data: [{ index: 0, embedding: [3, 4] }] })
    );
    vi.stubGlobal("fetch", fetchMock);
    await embed({ CBORG_API_KEY: "k", CBORG_BASE_URL: "https://tunnel.example", ...access }, ["x"], "query");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://tunnel.example/embeddings");
    expect(init.headers["CF-Access-Client-Id"]).toBe("id.access");
    expect(init.redirect).toBe("manual");
  });

  it("treats an Access login redirect as a failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(null, { status: 302, headers: { Location: "https://x.cloudflareaccess.com/login" } })
    ));
    await expect(embed({ CBORG_API_KEY: "k" }, ["x"], "query")).rejects.toThrow(/HTTP 302/);
  });
});

describe("indexer with a half-set Access token", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("fails before spending any subrequests", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const env = { RAG_INDEX: {}, LLMS_FULL_URL: "https://d.example/llms-full.txt", CF_ACCESS_CLIENT_ID: "x" };
    await expect(runIndexer(env)).rejects.toThrow(/CF_ACCESS_CLIENT_SECRET/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The full POST /chat handler, with CBorg behind the Access-protected tunnel.
// ---------------------------------------------------------------------------
const ORIGIN = "https://docs.example";
const TUNNEL = "https://tunnel.example";
const IP = "198.51.100.7";

function chatEnv(overrides = {}) {
  const allow = { limit: async () => ({ success: true }) };
  return {
    CBORG_API_KEY: "k",
    CBORG_BASE_URL: TUNNEL,
    TURNSTILE_SECRET: "t",
    SESSION_SECRET: "s",
    ALLOWED_ORIGINS: ORIGIN,
    LLMS_FULL_URL: "https://d.example/llms-full.txt",
    RETRIEVAL_MODE: "full",
    RATE_LIMITER: allow,
    GLOBAL_LIMITER: allow,
    ...access,
    ...overrides,
  };
}

function chatRequest() {
  return new Request("https://worker.example/chat", {
    method: "POST",
    headers: {
      Origin: ORIGIN,
      "CF-Connecting-IP": IP,
      "Content-Type": "application/json",
      "X-Turnstile-Token": "tok",
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
}

/** Turnstile passes, the docs load, and CBorg answers with `upstream()`. */
function stubNetwork(upstream) {
  const calls = [];
  vi.stubGlobal("caches", { default: { match: async () => undefined, put: async () => {} } });
  vi.stubGlobal("fetch", vi.fn(async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    if (url.includes("challenges.cloudflare.com")) return Response.json({ success: true });
    if (url.endsWith("llms-full.txt")) return new Response("# Docs\n\nSome text.");
    return upstream();
  }));
  return calls;
}

describe("POST /chat through Access", () => {
  let worker;
  const ctx = { waitUntil() {} };
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ({ default: worker } = await import("../src/index.js"));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends the service token to /chat/completions without following redirects", async () => {
    const calls = stubNetwork(() => new Response("data: [DONE]\n\n", { status: 200 }));
    const res = await worker.fetch(chatRequest(), chatEnv(), ctx);
    expect(res.status).toBe(200);
    const call = calls.find((c) => c.url === `${TUNNEL}/chat/completions`);
    expect(call.init.headers["CF-Access-Client-Id"]).toBe("id.access");
    expect(call.init.headers["CF-Access-Client-Secret"]).toBe("s3cret");
    expect(call.init.redirect).toBe("manual");
  });

  it("returns 500 server_misconfigured on a half-set token, before any upstream call", async () => {
    const calls = stubNetwork(() => new Response("unreachable"));
    const res = await worker.fetch(chatRequest(), chatEnv({ CF_ACCESS_CLIENT_SECRET: undefined }), ctx);
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe("server_misconfigured");
    expect(calls).toEqual([]);
  });

  it("turns an Access login redirect into an upstream error, not a streamed page", async () => {
    stubNetwork(() => new Response("<html>login</html>", {
      status: 302,
      headers: { Location: "https://x.cloudflareaccess.com/login" },
    }));
    const res = await worker.fetch(chatRequest(), chatEnv(), ctx);
    expect(res.status).toBe(502);
    expect(res.headers.get("Content-Type")).not.toMatch(/event-stream/);
    expect((await res.json()).error.code).toBe("upstream_error");
  });
});
