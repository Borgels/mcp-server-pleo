import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import {
  failureMetadata,
  formatUnknownError,
  MAX_REDACT_DEPTH,
  redactCredentialPatterns,
  vendorRequestId,
  type FailureMetadata,
} from './errors.js';
import { writeAuditEvent } from './pleo/audit.js';
import { DEFAULT_BASE_URL, PleoClient, type PleoClientOptions } from './pleo/client.js';
import {
  canonicalToolName,
  GatewayConfigError,
  resolveInstancePolicy,
  runInCallScope,
  TOOL_PREFIX,
  type CallContext,
  type InstancePolicy,
  type ResolvedInstancePolicy,
} from './pleo/scope.js';
import { registerPleoTools } from './tools/pleo.js';
import { fixedOutputs, withheldBatchResult, withheldResult } from './fallbacks.js';
import { batchChangedNothing, MAX_BATCH_ITEMS } from './batch.js';
import { BATCH_TOOLS, batchOutcomeOf, type BatchToolName } from './tools/pleo-batches.js';
import { admitsKey, keyRefusedText, leaksSecret, sealedError } from './key-admission.js';
import { basicCredential, REDACTION_MARKER, SecretRedactor } from './upstream-http.js';

/**
 * Embeddable entry point (package export `./gateway`): an embedding host,
 * such as an MCP gateway that does its own per-user authorization, lists
 * `tools` and invokes `callTool`. Handlers, input schemas, policy checks and
 * audit are shared with the MCP server in src/tools/pleo.ts.
 *
 * Several gateway instances (for example one per tenant) can run in one
 * process. Each instance uses only the API key passed to createPleoGateway
 * (never PLEO_API_KEY, PLEO_ACCESS_TOKEN or PLEO_BASE_URL from the
 * environment) and redacts results, errors and audit records with its own
 * key only.
 *
 * Instance policy (writes, disabled tools, audit) comes from the host when it
 * passes `policy`: that instance then reads none of PLEO_ENABLE_WRITES,
 * PLEO_POLICY_PATH or PLEO_AUDIT_LOG, so two tenants in one process can have
 * different settings. Without `policy` the instance uses the environment, as
 * the MCP server does. Limits (PLEO_TIMEOUT_MS) are still read from the
 * environment when `timeoutMs` is not given.
 *
 * Every call runs in a call scope of its own (AsyncLocalStorage), with or
 * without a policy, so a call made from inside another instance's call (from
 * its audit sink or its fetch) never inherits that instance's policy, sink,
 * redactor or caller.
 */

export type { AuditSink, InstancePolicy } from './pleo/scope.js';
export { GatewayConfigError } from './pleo/scope.js';
export { MAX_BATCH_ITEMS } from './batch.js';
export type { BatchItemOutcome as GatewayBatchItemOutcome, BatchOutcome as GatewayBatchOutcome, BatchStatus as GatewayBatchStatus } from './batch.js';

/**
 * A batch tool (src/batch.ts): it changes many independent rows of one single tool (`rowTool`, without the prefix) in
 * one call. The rows are in the input field `itemsField` (always `items`), 1 to `maxItems` of them (never more than
 * MAX_BATCH_ITEMS, 200). Every row is checked before anything is sent, and the answer's `structuredContent` is a
 * GatewayBatchOutcome: counts, and one outcome per row (`ok`, `failed` with a reason, or `unknown`: may have been
 * carried out), tied to its row by `index`.
 *
 * For the host's log: `itemLogFields` names the fields of a row that are safe to log (ids, amounts, dates, currency and
 * country codes; never names or free text), so the host can write one line per row before it calls the tool, and one
 * outcome per row after it. The call is one call for the host's permission check, with the risk level of `rowTool`.
 */
export interface GatewayBatch {
  readonly itemsField: 'items';
  readonly maxItems: number;
  readonly rowTool: string;
  readonly itemLogFields: readonly string[];
}

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';
export type GatewayJsonValue =
  | string
  | number
  | boolean
  | null
  | GatewayJsonValue[]
  | { [key: string]: GatewayJsonValue };
export type GatewayJsonObject = { [key: string]: GatewayJsonValue };

export interface GatewayToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  enabledByDefault: boolean;
  inputSchema: GatewayJsonObject;
  /**
   * JSON Schema of `structuredContent` on a successful result, for the tools that answer in a fixed form
   * (search_accounting_entries and the summaries). Absent for the others.
   */
  outputSchema?: GatewayJsonObject;
  /** Present on a batch tool only (see GatewayBatch). */
  batch?: GatewayBatch;
}

/**
 * Metadata about a failed call, on an error result whose cause is known: the HTTP status Pleo answered with,
 * and its own request id when a response header gives one as a UUID or hex id. For a host that counts failures
 * without reading their text. Never the response body, the vendor's error code or message, or the input.
 */
export type GatewayFailure = FailureMetadata;

export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: GatewayJsonValue;
  isError?: boolean;
  /** On an error result from Pleo only: its HTTP status and request id (see GatewayFailure). */
  failure?: GatewayFailure;
}

/** Who and which request a call belongs to; written to the audit records of the call. */
export type GatewayCallContext = CallContext;

/** Deeply read-only JSON, as found in the frozen tool catalog. */
export type GatewayReadonlyJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly GatewayReadonlyJsonValue[]
  | { readonly [key: string]: GatewayReadonlyJsonValue };

/** One Pleo API request a tool may make: the method and the path template on the configured base URL. */
export interface GatewayUpstreamOperation {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
}

