export type CapabilityRisk = 'read' | 'dry-run' | 'write';

export interface PleoCapability {
  id: string;
  title: string;
  description: string;
  risk: CapabilityRisk;
  requiredScopes: string[];
  examples: unknown[];
  identifierFormats: string[];
  safetyNotes: string[];
  keywords: string[];
}

export const READ_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const DRY_RUN_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

/** A change that adds or edits something in Pleo. */
export const UPDATE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

/** A change that deletes something in Pleo. */
export const DESTRUCTIVE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** One line per named tool in src/tools/pleo-actions.ts: its id, risk, scopes and search words. */
function action(
  id: string,
  title: string,
  description: string,
  risk: CapabilityRisk,
  requiredScopes: string[],
  keywords: string[],
): PleoCapability {
  return {
    id,
    title,
    description,
    risk,
    requiredScopes,
    examples: [],
    identifierFormats: ['Pleo UUIDs from the search tools.'],
    safetyNotes: risk === 'read' ? ['Read-only.'] : ['Changes Pleo. Runs only when writes are enabled. Moves no money.'],
    keywords,
  };
}

export const PLEO_CAPABILITIES: PleoCapability[] = [
  {
    id: 'pleo_search_capabilities',
    title: 'Search Pleo Capabilities',
    description: 'Find the right Pleo MCP tool for expenses, exports, companies, employees, accounts, vendors, and governed writes.',
    risk: 'read',
    requiredScopes: [],
    examples: [{ query: 'export items' }],
    identifierFormats: ['Tool id such as pleo_list_export_items.'],
    safetyNotes: ['Discovery only. Does not call Pleo.'],
    keywords: ['discover', 'help', 'capabilities', 'tools'],
  },
  {
    id: 'pleo_check_connection',
    title: 'Check Pleo Connection',
    description: 'Validate configured credentials using Pleo authentication introspection.',
    risk: 'read',
    requiredScopes: [],
    examples: [{}],
    identifierFormats: ['Uses PLEO_API_KEY or PLEO_ACCESS_TOKEN from the server environment.'],
    safetyNotes: ['Read-only. Does not expose the secret credential.'],
    keywords: ['auth', 'connection', 'introspect', 'health', 'scope'],
  },
  {
    id: 'pleo_introspect_auth',
    title: 'Introspect Pleo Authentication',
    description: 'Return Pleo auth method, client id, scope string, application name, and subject URN.',
    risk: 'read',
    requiredScopes: [],
    examples: [{}],
    identifierFormats: ['Subject URN such as urn:pleo:company:... may include the connected company context.'],
    safetyNotes: ['Read-only. Useful before calling scoped endpoints.'],
    keywords: ['auth', 'scope', 'subject', 'application'],
  },
  {
    id: 'pleo_search_companies',
    title: 'Search Companies',
    description: 'Search companies associated with the authenticated organisation.',
    risk: 'read',
    requiredScopes: ['companies:read'],
    examples: [{ limit: 20 }],
    identifierFormats: ['Pleo company UUID, cursor, offset.'],
    safetyNotes: ['Read-only. Use company ids to scope multi-entity requests.'],
    keywords: ['companies', 'company', 'organisation', 'multi-entity'],
  },
  {
    id: 'pleo_get_company',
    title: 'Get Company',
    description: 'Fetch a specific Pleo company by company UUID.',
    risk: 'read',
    requiredScopes: ['companies:read'],
    examples: [{ companyId: '00000000-0000-0000-0000-000000000000' }],
    identifierFormats: ['Pleo company UUID.'],
    safetyNotes: ['Read-only.'],
    keywords: ['company', 'entity', 'details'],
  },
  {
    id: 'pleo_search_employees',
    title: 'Search Employees',
    description: 'Search employees by company, email, code, and pagination.',
    risk: 'read',
    requiredScopes: ['employees:read'],
    examples: [{ companyId: '00000000-0000-0000-0000-000000000000', email: 'finance@example.com' }],
    identifierFormats: ['Employee UUID, company UUID, email, external code.'],
    safetyNotes: ['Read-only. May return personal data; keep audit logs hashed.'],
    keywords: ['employees', 'users', 'people', 'email', 'hr'],
  },
  {
    id: 'pleo_get_employee',
    title: 'Get Employee',
    description: 'Fetch a specific employee by employee UUID.',
    risk: 'read',
    requiredScopes: ['employees:read'],
    examples: [{ employeeId: '00000000-0000-0000-0000-000000000000' }],
    identifierFormats: ['Pleo employee UUID.'],
    safetyNotes: ['Read-only. May return personal data.'],
    keywords: ['employee', 'user', 'person'],
  },
  {
    id: 'pleo_search_accounts',
    title: 'Search Chart Of Accounts',
    description: 'Search Pleo chart-of-accounts records for a company.',
    risk: 'read',
    requiredScopes: ['accounts:read'],
    examples: [{ companyId: '00000000-0000-0000-0000-000000000000', codes: ['2400'] }],
    identifierFormats: ['Pleo account UUID, company UUID, account code, external id.'],
    safetyNotes: ['Read-only. Does not create, update, or archive accounts.'],
    keywords: ['accounts', 'chart of accounts', 'coa', 'bookkeeping'],
  },
  {
    id: 'pleo_search_vendors',
    title: 'Search Vendors',
    description: 'Search vendors for a company by name, code, country, external id, state, or tax registration number.',
    risk: 'read',
    requiredScopes: ['vendors:read'],
    examples: [{ companyId: '00000000-0000-0000-0000-000000000000', name: 'Pleo' }],
    identifierFormats: ['Pleo vendor UUID, company UUID, external id, VAT/tax registration number.'],
    safetyNotes: ['Read-only. Does not activate, archive, or update vendors.'],
    keywords: ['vendors', 'suppliers', 'ap', 'accounts payable'],
  },
  {
    id: 'pleo_get_vendor',
    title: 'Get Vendor',
    description: 'Retrieve a vendor in Pleo by vendor UUID.',
    risk: 'read',
    requiredScopes: ['vendors:read'],
    examples: [{ vendorId: '123e4567-e89b-12d3-a456-426614174000' }],
    identifierFormats: ['Pleo vendor UUID.'],
    safetyNotes: ['Read-only.'],
    keywords: ['vendor', 'supplier'],
  },
  {
    id: 'pleo_list_export_jobs',
    title: 'List Export Jobs',
    description: 'List Pleo Export API v3 export jobs by company, status, and pagination.',
    risk: 'read',
    requiredScopes: ['export-jobs:read'],
    examples: [{ companyId: '00000000-0000-0000-0000-000000000000', status: 'pending', limit: 20 }],
    identifierFormats: ['Export job UUID, company UUID, cursor.'],
    safetyNotes: ['Read-only. Polling alternative when webhooks are not available.'],
    keywords: ['export jobs', 'exports', 'accounting', 'pending', 'erp'],
  },
  {
    id: 'pleo_get_export_job',
    title: 'Get Export Job',
    description: 'Retrieve a Pleo Export API v3 export job by id.',
    risk: 'read',
    requiredScopes: ['export-jobs:read'],
    examples: [{ jobId: '00000000-0000-0000-0000-000000000000' }],
    identifierFormats: ['Export job UUID.'],
    safetyNotes: ['Read-only.'],
    keywords: ['export job', 'status', 'history'],
  },
  {
    id: 'pleo_list_export_job_items',
    title: 'List Export Job Items',
    description: 'Track accounting-entry export progress for one export job.',
    risk: 'read',
    requiredScopes: ['export-jobs:read'],
    examples: [{ jobId: '00000000-0000-0000-0000-000000000000', status: 'failed' }],
    identifierFormats: ['Export job UUID, accounting entry UUID.'],
    safetyNotes: ['Read-only. Does not update item status.'],
    keywords: ['export job items', 'failed', 'successful', 'progress'],
  },
  {
    id: 'pleo_list_export_items',
    title: 'List Export Items',
    description: 'Read Pleo Export API v3 export items containing transformed accounting and bookkeeping data.',
    risk: 'read',
    requiredScopes: ['export-items:read'],
    examples: [{ jobId: '00000000-0000-0000-0000-000000000000', limit: 50 }],
    identifierFormats: ['Export job UUID, accounting entry UUID, cursor.'],
    safetyNotes: ['Read-only. Can include receipts/files URLs and personal data; avoid broad dumps.'],
    keywords: ['export items', 'expenses', 'receipts', 'accounting entries', 'bookkeeping'],
  },
  {
    id: 'pleo_rest_read',
    title: 'Run Guarded Pleo REST Read',
    description: 'Run an allowlisted GET request for long-tail Pleo read coverage.',
    risk: 'read',
    requiredScopes: ['depends on path'],
    examples: [{ path: '/v3/export-jobs', query: { company_id: '00000000-0000-0000-0000-000000000000' } }],
    identifierFormats: ['Allowlisted Pleo REST path.'],
    safetyNotes: ['GET only. Rejects deprecated legacy endpoints and non-allowlisted paths.'],
    keywords: ['rest', 'read', 'long-tail', 'api'],
  },
  {
    id: 'pleo_prepare_request',
    title: 'Prepare Pleo Write Request',
    description: 'Dry-run a governed Pleo write request and return an operation hash to inspect before commit.',
    risk: 'dry-run',
    requiredScopes: ['depends on operation'],
    examples: [{ method: 'PUT', path: '/v3/export-jobs/00000000-0000-0000-0000-000000000000/items', reason: 'Mark ERP export result after reconciliation' }],
    identifierFormats: ['Allowlisted Pleo write path.'],
    safetyNotes: ['Does not call Pleo. Commits require explicit environment and policy approval.'],
    keywords: ['prepare', 'dry-run', 'write', 'policy'],
  },
  {
    id: 'pleo_commit_prepared_request',
    title: 'Commit Prepared Pleo Request',
    description: 'Execute a prepared Pleo write request after hash confirmation and policy checks.',
    risk: 'write',
    requiredScopes: ['depends on operation'],
    examples: [{ confirmOperationHash: 'sha256...', idempotencyKey: 'erp-export-job-123' }],
    identifierFormats: ['Prepared request operation hash.'],
    safetyNotes: ['Writes are disabled unless PLEO_ENABLE_WRITES=true and policy allows the operation.'],
    keywords: ['commit', 'write', 'mutation', 'policy'],
  },
  action('pleo_get_company_balance', 'Get Company Balance', 'Current balance of the company accounts in Pleo.', 'read', [], ['balance', 'wallet', 'saldo']),
  action('pleo_search_accounting_entries', 'Search Accounting Entries', "Search expenses and other accounting entries with all of Pleo's filters, in a fixed form, optionally with the names behind the ids.", 'read', ['accounting-entries:read'], ['expenses', 'accounting entries', 'purchases', 'not exported', 'currency', 'settled', 'review', 'waiting', 'names']),
  action('pleo_expense_summary', 'Expense Summary', 'Spend per account, team, tag, merchant, family or month, with names and totals. No line per employee.', 'read', ['accounting-entries:read', 'accounts:read', 'team:read', 'tag-groups:read'], ['spend', 'summary', 'travel', 'project', 'quarter', 'merchant', 'totals']),
  action('pleo_expense_summary_by_employee', 'Expense Summary By Employee', 'Spend per employee, optionally split further, for example mileage and per diems per person.', 'read', ['accounting-entries:read', 'employees:read'], ['spend', 'employee', 'per person', 'mileage', 'per diem', 'reimbursement']),
  action('pleo_expenses_missing_receipts', 'Expenses Missing Receipts', 'Expenses without a receipt per employee, oldest first: who to remind.', 'read', ['accounting-entries:read', 'employees:read'], ['missing receipt', 'receipts', 'remind', 'chase']),
  action('pleo_month_end_status', 'Month-End Status', 'What stands between a period and the export: no account, no receipt, no tag, in review, rejected, export failed; whether it is ready for export and whether it is exported.', 'read', ['accounting-entries:read', 'export-jobs:read'], ['month end', 'close', 'ready', 'export', 'closing']),
  action('pleo_get_accounting_entry', 'Get Accounting Entry', 'One expense with amount, VAT, account, tags and receipts.', 'read', ['accounting-entries:read'], ['expense', 'accounting entry']),
  action('pleo_search_receipts', 'Search Receipts', 'Receipts of accounting entries.', 'read', ['accounting-entries:read'], ['receipts', 'files']),
  action('pleo_get_receipt', 'Get Receipt', 'One receipt with a short-lived file link.', 'read', ['accounting-entries:read'], ['receipt', 'file']),
  action('pleo_list_tag_groups', 'List Tag Groups', 'Tag groups such as cost centres and projects.', 'read', ['tag-groups:read'], ['tags', 'tag groups', 'cost centre', 'project']),
  action('pleo_search_tags', 'Search Tags', 'Tags of a company.', 'read', ['tag-groups:read'], ['tags', 'project', 'cost centre']),
  action('pleo_get_tag_group_usage', 'Get Tag Group Usage', 'How many expenses use each tag.', 'read', ['tag-groups:read'], ['tag usage']),
  action('pleo_search_tax_codes', 'Search Tax Codes', 'VAT codes of a company.', 'read', ['tax-codes:read'], ['vat', 'tax codes']),
  action('pleo_list_bookkeeping_categories', 'List Bookkeeping Categories', 'Bookkeeping categories with account and VAT code.', 'read', ['categories:read'], ['categories', 'bookkeeping']),
  action('pleo_search_teams', 'Search Teams', 'Teams of a company.', 'read', ['team:read'], ['teams', 'members']),
  action('pleo_get_team', 'Get Team', 'One team with members.', 'read', ['team:read'], ['team']),
  action('pleo_get_export_job_item', 'Get Export Job Item', 'Export state of one accounting entry.', 'read', ['export-jobs:read'], ['export', 'exported']),
  action('pleo_create_vendor', 'Create Vendor', 'Create a vendor.', 'write', ['vendors:write'], ['vendor', 'supplier', 'create']),
  action('pleo_update_vendor', 'Update Vendor', 'Change a vendor.', 'write', ['vendors:read', 'vendors:write'], ['vendor', 'supplier', 'update']),
  action('pleo_archive_vendor', 'Archive Vendor', 'Archive a vendor.', 'write', ['vendors:write'], ['vendor', 'archive']),
  action('pleo_activate_vendor', 'Activate Vendor', 'Activate a vendor.', 'write', ['vendors:write'], ['vendor', 'activate']),
  action('pleo_create_tag_group', 'Create Tag Group', 'Create a tag group.', 'write', ['tag-groups:write'], ['tag group', 'create']),
  action('pleo_update_tag_group', 'Update Tag Group', 'Change or archive a tag group.', 'write', ['tag-groups:read', 'tag-groups:write'], ['tag group', 'update', 'archive']),
  action('pleo_delete_tag_group', 'Delete Tag Group', 'Delete an unused tag group.', 'write', ['tag-groups:read', 'tag-groups:write'], ['tag group', 'delete']),
  action('pleo_create_tag', 'Create Tag', 'Add a tag to a tag group.', 'write', ['tag-groups:write'], ['tag', 'project', 'create']),
  action('pleo_update_tag', 'Update Tag', 'Change a tag.', 'write', ['tag-groups:read', 'tag-groups:write'], ['tag', 'update']),
  action('pleo_archive_tags', 'Archive Tags', 'Archive or unarchive tags.', 'write', ['tag-groups:write'], ['tags', 'archive']),
  action('pleo_delete_tag', 'Delete Tag', 'Delete an unused tag.', 'write', ['tag-groups:read', 'tag-groups:write'], ['tag', 'delete']),
  action('pleo_attach_receipt', 'Attach Receipt', 'Attach receipts and tags to a card purchase.', 'write', ['accounting-entries:write'], ['receipt', 'attach', 'missing receipt', 'tags']),
  action('pleo_create_team', 'Create Team', 'Create a team.', 'write', ['team:write'], ['team', 'create']),
  action('pleo_update_team', 'Update Team', 'Rename a team.', 'write', ['team:write'], ['team', 'update']),
  action('pleo_add_team_members', 'Add Team Members', 'Add employees to a team.', 'write', ['team:write'], ['team', 'members', 'add']),
  action('pleo_remove_team_member', 'Remove Team Member', 'Remove an employee from a team.', 'write', ['team:write'], ['team', 'member', 'remove']),
  action('pleo_delete_team', 'Delete Team', 'Delete a team.', 'write', ['team:delete'], ['team', 'delete']),
  action('pleo_create_export_job', 'Create Export Job', 'Export chosen entries to the accounting system.', 'write', ['export-jobs:write'], ['export', 'accounting system']),
  action('pleo_report_export_job', 'Report Export Job', 'Report the status of an export job.', 'write', ['export-jobs:write'], ['export', 'status']),
  action('pleo_update_export_job_items', 'Update Export Job Items', 'Report exported or failed entries.', 'write', ['export-jobs:write'], ['export', 'items']),
  action('pleo_create_account', 'Create Account', 'Add an account to the chart of accounts.', 'write', ['accounts:write'], ['account', 'chart of accounts']),
  action('pleo_update_account', 'Update Account', 'Change or archive an account.', 'write', ['accounts:read', 'accounts:write'], ['account', 'chart of accounts']),
  action('pleo_delete_account', 'Delete Account', 'Delete an unused account.', 'write', ['accounts:read', 'accounts:write', 'accounting-entries:read'], ['account', 'delete']),
  action('pleo_create_tax_code', 'Create Tax Code', 'Add a VAT code.', 'write', ['tax-codes:write'], ['vat', 'tax code']),
  action('pleo_update_tax_code', 'Update Tax Code', 'Change a VAT code.', 'write', ['tax-codes:write'], ['vat', 'tax code']),
  action('pleo_delete_tax_code', 'Delete Tax Code', 'Delete a VAT code no entry uses.', 'write', ['tax-codes:read', 'tax-codes:write', 'accounting-entries:read'], ['vat', 'delete']),
  action('pleo_create_bookkeeping_category', 'Create Bookkeeping Category', 'Add a bookkeeping category.', 'write', ['categories:write'], ['category']),
  action('pleo_update_bookkeeping_category', 'Update Bookkeeping Category', 'Change a bookkeeping category.', 'write', ['categories:write'], ['category']),
  action('pleo_delete_employee', 'Delete Employee', 'Remove an employee with no history in Pleo.', 'write', ['users:read', 'accounting-entries:read'], ['employee', 'delete', 'offboarding']),
  action('pleo_create_vendors', 'Create Vendors', 'Create many vendors in one call.', 'write', ['vendors:write'], ['vendors', 'suppliers', 'create', 'batch', 'many']),
  action('pleo_update_vendors', 'Update Vendors', 'Change many vendors in one call.', 'write', ['vendors:read', 'vendors:write'], ['vendors', 'suppliers', 'update', 'batch', 'many']),
  action('pleo_create_tags', 'Create Tags', 'Add many tags, e.g. one per project, in one call.', 'write', ['tag-groups:write'], ['tags', 'projects', 'create', 'batch', 'many']),
  action('pleo_update_tags', 'Update Tags', 'Change many tags in one call.', 'write', ['tag-groups:read', 'tag-groups:write'], ['tags', 'update', 'batch', 'many']),
  action('pleo_attach_receipts', 'Attach Receipts', 'Attach receipts and tags to many card purchases in one call.', 'write', ['accounting-entries:write'], ['receipts', 'attach', 'missing receipt', 'tags', 'batch', 'many']),
];

/** Capabilities matching the query, best first; only those in `offered` when it is given (a gateway instance). */
export function searchCapabilities(query: string, limit: number, offered?: ReadonlySet<string>): PleoCapability[] {
  const normalized = query.trim().toLowerCase();
  const scored = PLEO_CAPABILITIES.filter(capability => !offered || offered.has(capability.id)).map(capability => ({
    capability,
    score: capabilityScore(capability, normalized),
  }))
    .filter(item => !normalized || item.score > 0)
    .sort((left, right) => right.score - left.score || left.capability.id.localeCompare(right.capability.id));

  return scored.slice(0, limit).map(item => item.capability);
}

function capabilityScore(capability: PleoCapability, query: string): number {
  if (!query) {
    return 1;
  }

  const haystack = [
    capability.id,
    capability.title,
    capability.description,
    capability.risk,
    ...capability.requiredScopes,
    ...capability.keywords,
    ...capability.safetyNotes,
  ]
    .join(' ')
    .toLowerCase();

  return query
    .split(/\s+/)
    .filter(Boolean)
    .reduce((score, term) => score + (haystack.includes(term) ? 1 : 0), 0);
}
