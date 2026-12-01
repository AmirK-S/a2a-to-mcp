# Changelog

All notable changes to this project are documented here. The format follows Keep a Changelog, and the project follows Semantic Versioning.

## [Unreleased]

## [0.2.0] - unreleased

### Breaking: the command line requires a token by default

- Every request to a bridge started from the command line must now carry `Authorization: Bearer <token>`, or it is answered 401. Without `--token` or `A2A_TO_MCP_TOKEN`, the bridge generates a 256-bit token at startup and prints it in the `.mcp.json` block, under `headers`. A generated token changes at every start. A client configured for 0.1.0, without `headers`, gets 401 on every request.
- Migrating takes two steps: 1. Start the bridge and copy the `headers` line it prints. 2. Add it to each client entry (Claude Code `.mcp.json`, Cursor `.cursor/mcp.json`), or set `A2A_TO_MCP_TOKEN` to keep one token.
- If Claude Code reports `Dynamic Client Registration rejected (HTTP 404)`, the entry has no `headers`: the bridge answered 401 and Claude Code went looking for an OAuth login instead of showing the bridge's message. Paste the block the bridge prints on startup. To keep one token across restarts, set `A2A_TO_MCP_TOKEN` before starting the bridge; `--token` does the same and can be repeated to give each client its own token, but shows in the process list. `--insecure-no-auth` serves without a token, as 0.1.0 did, with a warning, on a loopback host only; clients that send no `Authorization` header then share their handles.
- The CLI refuses to start on an empty `A2A_TO_MCP_TOKEN`, on a token outside the RFC 7235 token68 syntax, on `--insecure-no-auth` combined with a token, and on `--insecure-no-auth` with a host other than loopback.
- An `Authorization` header that carries no credential, empty or a scheme alone such as `Bearer`, is answered 401 in every mode, library included, instead of being hashed into one owner that every client sending it would share.

### Security

- Task handles, context handles, MCP task ids and the multi-round-trip `requestState` are now bound to the caller that received them. In 0.1.0, any client holding one of them, for example from a log, a shared transcript or an injected tool result, could read the task history of another client, answer its pending task, continue its conversation, cancel its task, and do the same through `tasks/get`, `tasks/update`, `tasks/cancel` and a replayed `requestState`. The caller is identified by a SHA-256 hash of its `Authorization` header; a handle presented under another value, or none, is answered exactly as an unknown handle, expired or not. The default token of the command line, above, makes sure a client has a value at all. Clients that share a value share one owner, because nothing distinguishes them: clients wired with the same token, clients behind a gateway that sends one value for all its users, and clients that send no `Authorization` header to a bridge started with `--insecure-no-auth` or embedded without `bearerTokens`.
- `Origin` is now validated against the same allowlist as `Host` (loopback plus `allowedHosts`), as the README already stated. 0.1.0 did not check it; a browser could not exploit that, because the cross-origin preflight is answered 405 and a `text/plain` POST 415. A request without `Origin` is still accepted; `Origin: null` and browser extension origins now get 403.

### Changed

- Library API: `createBridge` takes `bearerTokens`, the tokens a request must carry; absent, no token is required, an empty list is refused.
- Library API: `TaskStore.mintFor`, `TaskStore.resolve`, `BridgeHandles.mintContext`, `BridgeHandles.resolveContext`, `messageEnvelope`, `taskEnvelope`, `resultEnvelope`, `TasksService.createTask`, `TasksService.handle`, `MrtrService.ask` and `MrtrService.resume` take the caller as an extra argument (`callerOf(headers)`). The configuration file is unchanged.
- `npm run conformance` starts the bridge with `--insecure-no-auth`: the pinned suite cannot send an `Authorization` header and has no authorization scenario. The totals are unchanged.

## [0.1.0] - 2026-09-06

First release. Targets A2A v1.0.1 and MCP 2026-07-28, with the 2025-11-25 route served on the same endpoint.

### Added

- `server/discover` announcing `2026-07-28` and the `io.modelcontextprotocol/tasks` extension; `initialize` for `2025-11-25` clients.
- Four tools: `a2a_discover`, `a2a_send_message`, `a2a_get_task`, `a2a_cancel_task`, with opaque task and context handles that expire.
- `agent` is optional when exactly one agent is configured: the tool schema carries that alias as its default. With two or more it stays required.
- Tasks extension on the modern route: `CreateTaskResult` from `a2a_send_message`, `tasks/get`, `tasks/update`, `tasks/cancel`, fed by `SendStreamingMessage` or `GetTask`.
- Multi-round-trip for clients that declare `elicitation`: an A2A `INPUT_REQUIRED` becomes one form elicitation and the replay answers the same A2A task.
- Translation of the four part kinds, of artifacts, of the nine task states and of the nine typed A2A errors, with every loss reported.
- DNS rebinding protection through `Host` and `Origin` validation, loopback by default, `allowedHosts` in the configuration.
- Configuration file, validated field by field, with dotted paths in the error messages.
- Deterministic A2A fixture agent, integration tests against the official `helloworld` sample, official MCP conformance suite with a justified baseline.

### Known limitations

- No authentication on either side.
- As of 2026-09-06, the two clients measured against this bridge, Claude Code and Cursor, do not declare the extension; it is exercised by the test suite and by any client that opts in per request.
- Two workarounds for the reference SDK are in place, see the README and `docs/END-OF-LIFE.md`.

[Unreleased]: https://github.com/AmirK-S/a2a-to-mcp/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/AmirK-S/a2a-to-mcp/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/AmirK-S/a2a-to-mcp/releases/tag/v0.1.0
