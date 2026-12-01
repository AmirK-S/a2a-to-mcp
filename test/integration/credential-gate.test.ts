/**
 * The credential gate in front of the bridge.
 *
 * Two rules, both applied after the Host and Origin checks and before the SDK
 * sees the request:
 *   - an Authorization header that carries no credential at all, empty or a
 *     scheme alone such as `Bearer` (what `Bearer ${TOKEN}` becomes when the
 *     variable is unset), is answered 401 instead of becoming an owner;
 *   - with `bearerTokens`, which the CLI always sets unless started with
 *     --insecure-no-auth, a request that does not carry
 *     `Authorization: Bearer <one of them>` is answered 401.
 */
import { request as httpRequest } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startFixtureAgent } from "../../fixtures/agent/index.js";
import { createBridge, type Bridge } from "../../src/server.js";
import { LEGACY_VERSION, MODERN_VERSION, expectResult, postModern, textOf } from "../helpers/mcp-http.js";

const TOKEN_A = "token-of-client-A-0123456789abcdef";
const TOKEN_B = "token-of-client-B-0123456789abcdef";

let agent: Awaited<ReturnType<typeof startFixtureAgent>>;

beforeAll(async () => {
  agent = await startFixtureAgent({ port: 0 });
});

afterAll(async () => {
  await agent.close();
});

async function withBridge<T>(
  options: { bearerTokens?: string[] },
  run: (url: string, port: number) => Promise<T>,
  host?: string,
): Promise<T> {
  const bridge: Bridge = await createBridge({ agents: { fixture: { cardUrl: agent.cardUrl } }, ...options });
  const { url, port } = await bridge.listen(0, host);
  try {
    return await run(url, port);
  } finally {
    await bridge.close();
  }
}

const discover = (url: string, authorization: string | undefined) =>
  postModern(url, "server/discover", {}, { headers: { Authorization: authorization } });

/** One initialize on the 2025-11-25 route, the way Cursor opens. */
async function legacyInitialize(url: string, authorization: string | undefined): Promise<number> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": LEGACY_VERSION,
  };
  if (authorization !== undefined) headers["Authorization"] = authorization;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: "cursor-like", version: "0" } },
    }),
  });
  await response.text();
  return response.status;
}

async function tool(url: string, authorization: string | undefined, name: string, args: Record<string, unknown>) {
  return postModern(
    url,
    "tools/call",
    { name, arguments: { agent: "fixture", ...args } },
    { headers: { Authorization: authorization } },
  );
}

/** Raw request, so that the Host header is exactly the one written here. */
function discoverWithHost(port: number, host: string, authorization?: string): Promise<number> {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "server/discover",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
  const headers: Record<string, string | number> = {
    Host: host,
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN_VERSION,
    "Mcp-Method": "server/discover",
  };
  if (authorization !== undefined) headers["Authorization"] = authorization;
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: "127.0.0.1", port, path: "/mcp", method: "POST", headers }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end(payload);
  });
}

describe("an Authorization header without a credential (A02)", () => {
  const empty = ["", "Bearer", "Bearer   ", "Bearer\t", "Basic", "bearer"];

  it("is answered 401 on both routes, whether or not tokens are required", async () => {
    await withBridge({}, async (url) => {
      for (const value of empty) {
        expect((await discover(url, value)).status, JSON.stringify(value)).toBe(401);
        expect(await legacyInitialize(url, value), JSON.stringify(value)).toBe(401);
      }
    });
  });

  it("can no longer be shared: A sending `Bearer ` never mints a handle B could reach", async () => {
    await withBridge({}, async (url) => {
      const sent = await tool(url, "Bearer ", "a2a_send_message", { text: "ask: A02-canary" });
      expect(sent.status).toBe(401);
      expect(sent.raw).not.toContain("taskHandle");
    });
  });

  it("does not touch a header that carries a credential", async () => {
    await withBridge({}, async (url) => {
      expect((await discover(url, "Bearer some-token")).status).toBe(200);
      expect((await discover(url, undefined)).status).toBe(200);
    });
  });
});