/** A tool catalog entry: the gateway definition plus the upstream requests the tool may make. */
export interface GatewayToolCatalogEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly riskLevel: GatewayRiskLevel;
  readonly enabledByDefault: boolean;
  readonly inputSchema: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** JSON Schema of `structuredContent`, for the tools that answer in a fixed form. */
  readonly outputSchema?: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** Present on a batch tool only (see GatewayBatch). */
  readonly batch?: GatewayBatch;
  /** Every Pleo request the tool may make. Empty for a tool that does not call Pleo. */
  readonly upstream: readonly GatewayUpstreamOperation[];
  /**
   * True when the tool can read more than its name says (anything in the
   * system, chosen by the input). A host that grants tools per role gives a
   * broad tool only to roles that may read everything. No gateway tool is
   * broad: the free REST read (`rest_read`) is not in the gateway.
   */
  readonly broad: boolean;
}

export interface PleoGatewayOptions
  extends Omit<PleoClientOptions, 'apiKey' | 'accessToken' | 'baseUrl' | 'credentialEnv' | 'redactor'> {
  /** The customer's standalone Pleo API key (sent as Basic auth). Required; never read from the environment. */
  apiKey: string;
  /** Pleo API base URL. Default https://external.pleo.io; never read from the environment. */
  baseUrl?: string;
  /**
   * Instance policy from the host. When given, the instance reads no policy
   * or audit variables from the environment (see InstancePolicy). A host
   * serving several tenants should always pass it.
   */
  policy?: InstancePolicy;
}

const get = (path: string): GatewayUpstreamOperation => ({ method: 'GET', path });
const post = (path: string): GatewayUpstreamOperation => ({ method: 'POST', path });
const put = (path: string): GatewayUpstreamOperation => ({ method: 'PUT', path });
const patch = (path: string): GatewayUpstreamOperation => ({ method: 'PATCH', path });
const del = (path: string): GatewayUpstreamOperation => ({ method: 'DELETE', path });

/**
 * The gateway's tools: the MCP server's named tools, with their own titles. Reads, and changes that run only when the
 * host's policy enables writes. The free REST read and the prepare/commit pair are not here.
 */
