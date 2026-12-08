# Tools

Every tool the server offers, and what it refuses.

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
