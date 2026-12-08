# Configuration

Credentials, client configuration, the write policy and the HTTP transport.

## Setup

Install dependencies and build the CLI:

```sh
npm install
npm run build
```

Set one Pleo credential in the MCP server environment. The server never accepts
credentials as tool arguments.

For standalone API keys:

```sh
export PLEO_API_KEY="your-pleo-api-key"
```

For OAuth access tokens:

```sh
export PLEO_ACCESS_TOKEN="your-oauth-access-token"
```

Optional hardening settings:

```sh
export PLEO_BASE_URL="https://external.pleo.io"
export PLEO_TIMEOUT_MS=30000
export PLEO_AUDIT_LOG="/absolute/path/to/pleo-audit.jsonl"
```

## Claude Or Cursor Config

Use the stdio server for local MCP clients:

```json
{
  "mcpServers": {
    "pleo": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server-pleo/dist/transports/stdio.js"],
      "env": {
        "PLEO_API_KEY": "your-pleo-api-key",
        "PLEO_TIMEOUT_MS": "30000"
      }
    }
  }
}
```

During development:

```json
{
  "mcpServers": {
    "pleo": {
      "command": "npm",
      "args": ["run", "dev", "--prefix", "/absolute/path/to/mcp-server-pleo"],
      "env": {
        "PLEO_API_KEY": "your-pleo-api-key",
        "PLEO_AUDIT_LOG": "/absolute/path/to/pleo-audit.jsonl"
      }
    }
  }
}
```

## Write Policy

Writes are blocked unless explicitly enabled:

```sh
export PLEO_ENABLE_WRITES=true
export PLEO_POLICY_PATH="/absolute/path/to/pleo-policy.json"
export PLEO_AUDIT_LOG="/absolute/path/to/pleo-audit.jsonl"
```

Example policy:

```json
{
  "writesEnabled": true,
  "allowedOperations": ["PUT /v3/export-jobs/:id/items", "POST /v3/export-job-events"],
  "deniedOperationPatterns": ["DELETE", "archive"],
  "maxBodyBytes": 20000
}
```

Write flow:

1. Call `pleo_prepare_request` with the method, path, query, body, and business
   reason.
2. Inspect the returned `preparedRequest`, `operation`, and `operationHash`.
3. Call `pleo_commit_prepared_request` with the full prepared request, matching
   `confirmOperationHash`, and an `idempotencyKey`.

Prepared requests are signed with HMAC-SHA256 and expire after 15 minutes. At
commit the server verifies the signature, re-derives the operation from the
method and path, and re-applies the write allowlist and policy file. Set
`PLEO_PREPARE_SECRET` to share the signing key across server instances or
restarts; when unset, a random per-process key is used.

The idempotency key is stored only as a hash in the audit log. When provided,
the server sends it upstream as `Idempotency-Key`.

## HTTP Transport

The default transport is stdio. A Streamable HTTP endpoint is available for
clients that need it:

```sh
npm run dev:http
```

Environment:

```sh
export MCP_HTTP_HOST=127.0.0.1
export PORT=3000
export MCP_HTTP_TOKEN="$(openssl rand -hex 32)"
export MCP_ALLOWED_ORIGINS="http://localhost:5173"
```

| Variable | Default | Meaning |
|---|---|---|
| `MCP_HTTP_HOST` / `HOST` | `127.0.0.1` | Bind address. |
| `PORT` | `3000` | Listen port (1-65535). |
| `MCP_HTTP_TOKEN` | - | Bearer token required on `/mcp`; at least 32 printable ASCII characters (e.g. `openssl rand -hex 32`). Required for a non-loopback bind or `MCP_ALLOW_ANY_ORIGIN=true`. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Serve `/mcp` without a token on a non-loopback bind or with `MCP_ALLOW_ANY_ORIGIN` (logs a warning). Only when access is restricted by other means. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Largest accepted request body; larger bodies get 413. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated exact `Origin` values allowed. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any `Origin`; requires `MCP_HTTP_TOKEN`. |
| `MCP_ALLOWED_HOSTS` | see below | Comma-separated host names accepted in the `Host` header. |
| `MCP_AUTH_FAILURE_LIMIT` | `20` | Failed authentications per client address and window before further failures get 429; `0` disables. |
| `MCP_AUTH_FAILURE_WINDOW_MS` | `60000` | Window for the limit above. |
| `PLEO_TIMEOUT_MS` | `30000` | Upstream request timeout (1-600000 ms). |

The server refuses to start when it would expose `/mcp` without a token: a
non-loopback bind or `MCP_ALLOW_ANY_ORIGIN=true` without `MCP_HTTP_TOKEN`
(unless `MCP_HTTP_ALLOW_UNAUTHENTICATED=true`). Invalid numbers or booleans in
these variables also stop it at startup instead of being ignored. On a loopback
bind, only `localhost`, `127.0.0.1`, `[::1]` or the bind address are accepted
in the `Host` header (DNS-rebinding protection); set `MCP_ALLOWED_HOSTS` to
change this. `GET /healthz` answers without authentication.

Endpoint:

```text
POST http://127.0.0.1:3000/mcp
```