const GATEWAY_TOOLS: ReadonlyArray<{
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  /** The first line of a successful result's text. */
  summary: string;
  upstream: readonly GatewayUpstreamOperation[];
  broad?: boolean;
  /** A batch tool: its name in BATCH_TOOLS (src/tools/pleo-batches.ts). */
  batch?: BatchToolName;
}> = [
  {
    name: 'search_capabilities',
    title: 'Search Pleo capabilities',
    description: 'Find the Pleo tools this connection offers for companies, employees, vendors and exports.',
    riskLevel: 'read',
    summary: 'Pleo capabilities.',
    upstream: [],
  },
  {
    name: 'check_connection',
    title: 'Check Pleo connection',
    description: 'Verify that Pleo accepts the configured API key.',
    riskLevel: 'read',
    summary: 'Pleo connection checked.',
    upstream: [get('/v1/introspect')],
  },
  {
    name: 'introspect_auth',
    title: 'Introspect Pleo auth',
    description: 'Return Pleo authentication metadata and granted scopes.',
    riskLevel: 'read',
    summary: 'Pleo authentication metadata.',
    upstream: [get('/v1/introspect')],
  },
  {
    name: 'search_companies',
    title: 'Search Pleo companies',
    description: 'Search the companies available to the configured Pleo API key.',
    riskLevel: 'read',
    summary: 'Pleo companies.',
    upstream: [get('/v1/companies')],
  },
  {
    name: 'search_employees',
    title: 'Search Pleo employees',
    description: 'Search employees by company, email, code, and pagination.',
    riskLevel: 'read',
    summary: 'Pleo employees.',
    upstream: [get('/v2/employees')],
  },
  {
    name: 'search_vendors',
    title: 'Search Pleo vendors',
    description: 'Search vendors for a company by name, code, country, state, or tax registration number.',
    riskLevel: 'read',
    summary: 'Pleo vendors.',
    upstream: [post('/v1/vendors:search')],
  },
  {
    name: 'list_export_jobs',
    title: 'List Pleo export jobs',
    description: 'List Pleo Export API jobs by company, status, and pagination.',
    riskLevel: 'read',
    summary: 'Pleo export jobs.',
    upstream: [get('/v3/export-jobs')],
  },
  {
    name: 'list_export_items',
    title: 'List Pleo export items',
    description: 'Read transformed accounting and bookkeeping export items.',
    riskLevel: 'read',
    summary: 'Pleo export items.',
    upstream: [get('/v3/export-items')],
  },
  {
    name: 'get_company',
    title: 'Get Pleo company',
    description: 'Fetch one company by id.',
    riskLevel: 'read',
    summary: 'Pleo company.',
    upstream: [get('/v1/companies/:id')],
  },
  {
    name: 'get_company_balance',
    title: 'Get Pleo company balance',
    description: 'The current balance of the company accounts in Pleo.',
    riskLevel: 'read',
    summary: 'Pleo company balance.',
    upstream: [get('/v1/companies/:id/balance')],
  },
  {
    name: 'get_employee',
    title: 'Get Pleo employee',
    description: 'Fetch one employee by id.',
    riskLevel: 'read',
    summary: 'Pleo employee.',
    upstream: [get('/v2/employees/:id')],
  },
  {
    name: 'get_vendor',
    title: 'Get Pleo vendor',
    description: 'Fetch one vendor by id.',
    riskLevel: 'read',
    summary: 'Pleo vendor.',
    upstream: [get('/v1/vendors/:id')],
  },
  {
    name: 'search_accounts',
    title: 'Search Pleo chart of accounts',
    description: 'Search the chart of accounts of a company.',
    riskLevel: 'read',
    summary: 'Pleo accounts.',
    upstream: [post('/v1/chart-of-accounts:search')],
  },
  {
    name: 'search_tax_codes',
    title: 'Search Pleo tax codes',
    description: 'The VAT codes of a company.',
    riskLevel: 'read',
    summary: 'Pleo tax codes.',
    upstream: [post('/v0/tax-codes:search')],
  },
  {
    name: 'list_bookkeeping_categories',
    title: 'List Pleo bookkeeping categories',
    description: 'The bookkeeping categories of a company with account and VAT code.',
    riskLevel: 'read',
    summary: 'Pleo bookkeeping categories.',
    upstream: [get('/v1/bookkeeping-category-aggregations')],
  },
  {
    name: 'search_accounting_entries',
    title: 'Search Pleo accounting entries',
    description:
      "Search expenses and other accounting entries of a company with all of Pleo's filters; one page in a fixed form, optionally with the names behind the ids.",
    riskLevel: 'read',
    summary: 'Pleo accounting entries.',
    upstream: [
      post('/v1/accounting-entries:search'),
      get('/v2/employees'),
      get('/v1/teams'),
      post('/v1/chart-of-accounts:search'),
      post('/v0/tax-codes:search'),
      post('/v0/tags:search'),
      get('/v0/tag-groups'),
    ],
  },
  {
    name: 'get_accounting_entry',
    title: 'Get Pleo accounting entry',
    description: 'One expense with amount, VAT, account, tags and receipts.',
    riskLevel: 'read',
    summary: 'Pleo accounting entry.',
    upstream: [get('/v1/accounting-entries/:id')],
  },
  {
    name: 'search_receipts',
    title: 'Search Pleo receipts',
    description: 'The receipts of accounting entries.',
    riskLevel: 'read',
    summary: 'Pleo receipts.',
    upstream: [post('/v1/accounting-entries/receipts:search')],
  },
  {
    name: 'get_receipt',
    title: 'Get Pleo receipt',
    description: 'One receipt with a short-lived link to the file.',
    riskLevel: 'read',
    summary: 'Pleo receipt.',
    upstream: [get('/v1/accounting-entries/:id/receipts/:id')],
  },
  {
    name: 'list_tag_groups',
    title: 'List Pleo tag groups',
    description: 'The tag groups of a company.',
    riskLevel: 'read',
    summary: 'Pleo tag groups.',
    upstream: [get('/v0/tag-groups')],
  },
  {
    name: 'search_tags',
    title: 'Search Pleo tags',
    description: 'Search the tags of a company.',
    riskLevel: 'read',
    summary: 'Pleo tags.',
    upstream: [post('/v0/tags:search')],
  },
  {
    name: 'get_tag_group_usage',
    title: 'Get Pleo tag group usage',
    description: 'How many expenses use each tag in a group.',
    riskLevel: 'read',
    summary: 'Pleo tag usage.',
    upstream: [get('/v0/tag-groups/:id/usage')],
  },
  {
    name: 'search_teams',
    title: 'Search Pleo teams',
    description: 'The teams of a company.',
    riskLevel: 'read',
    summary: 'Pleo teams.',
    upstream: [get('/v1/teams')],
  },
  {
    name: 'get_team',
    title: 'Get Pleo team',
    description: 'One team with its members.',
    riskLevel: 'read',
    summary: 'Pleo team.',
    upstream: [get('/v1/teams/:id')],
  },
  {
    name: 'get_export_job',
    title: 'Get Pleo export job',
    description: 'One export job.',
    riskLevel: 'read',
    summary: 'Pleo export job.',
    upstream: [get('/v3/export-jobs/:id')],
  },
  {
    name: 'list_export_job_items',
    title: 'List Pleo export job items',
    description: 'The entries of one export job and their export state.',
    riskLevel: 'read',
    summary: 'Pleo export job items.',
    upstream: [get('/v3/export-jobs/:id/items')],
  },
  {
    name: 'get_export_job_item',
    title: 'Get Pleo export job item',
    description: 'Whether one accounting entry was exported.',
    riskLevel: 'read',
    summary: 'Pleo export job item.',
    upstream: [get('/v3/export-job-items')],
  },
  {
    name: 'expense_summary',
    title: 'Summarise Pleo spend',
    description:
      'Spend in a period by account, team, tag, merchant, family or month, with names and totals. No line per employee.',
    riskLevel: 'read',
    summary: 'Pleo spend summary.',
    upstream: [post('/v1/accounting-entries:search'), post('/v1/chart-of-accounts:search'), get('/v1/teams'), post('/v0/tags:search')],
  },
  {
    name: 'expense_summary_by_employee',
    title: 'Summarise Pleo spend by employee',
    description: 'Spend in a period per employee with names, optionally split further. Shows what each person spent.',
    riskLevel: 'read',
    summary: 'Pleo spend per employee.',
    upstream: [
      post('/v1/accounting-entries:search'),
      get('/v2/employees'),
      post('/v1/chart-of-accounts:search'),
      get('/v1/teams'),
      post('/v0/tags:search'),
    ],
  },
  {
    name: 'expenses_missing_receipts',
    title: 'Pleo expenses missing receipts',
    description: 'Expenses without a receipt per employee, oldest first.',
    riskLevel: 'read',
    summary: 'Pleo expenses missing receipts.',
    upstream: [post('/v1/accounting-entries:search'), get('/v2/employees')],
  },
  {
    name: 'month_end_status',
    title: 'Pleo month-end status',
    description: 'What stands between a period and the export to the accounting system, with counts, totals and example expenses (id, time, merchant, amount), whether it is ready for export and whether it is exported. For the bookkeeper.',
    riskLevel: 'read',
    summary: 'Pleo month-end status.',
    upstream: [post('/v1/accounting-entries:search'), get('/v3/export-jobs'), get('/v3/export-jobs/:id/items')],
  },
  {
    name: 'create_vendor',
    title: 'Create Pleo vendor',
    description: 'Create a vendor. A vendor holds no bank details.',
    riskLevel: 'write',
    summary: 'Pleo vendor created.',
    upstream: [post('/v1/vendors')],
  },
  {
    name: 'update_vendor',
    title: 'Update Pleo vendor',
    description: 'Change a vendor; fields left out keep their value.',
    riskLevel: 'write',
    summary: 'Pleo vendor updated.',
    upstream: [get('/v1/vendors/:id'), put('/v1/vendors/:id')],
  },
  {
    name: 'archive_vendor',
    title: 'Archive Pleo vendor',
    description: 'Archive a vendor; its expenses stay.',
    riskLevel: 'write',
    summary: 'Pleo vendor archived.',
    upstream: [post('/v1/vendors/:id:archive')],
  },
  {
    name: 'activate_vendor',
    title: 'Activate Pleo vendor',
    description: 'Make a vendor active again.',
    riskLevel: 'write',
    summary: 'Pleo vendor activated.',
    upstream: [post('/v1/vendors/:id:activate')],
  },
  {
    name: 'create_tag_group',
    title: 'Create Pleo tag group',
    description: 'Create a tag group.',
    riskLevel: 'write',
    summary: 'Pleo tag group created.',
    upstream: [post('/v0/tag-groups')],
  },
  {
    name: 'update_tag_group',
    title: 'Update Pleo tag group',
    description: 'Change or archive a tag group.',
    riskLevel: 'write',
    summary: 'Pleo tag group updated.',
    upstream: [get('/v0/tag-groups/:id'), put('/v0/tag-groups/:id')],
  },
  {
    name: 'delete_tag_group',
    title: 'Delete Pleo tag group',
    description: 'Delete a tag group no expense uses; checked first.',
    riskLevel: 'destructive',
    summary: 'Pleo tag group deleted.',
    upstream: [get('/v0/tag-groups/:id'), post('/v0/tags:search'), get('/v0/tag-groups/:id/usage'), del('/v0/tag-groups/:id')],
  },
  {
    name: 'create_tag',
    title: 'Create Pleo tag',
    description: 'Add a tag to a tag group.',
    riskLevel: 'write',
    summary: 'Pleo tag created.',
    upstream: [post('/v0/tag-groups/:id/tags')],
  },
  {
    name: 'update_tag',
    title: 'Update Pleo tag',
    description: 'Change a tag.',
    riskLevel: 'write',
    summary: 'Pleo tag updated.',
    upstream: [get('/v0/tags/:id'), put('/v0/tags/:id')],
  },
  {
    name: 'archive_tags',
    title: 'Archive Pleo tags',
    description: 'Archive or unarchive tags.',
    riskLevel: 'write',
    summary: 'Pleo tags archived or unarchived.',
    upstream: [post('/v0/tags/archive')],
  },
  {
    name: 'delete_tag',
    title: 'Delete Pleo tag',
    description: 'Delete a tag no expense uses; checked first.',
    riskLevel: 'destructive',
    summary: 'Pleo tag deleted.',
    upstream: [get('/v0/tags/:id'), get('/v0/tag-groups/:id/usage'), del('/v0/tags/:id')],
  },
  {
    name: 'attach_receipt',
    title: 'Attach receipt to Pleo card purchase',
    description: 'Attach receipts and tags to a card purchase.',
    riskLevel: 'write',
    summary: 'Pleo receipt handled.',
    upstream: [post('/v2/accounting-entries:enrich')],
  },
  {
    name: 'create_team',
    title: 'Create Pleo team',
    description: 'Create a team.',
    riskLevel: 'write',
    summary: 'Pleo team created.',
    upstream: [post('/v1/teams')],
  },
  {
    name: 'update_team',
    title: 'Update Pleo team',
    description: 'Rename a team or change its code.',
    riskLevel: 'write',
    summary: 'Pleo team updated.',
    upstream: [patch('/v1/teams/:id')],
  },
  {
    name: 'add_team_members',
    title: 'Add Pleo team members',
    description: 'Add employees to a team.',
    riskLevel: 'write',
    summary: 'Pleo team members.',
    upstream: [post('/v1/teams/:id/members')],
  },
  {
    name: 'remove_team_member',
    title: 'Remove Pleo team member',
    description: 'Remove an employee from a team.',
    riskLevel: 'write',
    summary: 'Pleo team member.',
    upstream: [del('/v1/teams/:id/members/:id')],
  },
  {
    name: 'delete_team',
    title: 'Delete Pleo team',
    description: 'Delete a team; its members stay employees.',
    riskLevel: 'destructive',
    summary: 'Pleo team deleted.',
    upstream: [del('/v1/teams/:id')],
  },
  {
    name: 'create_export_job',
    title: 'Create Pleo export job',
    description: 'Export chosen entries to the accounting system.',
    riskLevel: 'write',
    summary: 'Pleo export job created.',
    upstream: [post('/v3/export-jobs')],
  },
  {
    name: 'report_export_job',
    title: 'Report Pleo export job status',
    description: 'Report that an export job started, completed or failed.',
    riskLevel: 'write',
    summary: 'Pleo export job reported.',
    upstream: [post('/v3/export-job-events')],
  },
  {
    name: 'update_export_job_items',
    title: 'Update Pleo export job items',
    description: 'Report exported or failed entries of an export job.',
    riskLevel: 'write',
    summary: 'Pleo export job items updated.',
    upstream: [put('/v3/export-jobs/:id/items')],
  },
  {
    name: 'create_account',
    title: 'Create Pleo account',
    description: 'Add an account to the chart of accounts.',
    riskLevel: 'write',
    summary: 'Pleo account created.',
    upstream: [post('/v1/chart-of-accounts')],
  },
  {
    name: 'update_account',
    title: 'Update Pleo account',
    description: 'Change or archive an account.',
    riskLevel: 'write',
    summary: 'Pleo account updated.',
    upstream: [get('/v1/chart-of-accounts/:id'), put('/v1/chart-of-accounts/:id')],
  },
  {
    name: 'delete_account',
    title: 'Delete Pleo account',
    description: 'Delete an account no entry uses; checked first.',
    riskLevel: 'destructive',
    summary: 'Pleo account deleted.',
    upstream: [get('/v1/chart-of-accounts/:id'), post('/v1/accounting-entries:search'), del('/v1/chart-of-accounts/:id')],
  },
  {
    name: 'create_tax_code',
    title: 'Create Pleo tax code',
    description: 'Add a VAT code.',
    riskLevel: 'write',
    summary: 'Pleo tax code created.',
    upstream: [post('/v0/tax-codes')],
  },
  {
    name: 'update_tax_code',
    title: 'Update Pleo tax code',
    description: 'Change a VAT code.',
    riskLevel: 'write',
    summary: 'Pleo tax code updated.',
    upstream: [put('/v0/tax-codes/:id')],
  },
  {
    name: 'delete_tax_code',
    title: 'Delete Pleo tax code',
    description: 'Delete a VAT code no entry uses; checked first.',
    riskLevel: 'destructive',
    summary: 'Pleo tax code deleted.',
    upstream: [get('/v0/tax-codes/:id'), post('/v1/accounting-entries:search'), del('/v0/tax-codes/:id')],
  },
  {
    name: 'create_bookkeeping_category',
    title: 'Create Pleo bookkeeping category',
    description: 'Add a bookkeeping category.',
    riskLevel: 'write',
    summary: 'Pleo bookkeeping category created.',
    upstream: [post('/v1/bookkeeping-categories')],
  },
  {
    name: 'update_bookkeeping_category',
    title: 'Update Pleo bookkeeping category',
    description: 'Change a bookkeeping category.',
    riskLevel: 'write',
    summary: 'Pleo bookkeeping category updated.',
    upstream: [put('/v1/bookkeeping-categories/:id')],
  },
  {
    name: 'delete_employee',
    title: 'Delete Pleo employee',
    description: 'Remove an employee with no entries or receipts; checked first.',
    riskLevel: 'destructive',
    summary: 'Pleo employee deleted.',
    upstream: [get('/v2/employees/:id'), post('/v1/accounting-entries:search'), post('/v1/accounting-entries/receipts:search'), del('/v2/employees/:id')],
  },

  {
    name: 'create_vendors',
    title: 'Create Pleo vendors',
    description: 'Create many vendors in one call (batch of create_vendor).',
    riskLevel: 'write',
    summary: 'Pleo vendors created.',
    upstream: [post('/v1/vendors')],
    batch: 'pleo_create_vendors',
  },
  {
    name: 'update_vendors',
    title: 'Update Pleo vendors',
    description: 'Change many vendors in one call (batch of update_vendor).',
    riskLevel: 'write',
    summary: 'Pleo vendors updated.',
    upstream: [get('/v1/vendors/:id'), put('/v1/vendors/:id')],
    batch: 'pleo_update_vendors',
  },
  {
    name: 'create_tags',
    title: 'Create Pleo tags',
    description: 'Add many tags to tag groups in one call (batch of create_tag).',
    riskLevel: 'write',
    summary: 'Pleo tags created.',
    upstream: [post('/v0/tag-groups/:id/tags')],
    batch: 'pleo_create_tags',
  },
  {
    name: 'update_tags',
    title: 'Update Pleo tags',
    description: 'Change many tags in one call (batch of update_tag).',
    riskLevel: 'write',
    summary: 'Pleo tags updated.',
    upstream: [get('/v0/tags/:id'), put('/v0/tags/:id')],
    batch: 'pleo_update_tags',
  },
  {
    name: 'attach_receipts',
    title: 'Attach receipts to Pleo card purchases',
    description: 'Attach receipts and tags to many card purchases in one call (batch of attach_receipt).',
    riskLevel: 'write',
    summary: 'Pleo receipts handled.',
    upstream: [post('/v2/accounting-entries:enrich')],
    batch: 'pleo_attach_receipts',
  },
];

