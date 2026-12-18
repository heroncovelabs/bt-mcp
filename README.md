# bt-mcp

Read-only Bittensor MCP server & typed tool hub for coding and operational agents (`finney_chain_status`, `subnet_epoch_window`, `subnet_metagraph_summary`, `wallet_balance_readonly`). Enforces strict read-only call guards, subnet-qualified tool registries, spend/rate policies, and newline-delimited JSON-RPC 2.0 stdio framing.

Built and maintained by **The Ormas team** (MIT License). Zero telemetry, zero wallet signing, zero extrinsic submission.

## Modules

- `src/registry.ts` — Deterministic subnet-qualified MCP tool registry (`buildToolRegistry`, `qualifyToolName`)
- `src/guard.ts` — Strict read-only call guard & policy enforcement (`CallGuard`)
- `src/rpc.ts` — Synchronous JSON-RPC 2.0 MCP request dispatcher (`handleMcpRequest`)
- `src/tools.ts` — Read-only Bittensor tool definitions & handlers (`listToolDefinitions`, `buildReadOnlyToolHandlers`)
- `src/server.ts` — Async JSON-RPC 2.0 MCP stdio server (`createStdioServer`, `handleStdioMcpRequest`)

## Quick Start

```bash
npm ci
npm test
npx tsc --noEmit
```
