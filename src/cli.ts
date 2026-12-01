#!/usr/bin/env node
/**
 * Command line entry point.
 *
 *   a2a-to-mcp --config ./agents.json [--port 8931] [--host 127.0.0.1]
 *              [--token <token>]... [--insecure-no-auth]
 *
 * The configuration file names the A2A agents to expose. On startup the
 * bridge prints its URL and the .mcp.json block to paste into a client, so
 * wiring it up is a copy and not a lookup in the README.
 *
 * Every request must carry a bearer token. Without --token or
 * A2A_TO_MCP_TOKEN, one is generated at startup and printed in that block.
 * --insecure-no-auth serves without a token, on a loopback host only.
 */
import { randomBytes } from "node:crypto";

import { ConfigError, loadConfig } from "./config.js";
import { BEARER_TOKEN, createBridge } from "./server.js";

/** Environment variable holding the token, preferred to --token, which shows in the process list. */
const TOKEN_ENV = "A2A_TO_MCP_TOKEN";

interface CliArguments {
  configPath: string;
  port: number | undefined;
  host: string | undefined;
  tokens: string[];
  insecureNoAuth: boolean;
}

const USAGE =
  "Usage: a2a-to-mcp --config <file> [--port <number>] [--host <address>]\n" +
  "                  [--token <token>]... [--insecure-no-auth]\n" +
  "\n" +
  "  --config            JSON file declaring the A2A agents to expose, by alias.\n" +
  "  --port              TCP port to bind. Defaults to the config file, then to 8931.\n" +
  "  --host              Address to bind. Defaults to the config file, then to 127.0.0.1.\n" +
  "  --token             Bearer token every request must carry. Repeat it to give each\n" +
  `                      client its own. ${TOKEN_ENV} adds one and stays out of the\n` +
  "                      process list. Without either, a token is generated at startup\n" +
  "                      and printed in the .mcp.json block.\n" +
  "  --insecure-no-auth  Serve without any token, loopback host only. Every process\n" +
  "                      that reaches the port can use the bridge, and clients that\n" +
  "                      send no Authorization header share their task handles.\n";

export function parseArguments(argv: readonly string[]): CliArguments {
  let configPath: string | undefined;
  let port: number | undefined;
  let host: string | undefined;
  const tokens: string[] = [];
  let insecureNoAuth = false;

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case "--config":
      case "-c":
        configPath = requireValue(argv, index, flag);
        index += 1;
        break;
      case "--port":
      case "-p": {
        const raw = requireValue(argv, index, flag);
        const parsed = Number.parseInt(raw, 10);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
          throw new Error(`--port expects an integer in [0, 65535], received ${JSON.stringify(raw)}`);
        }
        port = parsed;
        index += 1;
        break;
      }
      case "--host":
      case "-H":
        host = requireValue(argv, index, flag);
        index += 1;
        break;
      case "--token":
        if (argv[index + 1]?.startsWith("-")) {
          throw new Error(`--token cannot take a value that starts with "-". Give such a token through ${TOKEN_ENV}.`);
        }
        tokens.push(requireValue(argv, index, flag));
        index += 1;
        break;
      case "--insecure-no-auth":
        insecureNoAuth = true;
        break;
      case "--help":
      case "-h":
        process.stdout.write(USAGE);
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument ${JSON.stringify(String(flag))}.\n\n${USAGE}`);
    }
  }

  if (configPath === undefined) {
    throw new Error(`--config is required.\n\n${USAGE}`);
  }
  return { configPath, port, host, tokens, insecureNoAuth };
}

/**
 * The tokens the bridge requires: those given, or one generated. undefined
 * only for --insecure-no-auth, which cannot be combined with a token.
 */
function resolveAuth(
  args: CliArguments,
  env: NodeJS.ProcessEnv,
): { tokens: string[]; generated: boolean } | { tokens: undefined; generated: false } {
  const fromEnv = env[TOKEN_ENV];
  if (fromEnv !== undefined && fromEnv === "") {
    throw new Error(`${TOKEN_ENV} is set but empty. Unset it to get a generated token, or give it a value.`);
  }
  const given = [...args.tokens, ...(fromEnv === undefined ? [] : [fromEnv])];
  if (args.insecureNoAuth) {
    if (given.length > 0) {
      throw new Error(`--insecure-no-auth cannot be combined with --token or ${TOKEN_ENV}.`);
    }
    return { tokens: undefined, generated: false };
  }
  for (const token of args.tokens) {
    if (!BEARER_TOKEN.test(token)) {
      throw new Error(`--token is not a usable bearer token (letters, digits and -._~+/= only).`);
    }
  }
  if (fromEnv !== undefined && !BEARER_TOKEN.test(fromEnv)) {
    throw new Error(`${TOKEN_ENV} is not a usable bearer token (letters, digits and -._~+/= only).`);
  }
  if (given.length > 0) {
    return { tokens: given, generated: false };
  }
  return { tokens: [randomBytes(32).toString("hex")], generated: true };
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function requireValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`${flag} expects a value.`);
  }
  return value;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  const config = await loadConfig(args.configPath);

  const auth = resolveAuth(args, process.env);
  const host = args.host ?? config.host;
  if (auth.tokens === undefined && !isLoopback(host)) {
    // The Host check stops a browser, not a client that writes its own
    // headers: off loopback, only a token keeps other machines out.
    throw new Error(
      `--insecure-no-auth is only allowed on a loopback host, not ${JSON.stringify(host)}. ` +
        `Use --token or ${TOKEN_ENV} to listen on another address.`,
    );
  }

  const bridge = await createBridge({
    agents: config.agents,
    handleTtlMs: config.handleTtlMs,
    allowedHosts: config.allowedHosts,
    ...(auth.tokens === undefined ? {} : { bearerTokens: auth.tokens }),
  });
  const address = await bridge.listen(args.port ?? config.port, host);

  const aliases = Object.keys(config.agents);
  process.stdout.write(`a2a-to-mcp listening on ${address.url}\n`);
  process.stdout.write(`agents: ${aliases.join(", ")}\n`);
  if (auth.tokens === undefined) {
    process.stderr.write(
      "WARNING: started with --insecure-no-auth. Every process that can reach this port can use the bridge, " +
        "and clients that send no Authorization header share their task and context handles.\n",
    );
  } else if (auth.generated) {
    process.stdout.write(`token: generated for this run, set ${TOKEN_ENV} to keep one across restarts\n`);
  } else {
    process.stdout.write(`token: ${auth.tokens.length} given by --token or ${TOKEN_ENV}, not printed\n`);
  }
  process.stdout.write("\nPaste this into .mcp.json:\n");
  const entry: Record<string, unknown> = { type: "http", url: address.url };
  if (auth.tokens !== undefined) {
    entry["headers"] = { Authorization: `Bearer ${auth.generated ? auth.tokens[0] : "<your token>"}` };
  }
  process.stdout.write(`${JSON.stringify({ mcpServers: { "a2a-to-mcp": entry } }, null, 2)}\n`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write("\nshutting down\n");
    void bridge.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((error: unknown) => {
  const message =
    error instanceof ConfigError || error instanceof Error ? error.message : String(error);
  process.stderr.write(`a2a-to-mcp: ${message}\n`);
  process.exitCode = 1;
});