type RegisteredHandler = (input: Record<string, unknown>) => Promise<unknown>;
interface RegisteredTool {
  inputSchema: z.ZodType;
  outputSchema?: z.ZodType;
  handler: RegisteredHandler;
}

/**
 * The MCP server's tools as registered: the zod input schema (strict: an
 * unknown field is refused, not dropped), the output schema where the tool has
 * one, and the handler bound to `client`.
 */
function registeredTools(client: PleoClient): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool(
      name: string,
      config: { inputSchema?: z.ZodRawShape; outputSchema?: z.ZodRawShape },
      handler: RegisteredHandler,
    ): void {
      tools.set(name, {
        inputSchema: z.strictObject(config.inputSchema ?? {}),
        ...(config.outputSchema ? { outputSchema: z.object(config.outputSchema) } : {}),
        handler,
      });
    },
  };
  registerPleoTools(server as never, client);
  return tools;
}

/**
 * JSON Schema for a gateway tool, derived from the same zod schema the call
 * is validated with. `format` is dropped: validators such as Ajv reject
 * unknown formats in strict mode, and zod checks the values when the call runs.
 */
function toJsonSchema(schema: z.ZodType, io: 'input' | 'output' = 'input'): GatewayJsonObject {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema, {
    io,
    override: ctx => {
      delete (ctx.jsonSchema as Record<string, unknown>).format;
    },
  }) as Record<string, unknown>;
  return json as GatewayJsonObject;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

