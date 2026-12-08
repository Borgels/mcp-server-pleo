# Embedding (`./gateway`)

## Gateway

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
