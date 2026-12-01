/**
 * A handle belongs to the caller that minted it.
 *
 * The caller is identified by the Authorization header it sends: a hash of
 * the header value is stored with every task and context handle, and a
 * handle presented under any other credential, or under none, is answered
 * exactly as an unknown handle. Callers that send no credential at all
 * cannot be told apart, so they share one owner, as before.
 *
 * Client B below holds only what client A received: the task handle, the
 * context handle, the MCP task id and the requestState. Every replay must
 * fail without touching A's task, and A must keep full use of it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startFixtureAgent } from "../../fixtures/agent/index.js";
import { createBridge, type Bridge } from "../../src/server.js";
import {
  LEGACY_VERSION,
  TASKS_CLIENT_CAPABILITIES,
  expectError,
  expectResult,
  postModern,
  textOf,
} from "../helpers/mcp-http.js";

const A = "Bearer token-of-client-A";
const B = "Bearer token-of-client-B";

let agent: Awaited<ReturnType<typeof startFixtureAgent>>;
let bridge: Bridge;
let url: string;

beforeAll(async () => {
  agent = await startFixtureAgent({ port: 0 });
  bridge = await createBridge({ agents: { fixture: { cardUrl: agent.cardUrl } } });
  url = (await bridge.listen(0)).url;
});

afterAll(async () => {
  await bridge.close();
  await agent.close();
});

interface CallOptions {
  auth?: string | undefined;
  clientCapabilities?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

async function tool(name: string, args: Record<string, unknown>, options: CallOptions = {}) {
  return expectResult(
    await postModern(
      url,
      "tools/call",
      { name, arguments: { agent: "fixture", ...args }, ...(options.extra ?? {}) },
      {
        headers: { Authorization: options.auth },
        ...(options.clientCapabilities === undefined ? {} : { clientCapabilities: options.clientCapabilities }),
      },
    ),
  );
}

const envelopeOf = (result: Record<string, unknown>) =>
  result["structuredContent"] as { taskHandle?: string; contextHandle: string; status?: string };

/** What the bridge answers for a handle it never minted, the reference B must get. */
async function unknownHandleText(name: string, args: Record<string, unknown>): Promise<string> {
  return textOf(await tool(name, args, { auth: B }));
}