// Schemas only: registration binds the handlers to a client but never calls it.
const schemas = registeredTools(
  new PleoClient({ apiKey: 'schema-only', credentialEnv: {}, redactor: new SecretRedactor(), timeoutMs: 1 }),
);

function definition(tool: (typeof GATEWAY_TOOLS)[number]): GatewayToolDefinition {
  const registered = schemas.get(`${TOOL_PREFIX}${tool.name}`);
  if (!registered) {
    throw new Error(`Pleo gateway tool is not registered: ${tool.name}`);
  }
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    riskLevel: tool.riskLevel,
    enabledByDefault: tool.riskLevel === 'read',
    inputSchema: toJsonSchema(registered.inputSchema),
    ...(registered.outputSchema ? { outputSchema: toJsonSchema(registered.outputSchema, 'output') } : {}),
    ...(tool.batch ? { batch: gatewayBatch(tool.name, tool.batch, registered.inputSchema) } : {}),
  };
}

/** The catalog's batch entry, checked against the input schema: the limit it names is the one the schema enforces. */
function gatewayBatch(name: string, batch: BatchToolName, inputSchema: z.ZodType): GatewayBatch {
  const spec = BATCH_TOOLS[batch];
  if (!Number.isInteger(spec.maxItems) || spec.maxItems < 1 || spec.maxItems > MAX_BATCH_ITEMS) {
    throw new Error(`${name}: a batch tool takes 1 to ${MAX_BATCH_ITEMS} rows per call.`);
  }
  const items = (toJsonSchema(inputSchema).properties as Record<string, { maxItems?: unknown }> | undefined)?.items;
  if (items?.maxItems !== spec.maxItems) throw new Error(`${name}: batch maxItems must equal the limit of its items.`);
  return {
    itemsField: 'items',
    maxItems: spec.maxItems,
    rowTool: spec.rowTool.slice(TOOL_PREFIX.length),
    itemLogFields: [...spec.itemLogFields],
  };
}

