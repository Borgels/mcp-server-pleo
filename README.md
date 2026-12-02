# mcp-server-pleo

TypeScript MCP server for the Pleo API. It is intentionally boring good: typed,
documented, read-first, policy-aware, credential-sane, and audit-friendly.

This is an independent, unofficial project. It is not developed, endorsed or supported by Pleo.

> "Pleo" and the Pleo
> API are referenced only to describe what this server talks to. You need your
> own Pleo API credentials, and use of the API is subject to Pleo's own terms.

## Scope

The server exposes the current Pleo API through three layers:

- Curated MCP tools for connection checks, auth introspection, companies and
  their balance, employees, chart of accounts, VAT codes, bookkeeping
  categories, vendors, tags and tag groups, teams, accounting entries
  (expenses) and their receipts, export jobs, export job items, and export
  items.
- Named change tools for vendors, tags and tag groups, teams, receipts on
  card purchases, export jobs, the chart of accounts, VAT codes, bookkeeping
  categories and employees (see [Changes](#changes)). None moves money: Pleo's
  external API has no card, payment or reimbursement endpoint, and a vendor
  holds no bank details.
- A guarded REST read tool for long-tail GET coverage on allowlisted current
  endpoints.
- A dry-run + commit flow for selected write operations, disabled by default
  and gated by policy.

Default install mode is read-first. The named change tools run only with
`PLEO_ENABLE_WRITES=true` (or the host's policy in the gateway). Write commits
require explicit environment opt-in, a prepared request hash, a business reason, an idempotency key for the
audit trail, and optional policy-file approval.

The first version intentionally avoids Pleo's deprecated legacy API surface.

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
      "args": ["/absolute/path/to/mcp-server-pleo/dist/stdio.js"],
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

## Start Here

Ask the MCP client to call:

- `pleo_search_capabilities` to find tools and examples.
- `pleo_check_connection` to verify credentials.
- `pleo_introspect_auth` to see auth method, subject, and granted scopes.

## Tools

All read tools are registered with MCP tool annotations (`readOnlyHint`,
`destructiveHint`, `idempotentHint`, and `openWorldHint`) so clients can reason
about safety.

### Discovery

- `pleo_search_capabilities` — search this MCP server's capabilities.
- `pleo_check_connection` — verify the configured credential through
  `/v1/introspect`.
- `pleo_introspect_auth` — return Pleo auth metadata and granted scopes.

### Master Data

- `pleo_search_companies` — search companies available to the credential.
- `pleo_get_company` — fetch one company by UUID.
- `pleo_search_employees` — search employees by company, email, code, and
  pagination.
- `pleo_get_employee` — fetch one employee by UUID.
- `pleo_search_accounts` — search chart-of-accounts records for a company.
- `pleo_search_vendors` — search vendors for a company.
- `pleo_get_vendor` — fetch one vendor by UUID.

Example:

```json
{
  "companyId": "00000000-0000-0000-0000-000000000000",
  "email": "finance@example.com",
  "limit": 20
}
```

### Export API

- `pleo_list_export_jobs` — list Export API v3 jobs by company, status, and
  pagination.
- `pleo_get_export_job` — fetch one export job.
- `pleo_list_export_job_items` — track accounting-entry export progress for one
  export job.
- `pleo_list_export_items` — read transformed accounting/bookkeeping export
  items.

Example:

```json
{
  "companyId": "00000000-0000-0000-0000-000000000000",
  "status": "pending",
  "limit": 50
}
```

### Accounting Entries And Summaries

These answer in a fixed form: each declares an `outputSchema`, and its result
has `structuredContent` and a text block with a short summary for people
followed by the same data as JSON. Amounts are integers in minor units with
their currency (`12,345.50 DKK` in the summary text). They only read: nothing
is kept between calls, and every answer is worked out from Pleo's answers to
that call.

- `pleo_search_accounting_entries` — one page (1 to 100, default 50) of
  accounting entries with all of Pleo's filters: performed, booked and settled
  dates, `settled`, employees, accounts, teams, tags (`tagIds`, sent as
  `tagRowIds`), tag groups without a tag (`tagGroupIdsUnset`), VAT codes,
  payment currencies, families and sub-families, status, review status and
  export status as Pleo's enums, `hasAccount`, `hasNote`,
  `hasBookkeepingDate`, and sorting (`sortingKeys` `settledAt`,
  `performedAt`, `id`, `bookkeepingDate`, one `sortingOrder` each). Each entry
  in a compact form: `amount` is Pleo's `transactionValue`, `companyAmount`
  its `totalBillValue`, and an all-zero `accountId` (no account chosen) is
  `null`. `nextCursor` is given as `after` for the next page. With
  `withNames: true` each entry also has `names`: the employee, team, account
  ("code name"), VAT code and tags with their tag groups behind the ids,
  looked up in Pleo only for the kinds the page holds (`null` where the entry
  has no id). That needs `employees:read`, `team:read`, `accounts:read`,
  `tax-codes:read` and `tag-groups:read` as well. What waits for review is a
  search with `reviewStatus` (for example `WAITING_FOR_REVIEWER`) and
  `withNames`.
- `pleo_expense_summary` — spend in a period grouped by one or two of
  `account`, `team`, `tag` (with `tagGroupId`), `merchant`, `family` or
  `month`, with Pleo's names, totals, counts, entries without a value
  (`unassigned`). To compare with another period, ask for each period on its
  own. Filters:
  families, teams, tags, accounts, status and review status. **No line per
  employee**, so a host can give a role the totals without each person's
  purchases. **The limit of totals:** a small group can still show one
  person's purchases. A team of one person (`teamIds`) grouped by merchant or
  month, a tag used by one person, or `groupBy: ["team", "merchant"]` with a
  one-person team shows that person's spending almost line by line. That is
  fine for a role that may see team totals; a host that must hide what each
  person bought should not offer this tool to such a role in a company with
  very small teams.
- `pleo_expense_summary_by_employee` — the same per employee with names,
  optionally split further (`thenBy`). A separate tool so a host can grant it
  separately.
- `pleo_expenses_missing_receipts` — card purchases and out-of-pocket
  expenses without a receipt, per employee with name and email, oldest first;
  `olderThanDays` keeps only the old ones. The last 90 days by default. An
  expense whose receipt is marked as lost in Pleo is not missing: Pleo's Lost
  Receipt feature attaches a generated receipt (receipt source
  `LOST_RECEIPT`), so the expense has a receipt like any other.
- `pleo_month_end_status` — what stands between a period and the export:
  `not_exported`, `missing_account`, `missing_receipt`, `missing_tag` (with
  `requiredTagGroupIds`), `waiting_for_review`, `rejected` and
  `export_failed`, each with a count, a total, up to ten example expenses and
  the `search_accounting_entries` filter that lists them all where Pleo has
  one. Two states, both only when everything was read: `readyForExport` is
  true when every entry not yet exported can be exported (none of them misses
  an account, a receipt or a tag, waits for review, is rejected or failed in
  an export job), and `exported` is true when every entry in the period is
  exported. `exportable` counts the entries not yet in an export
  (`NOT_EXPORTED`, `NOT_CREATED`) with nothing in the way, and their total;
  `onTheWay` counts those already in an export job (`QUEUED`, `EXPORTING`,
  `CREATED`), which are neither exportable nor exported yet and do not stand
  in the way. `not_exported` is listed as a check, but it is a state, not
  something in the way. In a period with no entries, `readyForExport` and
  `exported` are `null` and the text says so, so a wrong company or wrong
  dates are not read as everything being exported.
  By bookkeeping date (entries with none yet by purchase date) or by purchase
  date. Each example is a single expense: its id, purchase time, merchant and
  amount. It names no employee, but the id leads to one through the other
  tools, and in a small company the merchant and time often tell who it was.
  It is a tool for the bookkeeper: a host should offer it only to a role that
  may see single expenses. Failed export jobs are read newest first, and
  reading stops at jobs created before the period.

The summaries read every page of the period (100 entries a page) up to 5,000
entries; `complete` says whether they saw everything, and when it is false the
totals are a floor and the text says so. They sum Pleo's `totalBillValue` (the
company's currency) and never add currencies together: an entry without a bill
value in another currency is counted under `otherCurrencies`. Cancelled,
rejected and deleted entries are left out unless asked for by status. A request Pleo throttles (HTTP 429) or
answers as briefly unavailable (HTTP 503) is asked again after `Retry-After`
(at most 10 seconds) up to twice before the call fails with that status.

### Changes

The change tools run only when writes are enabled (`PLEO_ENABLE_WRITES=true`,
or `policy.enableWrites` for an embedded gateway). Each answers with what
actually happened: `done` (for example `tag deleted` or `no matching
purchase: receipt put in the receipt inbox`), the ids, and Pleo's record
when it returns one.

- Vendors: `pleo_create_vendor`, `pleo_update_vendor` (fields left out keep
  their value), `pleo_archive_vendor`, `pleo_activate_vendor`.
- Tags: `pleo_create_tag_group`, `pleo_update_tag_group`,
  `pleo_delete_tag_group`, `pleo_create_tag`, `pleo_update_tag`,
  `pleo_archive_tags`, `pleo_delete_tag`.
- Receipts: `pleo_attach_receipt` attaches receipt files and tags to a card
  purchase that Pleo finds from the amount, currency, card's last four
  digits, merchant and time; without a match the receipt goes to the
  receipt inbox.
- Changes in batch: `pleo_create_vendors`, `pleo_update_vendors`,
  `pleo_create_tags`, `pleo_update_tags` (up to 200 rows each) and
  `pleo_attach_receipts` (up to 20 rows) take `items` and do per row what
  their single tool does. Every row is checked before anything is sent (one
  bad row and nothing is sent); each row is its own request, at most 4 at a
  time; the answer has one outcome per row: `ok`, `failed` (not carried out)
  or `unknown` (may have been carried out: check it before repeating it).
  After a 401, 403 or 429 no more rows are sent. Pleo's external API has no
  endpoint that sets account, VAT code or tags on an existing expense, so
  there is no tool for that.
- Teams: `pleo_create_team`, `pleo_update_team`, `pleo_add_team_members`,
  `pleo_remove_team_member`, `pleo_delete_team`.
- Export: `pleo_create_export_job`, `pleo_report_export_job`,
  `pleo_update_export_job_items`.
- Setup: `pleo_create_account`, `pleo_update_account`, `pleo_delete_account`,
  `pleo_create_tax_code`, `pleo_update_tax_code`, `pleo_delete_tax_code`,
  `pleo_create_bookkeeping_category`, `pleo_update_bookkeeping_category`,
  `pleo_delete_employee`.

Every deletion first proves that what it deletes has no history in Pleo,
and deletes nothing when it has, or when Pleo's answer does not show it
(a missing record or list, a list that goes on beyond one page, a tag
missing from the usage list):

- `pleo_delete_tag`: the tag is read, and it must be on its group's usage
  list (`GET /v0/tag-groups/:id/usage`) with no expense.
- `pleo_delete_tag_group`: the group is read, all its tags are read with
  archived ones (`POST /v0/tags:search`), and each must be on the usage list
  with no expense.
- `pleo_delete_account` and `pleo_delete_tax_code`: the account or VAT code
  is read, and its own company is searched for accounting entries with it,
  deleted ones included.
- `pleo_delete_employee`: the employee is read, and their company is
  searched for any accounting entry of theirs (every family, deleted ones
  included) and any receipt of theirs.

The answer then starts with `Not deleted:` and, where there is one, names
what to do instead (archive). A successful deletion gives what was read
under `before`. Deleting a bookkeeping category is not offered: Pleo's
API cannot show whether one is used.

Not covered: webhook subscriptions (they send company data to an address
the caller chooses), App Marketplace installations (OAuth apps only),
vendor CSV import (a file upload flow), tag group dimensions, bookkeeping
category groups, deleting a bookkeeping category (its use cannot be shown),
bulk tag deletion, and the deprecated APIs.

The key needs the matching write permissions, ticked when the key is
created in Pleo (Settings, API Keys): `vendors:write`, `tag-groups:write`,
`team:write`, `team:delete`, `accounting-entries:write`, `export-jobs:write`,
and, for setup, `accounts:write`, `tax-codes:write` and `categories:write`;
the reads use `accounting-entries:read`, `tag-groups:read`, `tax-codes:read`,
`categories:read` and `team:read` besides those listed above.

### Long-Tail Reads

`pleo_rest_read` runs allowlisted `GET` requests only.

```json
{
  "path": "/v3/export-items",
  "query": {
    "job_id": "00000000-0000-0000-0000-000000000000",
    "limit": 50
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

## Security And Audit

- The MCP server reads credentials from environment variables only; an
  embedded gateway takes them only from its options (see [Embedding](#embedding-gateway)).
- `PLEO_BASE_URL` must be `https://`; loopback `http://` is allowed for local
  mocks.
- Errors are our own texts with the HTTP status; Pleo's response bodies are
  never read into an error. Formatted errors also redact `Authorization`,
  `PLEO_API_KEY`, `PLEO_ACCESS_TOKEN`, and bearer/basic token material.
- Optional JSONL audit logging stores hashed targets and hashed idempotency
  keys, not raw request bodies.
- The Streamable HTTP transport binds to `127.0.0.1` by default.
- The HTTP transport requires `MCP_HTTP_TOKEN` (bearer auth, compared in
  constant time) for any non-loopback bind; see [HTTP Transport](#http-transport).
- Set `MCP_ALLOWED_ORIGINS` for browser-based local clients. Without it,
  loopback origins are allowed and other origins are rejected.
- `MCP_MAX_BODY_BYTES` defaults to `10485760` (10 MiB).

Security reports: security@borgels.com.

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

## Embedding (`./gateway`)

`mcp-server-pleo/gateway` lets a host application run the tools in-process
instead of over MCP, in the same shape as `mcp-server-template`. One process
can run several gateway instances, for example one per tenant.

```ts
import { createPleoGateway, pleoToolCatalog } from 'mcp-server-pleo/gateway';

const gateway = createPleoGateway({ apiKey: tenant.pleoApiKey, policy: { audit: record => log(record) } });
const result = await gateway.callTool('search_employees', { companyId }, { caller: 'user-1', requestId: 'r-1' });
```

The module exports:

- `createPleoGateway({ apiKey, baseUrl?, fetchImpl?, timeoutMs?, policy? })`.
  `apiKey` is the customer's standalone Pleo API key, sent as Basic auth. It
  is required and never read from `PLEO_API_KEY`; the gateway has no OAuth
  access-token option and never reads `PLEO_ACCESS_TOKEN` (the stdio and HTTP
  transports still accept it). `baseUrl` defaults to
  `https://external.pleo.io` and is never read from `PLEO_BASE_URL`.
- `gateway.tools` (the tools enabled on the instance) and
  `gateway.callTool(name, input, { caller, requestId })`. Names are accepted
  with or without the `pleo_` prefix. Input is validated with the tool's zod
  schema before anything is sent, and unknown fields are refused. The audit
  records of the call hold `caller` only as an HMAC pseudonym (a per-process
  key) and a request id of the server's own, the same for every record of the
  call; the host's `requestId` is not written. An error is recorded as a fixed
  code (`http_<status>`, `timeout` or `error`), never as its message.
- `pleoGatewayTools`: the definitions (`name` without prefix, `title`,
  `description`, `riskLevel`, `enabledByDefault`, `inputSchema` as JSON
  Schema derived from the zod schema the call is validated with, and
  `outputSchema` for the tools that answer in a fixed form:
  `search_accounting_entries` and the summaries). A summary makes the requests
  its data needs: names are looked up only for what it found and grouped by.
- `pleoToolCatalog`: the same tools, deeply frozen, with `upstream` (method
  and path of every Pleo request the tool may make) and `broad` (true when
  the input chooses what kind of thing is read). Hosts can build their own
  permission model from it without creating an instance.
- `GatewayConfigError` and the types (`PleoGatewayOptions`, `PleoGateway`,
  `InstancePolicy`, `AuditSink`, `GatewayToolDefinition`,
  `GatewayToolCatalogEntry`, `GatewayUpstreamOperation`, `GatewayToolResult`,
  `GatewayCallContext` and the JSON types).

| Tool | Risk | Broad | Pleo requests |
|---|---|---|---|
| `search_capabilities` | read | no | none |
| `check_connection` | read | no | `GET /v1/introspect` |
| `introspect_auth` | read | no | `GET /v1/introspect` |
| `search_companies` | read | no | `GET /v1/companies` |
| `search_employees` | read | no | `GET /v2/employees` |
| `search_vendors` | read | no | `POST /v1/vendors:search` |
| `list_export_jobs` | read | no | `GET /v3/export-jobs` |
| `list_export_items` | read | no | `GET /v3/export-items` |
| `get_company` | read | no | `GET /v1/companies/:id` |
| `get_company_balance` | read | no | `GET /v1/companies/:id/balance` |
| `get_employee` | read | no | `GET /v2/employees/:id` |
| `get_vendor` | read | no | `GET /v1/vendors/:id` |
| `search_accounts` | read | no | `POST /v1/chart-of-accounts:search` |
| `search_tax_codes` | read | no | `POST /v0/tax-codes:search` |
| `list_bookkeeping_categories` | read | no | `GET /v1/bookkeeping-category-aggregations` |
| `search_accounting_entries` | read | no | `POST /v1/accounting-entries:search`; with `withNames` also `GET /v2/employees`, `GET /v1/teams`, `POST /v1/chart-of-accounts:search`, `POST /v0/tax-codes:search`, `POST /v0/tags:search`, `GET /v0/tag-groups` |
| `get_accounting_entry` | read | no | `GET /v1/accounting-entries/:id` |
| `search_receipts` | read | no | `POST /v1/accounting-entries/receipts:search` |
| `get_receipt` | read | no | `GET /v1/accounting-entries/:id/receipts/:id` |
| `list_tag_groups` | read | no | `GET /v0/tag-groups` |
| `search_tags` | read | no | `POST /v0/tags:search` |
| `get_tag_group_usage` | read | no | `GET /v0/tag-groups/:id/usage` |
| `search_teams` | read | no | `GET /v1/teams` |
| `get_team` | read | no | `GET /v1/teams/:id` |
| `get_export_job` | read | no | `GET /v3/export-jobs/:id` |
| `list_export_job_items` | read | no | `GET /v3/export-jobs/:id/items` |
| `get_export_job_item` | read | no | `GET /v3/export-job-items` |
| `expense_summary` | read | no | `POST /v1/accounting-entries:search`, `POST /v1/chart-of-accounts:search`, `GET /v1/teams`, `POST /v0/tags:search` |
| `expense_summary_by_employee` | read | no | `POST /v1/accounting-entries:search`, `GET /v2/employees`, `POST /v1/chart-of-accounts:search`, `GET /v1/teams`, `POST /v0/tags:search` |
| `expenses_missing_receipts` | read | no | `POST /v1/accounting-entries:search`, `GET /v2/employees` |
| `month_end_status` | read | no | `POST /v1/accounting-entries:search`, `GET /v3/export-jobs`, `GET /v3/export-jobs/:id/items` |
| `create_vendor` | write | no | `POST /v1/vendors` |
| `update_vendor` | write | no | `GET /v1/vendors/:id`, `PUT /v1/vendors/:id` |
| `archive_vendor` | write | no | `POST /v1/vendors/:id:archive` |
| `activate_vendor` | write | no | `POST /v1/vendors/:id:activate` |
| `create_tag_group` | write | no | `POST /v0/tag-groups` |
| `update_tag_group` | write | no | `GET /v0/tag-groups/:id`, `PUT /v0/tag-groups/:id` |
| `delete_tag_group` | destructive | no | `GET /v0/tag-groups/:id`, `POST /v0/tags:search`, `GET /v0/tag-groups/:id/usage`, `DELETE /v0/tag-groups/:id` |
| `create_tag` | write | no | `POST /v0/tag-groups/:id/tags` |
| `update_tag` | write | no | `GET /v0/tags/:id`, `PUT /v0/tags/:id` |
| `archive_tags` | write | no | `POST /v0/tags/archive` |
| `delete_tag` | destructive | no | `GET /v0/tags/:id`, `GET /v0/tag-groups/:id/usage`, `DELETE /v0/tags/:id` |
| `attach_receipt` | write | no | `POST /v2/accounting-entries:enrich` |
| `create_team` | write | no | `POST /v1/teams` |
| `update_team` | write | no | `PATCH /v1/teams/:id` |
| `add_team_members` | write | no | `POST /v1/teams/:id/members` |
| `remove_team_member` | write | no | `DELETE /v1/teams/:id/members/:id` |
| `delete_team` | destructive | no | `DELETE /v1/teams/:id` |
| `create_export_job` | write | no | `POST /v3/export-jobs` |
| `report_export_job` | write | no | `POST /v3/export-job-events` |
| `update_export_job_items` | write | no | `PUT /v3/export-jobs/:id/items` |
| `create_account` | write | no | `POST /v1/chart-of-accounts` |
| `update_account` | write | no | `GET /v1/chart-of-accounts/:id`, `PUT /v1/chart-of-accounts/:id` |
| `delete_account` | destructive | no | `GET /v1/chart-of-accounts/:id`, `POST /v1/accounting-entries:search`, `DELETE /v1/chart-of-accounts/:id` |
| `create_tax_code` | write | no | `POST /v0/tax-codes` |
| `update_tax_code` | write | no | `PUT /v0/tax-codes/:id` |
| `delete_tax_code` | destructive | no | `GET /v0/tax-codes/:id`, `POST /v1/accounting-entries:search`, `DELETE /v0/tax-codes/:id` |
| `create_bookkeeping_category` | write | no | `POST /v1/bookkeeping-categories` |
| `update_bookkeeping_category` | write | no | `PUT /v1/bookkeeping-categories/:id` |
| `delete_employee` | destructive | no | `GET /v2/employees/:id`, `POST /v1/accounting-entries:search`, `POST /v1/accounting-entries/receipts:search`, `DELETE /v2/employees/:id` |
| `create_vendors` | write | no | `POST /v1/vendors` per row |
| `update_vendors` | write | no | `GET /v1/vendors/:id`, `PUT /v1/vendors/:id` per row |
| `create_tags` | write | no | `POST /v0/tag-groups/:id/tags` per row |
| `update_tags` | write | no | `GET /v0/tags/:id`, `PUT /v0/tags/:id` per row |
| `attach_receipts` | write | no | `POST /v2/accounting-entries:enrich` per row |

**Changes in batch.** A batch tool carries `batch: { itemsField: 'items',
maxItems, rowTool, itemLogFields }` in the catalog: `rowTool` is the single
tool each row runs as (same risk level, same upstream requests), and
`itemLogFields` are the fields of a row a host may log per row before the
call (ids, amounts, dates, currency and country codes; never names, codes,
card digits or receipts). The answer's `structuredContent` has `total`, `ok`,
`failed`, `unknown` and `items`, one outcome per row by its `index`; the text
starts with a summary that says which rows may have been carried out. Only a
batch in which every row failed is an error. A batch result withheld by the
key check says that its rows may have been carried out. For the host's
permission check a batch is one call to one tool.

The guarded REST read (`pleo_rest_read`) and the prepare/commit pair stay in
the MCP server only: a free-form read or write cannot be described by one
upstream path. The changes in the gateway are the named tools above; they
run only when the host's policy sets `enableWrites`.

**Instance policy.** With `policy: { enableWrites, disabledTools, audit }`
the host decides the instance's policy: the instance then reads none of
`PLEO_ENABLE_WRITES`, `PLEO_POLICY_PATH` or `PLEO_AUDIT_LOG`, leaves the
disabled tools out of `tools` (and out of `search_capabilities`), refuses
them when called, and sends its audit records to `audit` (none without it).
`disabledTools` must name gateway tools. A sink that throws on a start
record refuses the call. Without `policy` the instance uses the environment,
like the MCP server. Every call runs in a call scope of its own
(AsyncLocalStorage), so a call made from inside another instance's call
never inherits its policy, sink, redactor or caller. There is no
process-wide registry of keys. With `policy`, the only variable an instance
still reads is `PLEO_TIMEOUT_MS`, and only when `timeoutMs` is not given.
Without `policy` it also reads `PLEO_ENABLE_WRITES`, `PLEO_POLICY_PATH` and
`PLEO_AUDIT_LOG`, as described above.

**Results.** A successful result has `structuredContent` and one text block:
a short summary, a blank line, and the same data as compact JSON. For a tool
with an `outputSchema` the summary also holds the tool's own short text (counts
and totals, no names), and `structuredContent` follows the schema. The data
is redacted twice against the instance's secrets (the key and the Basic
credential built from it: exact values, URL- and JSON-encoded forms and any
piece of 6 characters or more, in strings, object keys and the string form
of numbers and booleans) before it is serialised. A failure reported inside
a successful answer is reduced to its HTTP status and our own text.

**Errors.** An error result carries our own English text, never Pleo's
response body, message or request id, nor a redirect's `Location` or the
configured address. An HTTP failure starts with
`Pleo API request failed with HTTP <status>`, followed by our own hint and
the parsed `retry-after` where there is one, so a host can map it by status.
Other errors start with `Invalid input for <tool>:`,
`Unsupported Pleo gateway tool:`, `Pleo API responded with a redirect (HTTP <status>)`,
`Network error calling the Pleo API`, `Pleo API request timed out after`, or
the policy refusal. When Pleo answered with an HTTP error (a refused redirect
included), the error result also has `failure: { httpStatus, requestId? }`:
the status, and Pleo's request id from a response header
(`REQUEST_ID_HEADERS` in `src/errors.ts`, `pleo-request-id` first) only when
it is a hex id of 8 to 64 characters (one run of hex digits, or groups of
four or more joined by single hyphens, as in a UUID) and does not hold the
shape of a personal number. It is metadata beside the text, never in it. A
host can count failures from it without reading their text. Never the
response body, Pleo's error code or message.

**Key admission and the sink check.** A gateway accepts only a key of
printable ASCII (0x21-0x7E) of at least 16 characters that shares no piece
of 6 characters with a string literal in `src/`
(`src/fixed-corpus.generated.ts`, kept up to date by a test), with the fixed
fallbacks (`src/fallbacks.ts`) or with the tool list. A refused key throws
`GatewayConfigError` when the gateway is created, before anything is built
or sent; the refusal is a fixed text that holds no piece of the key, and
every error a gateway throws has no `cause` and a `stack` of only
`name: message`. As the very last step, every output (the tool list, each
result as a whole, each audit record or line) is checked in its final
form, and one that still holds a piece of the key is replaced by a fixed
fallback. Residual risk: Pleo echoing the key back otherwise transformed
(split into pieces shorter than 6 characters, reversed, hashed) is not
recognised; such data reaches only the tenant whose key it is.

## Security model

- This server uses one shared upstream identity: every caller acts with the
  credentials configured in the environment. It does not authenticate or
  distinguish end users itself.
- Per-user authentication and authorization belong in an identity-aware gateway
  in front of the HTTP transport, which holds `MCP_HTTP_TOKEN`.
- Tool access is not data access control: anyone who can call the tools can
  reach whatever the configured Pleo credentials can reach. Use credentials with
  the narrowest scope that works.
- Upstream requests never follow redirects, so credentials are only sent to the
  configured API origin.
- The HTTP server does not terminate TLS. Put it behind a TLS-terminating proxy
  or keep it on a private network.

## API Sources

Implementation is based on the public Pleo developer documentation:

- Pleo docs index: https://developers.pleo.io/llms.txt
- API overview: https://developers.pleo.io/docs/current/getting-started/platform-api-overview
- Authentication: https://developers.pleo.io/docs/current/how-tos/oauth/how-to-call-pleo-apis-using-access-tokens
- Standalone API keys: https://developers.pleo.io/docs/for-partners
- Export API: https://developers.pleo.io/reference/export-api/export-api-overview
- Employees API: https://developers.pleo.io/reference/employees/search-for-employees
- Chart of Accounts API: https://developers.pleo.io/reference/accounts/fetch-a-list-of-accounts
- Vendors API: https://developers.pleo.io/reference/external-vendors/fetches-vendors-by-search-criteria

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.5.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
