/**
 * The command line, run as a user runs it: the safe default, the token the
 * user brings, and the explicit opt-out.
 *
 * Each case starts src/cli.ts in a child process through tsx, reads what it
 * prints, and talks to it over HTTP.
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { postModern } from "../helpers/mcp-http.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
// node runs src/cli.ts itself, through the tsx loader. The tsx launcher would
// be a parent process: killing it leaves the bridge running, orphaned.
const CLI_ARGV = ["--import", "tsx", "src/cli.ts"];
const UNREACHABLE_CARD = "http://127.0.0.1:9/.well-known/agent-card.json";

let workdir: string;
let configPath: string;

// Every bridge a test starts, so that a failing test cannot leave one running.
const spawned = new Set<ChildProcess>();

function launch(args: string[], extraEnv: Record<string, string | undefined>): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, [...CLI_ARGV, "--config", configPath, "--port", "0", ...args], {
    cwd: ROOT,
    env: env(extraEnv),
  });
  spawned.add(child);
  child.once("close", () => spawned.delete(child));
  return child;
}

afterEach(() => {
  for (const child of spawned) child.kill("SIGKILL");
  spawned.clear();
});

beforeAll(async () => {
  workdir = await mkdtemp(join(tmpdir(), "a2a-to-mcp-cli-"));
  configPath = join(workdir, "agents.json");
  await writeFile(configPath, JSON.stringify({ agents: { fixture: { cardUrl: UNREACHABLE_CARD } } }));
});

afterAll(async () => {
  await rm(workdir, { recursive: true, force: true });
});

interface Started {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  /** The .mcp.json block printed on startup, parsed. */
  block: { mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }> };
  url: string;
}

function env(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env };
  delete out["A2A_TO_MCP_TOKEN"];
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Starts the CLI and resolves once the block is printed. */
function start(args: string[], extraEnv: Record<string, string | undefined> = {}): Promise<Started> {
  return new Promise((ok, ko) => {
    const child = launch(args, extraEnv);
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      ko(new Error(`CLI did not print its block. stdout:\n${out}\nstderr:\n${err}`));
    }, 15_000);
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const json = out.slice(out.indexOf("{"));
      try {
        const block = JSON.parse(json) as Started["block"];
        clearTimeout(timer);
        ok({ child, stdout: () => out, stderr: () => err, block, url: block.mcpServers["a2a-to-mcp"]!.url });
      } catch {
        // block not complete yet
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      ko(new Error(`CLI exited with ${code}. stdout:\n${out}\nstderr:\n${err}`));
    });
  });
}

/** Runs the CLI expecting it to refuse to start. */
function refuse(args: string[], extraEnv: Record<string, string | undefined> = {}): Promise<{ code: number | null; stderr: string }> {
  return new Promise((ok) => {
    const child = launch(args, extraEnv);
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      ok({ code, stderr: err });
    });
  });
}

async function stop(started: Started): Promise<void> {
  if (started.child.exitCode !== null) return;
  await new Promise<void>((ok) => {
    started.child.once("close", () => ok());
    started.child.kill("SIGTERM");
  });
}

const discover = (url: string, authorization?: string) =>
  postModern(url, "server/discover", {}, { headers: { Authorization: authorization } });

describe("default: a token generated at startup", () => {
  it("prints it in the .mcp.json block and answers 401 without it", async () => {
    const started = await start([]);
    try {
      const entry = started.block.mcpServers["a2a-to-mcp"]!;
      expect(entry.type).toBe("http");
      const authorization = entry.headers?.["Authorization"];
      expect(authorization).toMatch(/^Bearer [0-9a-f]{64}$/);
      expect((await discover(started.url)).status).toBe(401);
      expect((await discover(started.url, "Bearer not-the-token-0000000000")).status).toBe(401);
      expect((await discover(started.url, authorization)).status).toBe(200);
      expect(started.stderr()).not.toMatch(/WARNING/);
    } finally {
      await stop(started);
    }
  });

  it("generates a different token at every start", async () => {
    const one = await start([]);
    const first = one.block.mcpServers["a2a-to-mcp"]!.headers?.["Authorization"];
    await stop(one);
    const two = await start([]);
    const second = two.block.mcpServers["a2a-to-mcp"]!.headers?.["Authorization"];
    await stop(two);
    expect(first).not.toBe(second);
  });
});