const BATCH_GATEWAY_TOOLS: ReadonlySet<string> = new Set(
  GATEWAY_TOOLS.filter(tool => tool.batch).map(tool => `${TOOL_PREFIX}${tool.name}`),
);

/** All gateway tools, as definitions (names without the prefix). */
export const pleoGatewayTools: GatewayToolDefinition[] = GATEWAY_TOOLS.map(definition);

/**
 * The tool catalog: every gateway tool with its definition, the upstream
 * requests it may make and the broad mark. Generated from the same table as
 * `pleoGatewayTools` and deeply frozen. Hosts can use it to build their own
 * permission model without creating a gateway instance.
 */
export const pleoToolCatalog: readonly GatewayToolCatalogEntry[] = deepFreeze(
  GATEWAY_TOOLS.map(tool => ({
    ...definition(tool),
    upstream: tool.upstream.map(operation => ({ ...operation })),
    broad: tool.broad === true,
  })),
);

const GATEWAY_TOOL_NAMES: readonly string[] = GATEWAY_TOOLS.map(tool => `${TOOL_PREFIX}${tool.name}`);
const SUMMARIES: ReadonlyMap<string, string> = new Map(
  GATEWAY_TOOLS.map(tool => [`${TOOL_PREFIX}${tool.name}`, tool.summary]),
);

function requiredKey(options: PleoGatewayOptions | undefined): string {
  const value: unknown = options?.apiKey;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GatewayConfigError(
      'createPleoGateway requires options.apiKey. Embedded instances do not read credentials from the environment.',
    );
  }
  // Key admission (src/key-admission.ts): printable ASCII of 16 characters or more, sharing no piece with any text of
  // ours. Checked before anything is built from the key; the refusal is a fixed text that holds no piece of it.
  if (!admitsKey(value.trim())) {
    throw new GatewayConfigError(keyRefusedText(value.trim()));
  }
  return value.trim();
}

/** A caller or request id from the host: redacted before it is cut short, so no part of a key survives. */
function contextValue(value: unknown, redactor: SecretRedactor): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? redactor.redact(value.trim()).slice(0, 200) : undefined;
}

/**
 * Create one gateway instance. `apiKey` is required and is the only
 * credential the instance uses; a missing or refused key fails here, before
 * anything is built or sent.
 */