describe("task and context handles are bound to the caller's credential", () => {
  it("B cannot read A's task history with A's task handle", async () => {
    const sent = await tool("a2a_send_message", { text: "ask: A-private-canary" }, { auth: A });
    const handle = envelopeOf(sent).taskHandle!;
    const read = await tool("a2a_get_task", { taskHandle: handle, historyLength: 10 }, { auth: B });
    expect(read["isError"]).toBe(true);
    expect(JSON.stringify(read)).not.toContain("A-private-canary");
    expect(textOf(read)).toBe(
      (await unknownHandleText("a2a_get_task", { taskHandle: "tk_never_minted" })).replace(
        "tk_never_minted",
        handle,
      ),
    );
    const own = await tool("a2a_get_task", { taskHandle: handle, historyLength: 10 }, { auth: A });
    expect(own["isError"]).toBeFalsy();
    expect(JSON.stringify(own)).toContain("A-private-canary");
  });

  it("B cannot answer A's task, and A's task still waits for A", async () => {
    const sent = await tool("a2a_send_message", { text: "ask: size" }, { auth: A });
    const handle = envelopeOf(sent).taskHandle!;
    const answer = await tool("a2a_send_message", { text: "B-injected", taskHandle: handle }, { auth: B });
    expect(answer["isError"]).toBe(true);
    const own = await tool("a2a_get_task", { taskHandle: handle, historyLength: 10 }, { auth: A });
    expect(JSON.stringify(own)).not.toContain("B-injected");
    expect(envelopeOf(own).status).toBe("input_required");
  });

  it("B cannot cancel A's task", async () => {
    const sent = await tool("a2a_send_message", { text: "ask: colour" }, { auth: A });
    const handle = envelopeOf(sent).taskHandle!;
    const cancel = await tool("a2a_cancel_task", { taskHandle: handle }, { auth: B });
    expect(cancel["isError"]).toBe(true);
    const own = await tool("a2a_get_task", { taskHandle: handle }, { auth: A });
    expect(envelopeOf(own).status).toBe("input_required");
  });

  it("B cannot continue A's conversation with A's context handle", async () => {
    const sent = await tool("a2a_send_message", { text: "echo: hello" }, { auth: A });
    const context = envelopeOf(sent).contextHandle;
    const reuse = await tool("a2a_send_message", { text: "echo: B", contextHandle: context }, { auth: B });
    expect(reuse["isError"]).toBe(true);
    const own = await tool("a2a_send_message", { text: "echo: again", contextHandle: context }, { auth: A });
    expect(own["isError"]).toBeFalsy();
    expect(envelopeOf(own).contextHandle).toBe(context);
  });

  it("a caller without any credential cannot use a handle minted under one", async () => {
    const sent = await tool("a2a_send_message", { text: "ask: weight" }, { auth: A });
    const handle = envelopeOf(sent).taskHandle!;
    const read = await tool("a2a_get_task", { taskHandle: handle }, { auth: undefined });
    expect(read["isError"]).toBe(true);
  });

  it("B cannot get or cancel A's MCP task through the tasks extension", async () => {
    const created = expectResult(
      await postModern(
        url,
        "tools/call",
        { name: "a2a_send_message", arguments: { agent: "fixture", text: "slow: 1500" } },
        { clientCapabilities: TASKS_CLIENT_CAPABILITIES, headers: { Authorization: A } },
      ),
    );
    const taskId = created["taskId"] as string;
    const asB = { clientCapabilities: TASKS_CLIENT_CAPABILITIES, headers: { Authorization: B } };
    const get = expectError(await postModern(url, "tasks/get", { taskId }, asB));
    expect(get.code).toBe(-32602);
    const cancel = expectError(await postModern(url, "tasks/cancel", { taskId }, asB));
    expect(cancel.code).toBe(-32602);
    const own = expectResult(
      await postModern(url, "tasks/get", { taskId }, { clientCapabilities: TASKS_CLIENT_CAPABILITIES, headers: { Authorization: A } }),
    );
    expect(own["status"]).not.toBe("cancelled");
  });

  it("B cannot replay A's requestState to cancel A's task", async () => {
    const eliciting = { elicitation: {} };
    const first = await tool("a2a_send_message", { text: "ask: shape" }, { auth: A, clientCapabilities: eliciting });
    const key = Object.keys(first["inputRequests"] as Record<string, unknown>)[0]!;
    const replay = await tool(
      "a2a_send_message",
      { text: "ask: shape" },
      {
        auth: B,
        clientCapabilities: eliciting,
        extra: { inputResponses: { [key]: { action: "decline" } }, requestState: first["requestState"] },
      },
    );
    expect(replay["isError"]).toBe(true);
    expect(envelopeOf(replay).status).toBeUndefined();
  });

  it("B cannot answer A's MCP task through tasks/update", async () => {
    const withTasks = (auth: string) => ({ clientCapabilities: TASKS_CLIENT_CAPABILITIES, headers: { Authorization: auth } });
    const created = expectResult(
      await postModern(url, "tools/call", { name: "a2a_send_message", arguments: { agent: "fixture", text: "ask: depth" } }, withTasks(A)),
    );
    const taskId = created["taskId"] as string;
    const update = expectError(
      await postModern(
        url,
        "tasks/update",
        { taskId, inputResponses: { answer: { action: "accept", content: { answer: "B-injected" } } } },
        withTasks(B),
      ),
    );
    expect(update.code).toBe(-32602);
    const own = expectResult(await postModern(url, "tasks/get", { taskId }, withTasks(A)));
    expect(own["status"]).toBe("input_required");
  });

  it("refuses B on the 2025-11-25 route too, and A keeps its handle there", async () => {
    const sent = await tool("a2a_send_message", { text: "ask: legacy" }, { auth: A });
    const handle = envelopeOf(sent).taskHandle!;
    const legacyCall = async (auth: string) => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": LEGACY_VERSION,
          Authorization: auth,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "a2a_get_task", arguments: { agent: "fixture", taskHandle: handle } },
        }),
      });
      return response.text();
    };
    expect(await legacyCall(B)).toContain('"isError":true');
    expect(await legacyCall(A)).not.toContain('"isError":true');
  });

  it("answers an expired handle of another caller as unknown, not as expired", async () => {
    const shortLived = await createBridge({ agents: { fixture: { cardUrl: agent.cardUrl } }, handleTtlMs: 50 });
    const shortUrl = (await shortLived.listen(0)).url;
    try {
      const call = async (auth: string, args: Record<string, unknown>) =>
        expectResult(
          await postModern(
            shortUrl,
            "tools/call",
            { name: "a2a_get_task", arguments: { agent: "fixture", ...args } },
            { headers: { Authorization: auth } },
          ),
        );
      const sent = expectResult(
        await postModern(
          shortUrl,
          "tools/call",
          { name: "a2a_send_message", arguments: { agent: "fixture", text: "ask: ttl" } },
          { headers: { Authorization: A } },
        ),
      );
      const handle = envelopeOf(sent).taskHandle!;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(textOf(await call(B, { taskHandle: handle }))).toContain("Unknown handle");
      expect(textOf(await call(A, { taskHandle: handle }))).toContain("has expired");
    } finally {
      await shortLived.close();
    }
  });

  it("callers that send no credential cannot be told apart and keep sharing handles", async () => {
    const sent = await tool("a2a_send_message", { text: "ask: anonymous" }, { auth: undefined });
    const handle = envelopeOf(sent).taskHandle!;
    const read = await tool("a2a_get_task", { taskHandle: handle }, { auth: undefined });
    expect(read["isError"]).toBeFalsy();
  });
});