describe("a token the user brings", () => {
  const token = "user-chosen-token-0123456789abcdef";

  it("is read from A2A_TO_MCP_TOKEN, required, and never printed", async () => {
    const started = await start([], { A2A_TO_MCP_TOKEN: token });
    try {
      expect(started.stdout()).not.toContain(token);
      expect(started.block.mcpServers["a2a-to-mcp"]!.headers?.["Authorization"]).toBe("Bearer <your token>");
      expect((await discover(started.url)).status).toBe(401);
      expect((await discover(started.url, `Bearer ${token}`)).status).toBe(200);
    } finally {
      await stop(started);
    }
  });

  it("is read from --token, which may be repeated, one token per client", async () => {
    const other = "second-client-token-0123456789abcd";
    const started = await start(["--token", token, "--token", other]);
    try {
      expect(started.stdout()).not.toContain(token);
      expect(started.block.mcpServers["a2a-to-mcp"]!.headers?.["Authorization"]).toBe("Bearer <your token>");
      expect((await discover(started.url)).status).toBe(401);
      expect((await discover(started.url, `Bearer ${token}`)).status).toBe(200);
      expect((await discover(started.url, `Bearer ${other}`)).status).toBe(200);
    } finally {
      await stop(started);
    }
  });

  it("refuses to start on an empty A2A_TO_MCP_TOKEN or a token with spaces", async () => {
    const empty = await refuse([], { A2A_TO_MCP_TOKEN: "" });
    expect(empty.code).toBe(1);
    expect(empty.stderr).toMatch(/A2A_TO_MCP_TOKEN/);
    const spaced = await refuse(["--token", "two words"]);
    expect(spaced.code).toBe(1);
    expect(spaced.stderr).toMatch(/--token/);
  });

  it("does not echo the value of an invalid --token", async () => {
    const secret = "secret avec espace";
    const refused = await refuse(["--token", secret]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/--token is not a usable bearer token/);
    expect(refused.stderr).not.toContain("secret");
  });

  it("says why a --token value that starts with a dash is refused", async () => {
    const refused = await refuse(["--token", "-abc"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("A2A_TO_MCP_TOKEN");
    expect(refused.stderr).not.toContain("-abc");
  });
});

describe("--insecure-no-auth: the explicit opt-out", () => {
  it("serves without a token, prints a block without headers, and warns on stderr", async () => {
    const started = await start(["--insecure-no-auth"]);
    try {
      expect(started.block.mcpServers["a2a-to-mcp"]!.headers).toBeUndefined();
      expect((await discover(started.url)).status).toBe(200);
      expect(started.stderr()).toMatch(/WARNING/);
      expect(started.stderr()).toMatch(/--insecure-no-auth/);
    } finally {
      await stop(started);
    }
  });

  it("refuses to be combined with a token", async () => {
    const both = await refuse(["--insecure-no-auth", "--token", "user-chosen-token-0123456789abcdef"]);
    expect(both.code).toBe(1);
    const fromEnv = await refuse(["--insecure-no-auth"], { A2A_TO_MCP_TOKEN: "user-chosen-token-0123456789abcdef" });
    expect(fromEnv.code).toBe(1);
  });

  it("A16: refuses a host other than loopback, where the Host check is no access control", async () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10"]) {
      const refused = await refuse(["--insecure-no-auth", "--host", host]);
      expect(refused.code, host).toBe(1);
      expect(refused.stderr, host).toMatch(/loopback/);
    }
  });
});