export function createPleoGateway(options: PleoGatewayOptions) {
  let apiKey: string | undefined;
  let guard: SecretRedactor | undefined;
  // What the host gave, admitted or not: every error is masked against it.
  const given: unknown = (options as Partial<PleoGatewayOptions> | undefined)?.apiKey;
  const secrets = typeof given === 'string' ? [given, given.trim()] : [];
  try {
    // Admission first, before a redactor is built from the key.
    apiKey = requiredKey(options);
    // The key and the Basic credential Pleo receives (base64 of `key:`).
    guard = new SecretRedactor().addSecret(apiKey).addSecret(basicCredential(apiKey));
    // The fixed outputs of the sink check (src/fallbacks.ts) must hold no piece of the key.
    if (leaksSecret(fixedOutputs(), guard)) {
      throw new GatewayConfigError(keyRefusedText(apiKey));
    }
    const gateway = buildPleoGateway(options, apiKey, guard);
    // The tool list leaves the gateway as it is: a key that shares a piece with it is refused.
    if (leaksSecret(gateway.tools, guard)) {
      throw new GatewayConfigError(keyRefusedText(apiKey));
    }
    return gateway;
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    if (guard && apiKey !== undefined) {
      // Redacted, then checked whole as the very last step: a message that still holds a piece of the key becomes
      // the fixed refusal.
      message = guard.redact(message);
      if (leaksSecret(message, guard)) message = keyRefusedText(apiKey);
    }
    // A fresh error in final form (src/key-admission.ts, sealedError): no cause, a stack without frames, and name,
    // message and stack masked against the key. Then the sink check on the finished object.
    const final = sealedError(new GatewayConfigError(message), ...secrets);
    if (guard && apiKey !== undefined && leaksSecret(final, guard)) {
      throw sealedError(new GatewayConfigError(keyRefusedText(apiKey)), ...secrets);
    }
    throw final;
  }
}

function buildPleoGateway(options: PleoGatewayOptions, apiKey: string, redactor: SecretRedactor) {
  const {
    policy: hostPolicy,
    apiKey: _key,
    baseUrl,
    // Not a gateway option: dropped even when a host passes it.
    accessToken: _accessToken,
    credentialEnv: _credentialEnv,
    redactor: _redactor,
    ...clientOptions
  } = options as PleoGatewayOptions & Pick<PleoClientOptions, 'accessToken' | 'credentialEnv' | 'redactor'>;
  const policy: ResolvedInstancePolicy | undefined =
    hostPolicy === undefined ? undefined : resolveInstancePolicy(hostPolicy, GATEWAY_TOOL_NAMES);
  const client = new PleoClient({
    ...clientOptions,
    apiKey,
    baseUrl: baseUrl ?? DEFAULT_BASE_URL,
    credentialEnv: {},
    redactor,
  });
  const handlers = registeredTools(client);
  const offeredTools: ReadonlySet<string> = new Set(
    GATEWAY_TOOL_NAMES.filter(name => !policy?.disabledTools.has(name)),
  );

  return {
    /** Tools enabled on this instance (tools the host's policy disables are left out). */
    tools: pleoGatewayTools.filter(tool => !policy?.disabledTools.has(canonicalToolName(tool.name))),
    callTool(toolName: string, input: GatewayJsonObject = {}, context?: GatewayCallContext): Promise<GatewayToolResult> {
      // Every call in a scope of its own, with or without a host policy.
      return runInCallScope(
        {
          ...(policy ? { policy } : {}),
          redactor,
          caller: contextValue(context?.caller, redactor),
          // Our own id for the call: the host's request id is its text, and is not written to the audit.
          requestId: randomUUID(),
          offeredTools,
        },
        // A successful result is already redacted as data by normalizeResult, and its JSON text is built from that
        // data: it is not redacted again as text, which could break the JSON. An error result is our own text, and
        // is redacted as a whole.
        () =>
          runCall(toolName, input).then(result => {
            // The failure metadata is checked again after redaction: an id that redaction changed is dropped.
            const final = withFailureInForm(
              result.isError ? (redactDeep(result, redactor) as GatewayToolResult) : result,
            );
            // The sink check, as the very last step: a result that holds a piece of the key anywhere, outer fields
            // and the JSON text included, is withheld whole. A withheld batch never reads as if nothing happened.
            if (!leaksSecret(final, redactor)) return final;
            const name = typeof toolName === 'string' ? canonicalToolName(toolName) : '';
            return BATCH_GATEWAY_TOOLS.has(name) ? withheldBatchResult() : withheldResult();
          }),
      );
    },
  };

  async function runCall(toolName: string, input: GatewayJsonObject): Promise<GatewayToolResult> {
    try {
      const name = typeof toolName === 'string' ? canonicalToolName(toolName) : '';
      const tool = GATEWAY_TOOL_NAMES.includes(name) ? handlers.get(name) : undefined;
      if (!tool) {
        // Neither the audit record nor the answer repeats the name: it is the caller's text, not ours.
        await writeAuditEvent({ tool: UNKNOWN_TOOL, action: 'rejected', reason: 'unsupported tool' });
        return errorResult('Unsupported Pleo gateway tool.');
      }

      const parsed = tool.inputSchema.safeParse(input ?? {});
      if (!parsed.success) {
        await writeAuditEvent({ tool: name, action: 'rejected', reason: 'invalid input' });
        const short = name.slice(TOOL_PREFIX.length);
        return errorResult(formatUnknownError(`Invalid input for ${short}: ${z.prettifyError(parsed.error)}`));
      }

      const result = await tool.handler(parsed.data as Record<string, unknown>);
      const normal = normalizeResult(result, redactor, SUMMARIES.get(name) ?? 'Pleo gateway result.');
      // A batch in which every row certainly failed is an error, with its outcome per row kept for the host's log.
      const batch = BATCH_GATEWAY_TOOLS.has(name) ? batchOutcomeOf(result) : undefined;
      return batch && batchChangedNothing(batch) ? { ...normal, isError: true } : normal;
    } catch (error) {
      return errorResult(formatUnknownError(error), failureMetadata(error));
    }
  }
}

/**
 * Field names whose value is a credential whatever it looks like: the value of
 * such a field is replaced whole, not only when it matches a pattern.
 */
const CREDENTIAL_NAME =
  /^x?(authorization|proxyauthorization|cookie|setcookie|(access|refresh|id|session|bearer|auth|api|private|secret|subscription)(token|key)|token|apisecret|clientsecret|secret|password|passwd|credentials?)$/;