describe("bearerTokens: a token is required", () => {
  it("answers 401 with a Bearer challenge to a request without the header, on both routes", async () => {
    await withBridge({ bearerTokens: [TOKEN_A] }, async (url) => {
      const modern = await discover(url, undefined);
      expect(modern.status).toBe(401);
      expect(modern.headers.get("www-authenticate")).toMatch(/^Bearer /);
      expect(await legacyInitialize(url, undefined)).toBe(401);
    });
  });

  it("answers 401 to an unknown token and serves a known one, scheme in any case", async () => {
    await withBridge({ bearerTokens: [TOKEN_A] }, async (url) => {
      expect((await discover(url, `Bearer ${TOKEN_B}`)).status).toBe(401);
      expect((await discover(url, `Bearer ${TOKEN_A}x`)).status).toBe(401);
      expect((await discover(url, TOKEN_A)).status).toBe(401);
      expect((await discover(url, `Basic ${TOKEN_A}`)).status).toBe(401);
      expect((await discover(url, `Bearer ${TOKEN_A}`)).status).toBe(200);
      expect((await discover(url, `bearer ${TOKEN_A}`)).status).toBe(200);
      expect(await legacyInitialize(url, `Bearer ${TOKEN_A}`)).toBe(200);
    });
  });

  it("still answers a foreign Host with 403 before asking for a token", async () => {
    await withBridge({ bearerTokens: [TOKEN_A] }, async (_url, port) => {
      expect(await discoverWithHost(port, "evil.example.com")).toBe(403);
    });
  });

  it("anonymous against anonymous: a client without the token cannot mint, so there is nothing to share", async () => {
    await withBridge({ bearerTokens: [TOKEN_A] }, async (url) => {
      const sent = await tool(url, undefined, "a2a_send_message", { text: "ask: anonymous-canary" });
      expect(sent.status).toBe(401);
      expect(sent.raw).not.toContain("taskHandle");
    });
  });

  it("the token holder keeps its task; a client without the token is refused before the handle is looked at", async () => {
    await withBridge({ bearerTokens: [TOKEN_A] }, async (url) => {
      const sent = expectResult(await tool(url, `Bearer ${TOKEN_A}`, "a2a_send_message", { text: "ask: holder-canary" }));
      const handle = (sent["structuredContent"] as { taskHandle: string }).taskHandle;
      const stranger = await tool(url, undefined, "a2a_get_task", { taskHandle: handle, historyLength: 10 });
      expect(stranger.status).toBe(401);
      expect(stranger.raw).not.toContain("holder-canary");
      const cancel = await tool(url, undefined, "a2a_cancel_task", { taskHandle: handle });
      expect(cancel.status).toBe(401);
      const own = expectResult(await tool(url, `Bearer ${TOKEN_A}`, "a2a_get_task", { taskHandle: handle, historyLength: 10 }));
      expect(JSON.stringify(own)).toContain("holder-canary");
      expect((own["structuredContent"] as { status: string }).status).toBe("input_required");
    });
  });

  it("two clients with two tokens keep their handles apart", async () => {
    await withBridge({ bearerTokens: [TOKEN_A, TOKEN_B] }, async (url) => {
      const sent = expectResult(await tool(url, `Bearer ${TOKEN_A}`, "a2a_send_message", { text: "ask: two-tokens-canary" }));
      const handle = (sent["structuredContent"] as { taskHandle: string }).taskHandle;
      const read = expectResult(await tool(url, `Bearer ${TOKEN_B}`, "a2a_get_task", { taskHandle: handle }));
      expect(read["isError"]).toBe(true);
      expect(textOf(read)).toContain("Unknown handle");
      expect(JSON.stringify(read)).not.toContain("two-tokens-canary");
    });
  });

  it("A16: bound to 0.0.0.0, a request that forges a loopback Host still needs the token", async () => {
    await withBridge(
      { bearerTokens: [TOKEN_A] },
      async (_url, port) => {
        expect(await discoverWithHost(port, "127.0.0.1")).toBe(401);
        expect(await discoverWithHost(port, "127.0.0.1", `Bearer ${TOKEN_A}`)).toBe(200);
      },
      "0.0.0.0",
    );
  });

  it("refuses an empty token list or an unusable token instead of serving without a check", async () => {
    await expect(createBridge({ agents: { fixture: { cardUrl: agent.cardUrl } }, bearerTokens: [] })).rejects.toThrow(
      /bearerTokens/,
    );
    await expect(
      createBridge({ agents: { fixture: { cardUrl: agent.cardUrl } }, bearerTokens: ["has space"] }),
    ).rejects.toThrow(/bearerTokens/);
  });
});