/**
 * Whether a field name names a credential, however it is written: case, `-`,
 * `_`, spaces and a leading `x-` do not matter (`accessToken`, `access_token`,
 * `X-Api-Key`, `x-auth-token`, `api-key`).
 */
function isCredentialField(name: string): boolean {
  return CREDENTIAL_NAME.test(name.toLowerCase().replace(/[-_\s.]/g, ''));
}

/**
 * One text as a gateway may return it: credential-shaped text masked, then the instance's own secrets, then the
 * patterns again (they take the marker as part of a value), until nothing changes.
 */
function redactText(value: string, redactor: SecretRedactor): string {
  let result = redactCredentialPatterns(value);
  for (let round = 0; round < 4; round += 1) {
    const next = redactCredentialPatterns(redactor.redact(result));
    if (next === result) break;
    result = next;
  }
  return result;
}

/**
 * A copy of a JSON value with every string, object keys included, passed
 * through the credential patterns and the redactor, the value of every
 * credential-named field (isCredentialField) replaced whole, whatever its type, and every number
 * or boolean whose string form would be redacted replaced by the string
 * "‹redacted›". Anything nested deeper than MAX_REDACT_DEPTH is replaced,
 * never passed on.
 */
function redactDeep(value: unknown, redactor: SecretRedactor, depth = 0): unknown {
  if (depth > MAX_REDACT_DEPTH) {
    return '[nested too deep]';
  }
  if (typeof value === 'string') {
    return redactText(value, redactor);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    // The string form of a primitive is checked too; a match becomes the string "‹redacted›", so JSON stays valid.
    const text = String(value);
    if (redactText(text, redactor) !== text) return REDACTION_MARKER;
    return typeof value === 'bigint' ? text : value;
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const json = (value as { toJSON?: unknown }).toJSON;
  if (typeof json === 'function') {
    return redactDeep(json.call(value), redactor, depth + 1);
  }
  if (Array.isArray(value)) {
    return value.map(entry => redactDeep(entry, redactor, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      redactText(key, redactor),
      // The whole value of a credential-named field, whatever its type: a list or an object under it is a credential too.
      isCredentialField(key) && entry !== null && entry !== undefined ? REDACTION_MARKER : redactDeep(entry, redactor, depth + 1),
    ]),
  );
}

/** The audit's tool for a call to a tool this gateway does not have. */
const UNKNOWN_TOOL = 'unknown_tool';

/** One gateway instance, as returned by createPleoGateway. */
export type PleoGateway = ReturnType<typeof createPleoGateway>;

/**
 * The handler's result as the gateway returns it. The handler's text is
 * never kept: its data is parsed, redacted twice (values, keys and numbers by
 * their string form), and only then serialised again after the summary, so a
 * key cannot survive in an escaped form.
 */
function normalizeResult(result: unknown, redactor: SecretRedactor, summary: string): GatewayToolResult {
  if (!result || typeof result !== 'object' || !Array.isArray((result as { content?: unknown }).content)) {
    // Twice: the second pass, the last step, also covers what the first inserted (the depth placeholder).
    return jsonResult(summary, redactDeep(redactDeep(result, redactor), redactor));
  }

  const content = (result as { content: Array<{ type?: unknown; text?: unknown }> }).content;
  const text = content[0]?.text;
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
    // A tool with a fixed answer form: its own short text (the part before the JSON) after the summary, and its
    // structured data, redacted like any data. The handler's JSON text is not kept.
    const short = typeof text === 'string' ? (text.split('\n\n')[0] ?? '') : '';
    const line = short.trim() === '' ? summary : `${summary} ${redactText(short.trim(), redactor)}`;
    return jsonResult(line, redactDeep(redactDeep(structured, redactor), redactor));
  }
  if (typeof text === 'string') {
    let data: unknown;
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      data = undefined;
    }
    if (data !== undefined) {
      // Twice: the second pass, the last step, also covers what the first inserted (the depth placeholder).
      return jsonResult(summary, redactDeep(redactDeep(data, redactor), redactor));
    }
  }
  // Not JSON: each text redacted on its own.
  return {
    content: content
      .filter((entry): entry is { type: 'text'; text: string } => typeof entry.text === 'string')
      .map(entry => ({ type: 'text' as const, text: redactText(entry.text, redactor) })),
  };
}

/**
 * The summary, then the same (already redacted) data as compact JSON in the text block, as the MCP spec asks of a
 * tool that returns structured content: many clients read only the text. The text holds exactly
 * `structuredContent`, and the sink check in callTool covers it.
 */
function jsonResult(text: string, structuredContent: unknown): GatewayToolResult {
  const data = toGatewayJson(structuredContent);
  return {
    content: [{ type: 'text', text: `${text}\n\n${JSON.stringify(data)}` }],
    structuredContent: data,
  };
}

function errorResult(text: string, failure?: GatewayFailure): GatewayToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    ...(failure ? { failure } : {}),
  };
}

/**
 * The failure metadata as it must be after redaction: on an error result only, a status of 100-599 and a request id
 * still in the form of one (redaction can have changed it). Anything else is dropped, never passed on.
 */
function withFailureInForm(result: GatewayToolResult): GatewayToolResult {
  const { failure, ...rest } = result;
  if (!result.isError || failure === undefined || failure === null || typeof failure !== 'object') return rest;
  const status = failure.httpStatus;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return rest;
  const requestId = vendorRequestId(failure.requestId);
  return { ...rest, failure: requestId === undefined ? { httpStatus: status } : { httpStatus: status, requestId } };
}

function toGatewayJson(value: unknown): GatewayJsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as GatewayJsonValue;
}
