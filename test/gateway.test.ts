import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redactSecrets } from '../src/errors.js';
import { callerPseudonym } from '../src/pleo/audit.js';
import {
  createPleoGateway,
  GatewayConfigError,
  pleoGatewayTools,
  pleoToolCatalog,
  type GatewayJsonObject,
} from '../src/gateway.js';
import { registerPleoTools } from '../src/tools/pleo.js';
import { PleoClient } from '../src/pleo/client.js';

const KEY = 'tenant-a-key-0123456789abcdef';
const OTHER = 'tenant-b-key-fedcba9876543210';
const BASE = 'https://pleo.example.test';
const COMPANY = '3f1c2a4e-5b6d-4c7e-8f90-1a2b3c4d5e6f';

const basic = (key: string) => `Basic ${Buffer.from(`${key}:`, 'utf8').toString('base64')}`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pleo-gateway-'));
  vi.unstubAllEnvs();
  // The MCP server's variables, set as a shared process would have them: an embedded instance must ignore them.
  vi.stubEnv('PLEO_API_KEY', 'env-key-must-not-be-used-000000');
  vi.stubEnv('PLEO_ACCESS_TOKEN', 'env-token-must-not-be-used-0000');
  vi.stubEnv('PLEO_BASE_URL', 'https://env-base.example.test');
  vi.stubEnv('PLEO_ENABLE_WRITES', '');
  vi.stubEnv('PLEO_AUDIT_LOG', '');
  vi.stubEnv('PLEO_POLICY_PATH', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function okFetch() {
  return vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ id: 'c1', name: 'Testfirma ApS' }] }));
}

function sink() {
  const records: Array<Record<string, unknown>> = [];
  return { records, audit: (record: Readonly<Record<string, unknown>>) => void records.push({ ...record }) };
}

const ID = '4b2d6c8e-1a3f-4e5d-9c7b-2f1e0d9c8b7a';
const RECEIPT = 'JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PAo=';

/** A valid minimal input per gateway tool. */
const MINIMAL_INPUT: Record<string, GatewayJsonObject> = {
  search_capabilities: {},
  check_connection: {},
  introspect_auth: {},
  search_companies: {},
  search_employees: {},
  search_vendors: { companyId: COMPANY },
  list_export_jobs: {},
  list_export_items: {},
  get_company: { companyId: COMPANY },
  get_company_balance: { companyId: COMPANY },
  get_employee: { employeeId: ID },
  get_vendor: { vendorId: ID },
  search_accounts: { companyId: COMPANY },
  search_tax_codes: { companyId: COMPANY },
  list_bookkeeping_categories: { companyId: COMPANY },
  search_accounting_entries: { companyId: COMPANY },
  get_accounting_entry: { accountingEntryId: ID },
  search_receipts: { companyId: COMPANY },
  get_receipt: { accountingEntryId: ID, receiptId: ID },
  list_tag_groups: { companyId: COMPANY },
  search_tags: { companyId: COMPANY },
  get_tag_group_usage: { groupId: ID },
  search_teams: { companyId: COMPANY },
  get_team: { teamId: ID },
  get_export_job: { jobId: ID },
  list_export_job_items: { jobId: ID },
  get_export_job_item: { companyId: COMPANY, accountingEntryId: ID },
  expense_summary: { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['account'] },
  expense_summary_by_employee: { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' },
  expenses_missing_receipts: { companyId: COMPANY },
  month_end_status: { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' },
  create_vendor: { companyId: COMPANY, name: 'Leverandør ApS', defaultCurrency: 'DKK' },
  update_vendor: { vendorId: ID, name: 'Leverandør A/S' },
  archive_vendor: { vendorId: ID },
  activate_vendor: { vendorId: ID },
  create_tag_group: { companyId: COMPANY, name: 'Projekter', code: 'PRJ' },
  update_tag_group: { groupId: ID, name: 'Projekter 2027' },
  delete_tag_group: { groupId: ID },
  create_tag: { groupId: ID, code: 'P-100', name: 'Nyt lager' },
  update_tag: { tagId: ID, name: 'Nyt lager, fase 2' },
  archive_tags: { companyId: COMPANY, tagIds: [ID] },
  delete_tag: { tagId: ID },
  attach_receipt: {
    amount: 12500,
    currency: 'DKK',
    cardLastFourDigits: '1234',
    merchantName: 'Kontorforsyning',
    performedAt: '2026-11-20T10:00:00Z',
    receipts: [RECEIPT],
  },
  create_team: { companyId: COMPANY, name: 'Salg' },
  update_team: { teamId: ID, name: 'Salg Øst' },
  add_team_members: { teamId: ID, employeeIds: [ID] },
  remove_team_member: { teamId: ID, employeeId: ID },
  delete_team: { teamId: ID },
  create_export_job: { companyId: COMPANY, accountingEntryIds: [ID] },
  report_export_job: { jobId: ID, event: 'started' },
  update_export_job_items: { jobId: ID, items: [{ accountingEntryId: ID, status: 'successful' }] },
  create_account: { companyId: COMPANY, externalId: '1000', name: 'Kontorartikler' },
  update_account: { accountId: ID, name: 'Kontorartikler og tryksager' },
  delete_account: { accountId: ID },
  create_tax_code: { companyId: COMPANY, name: 'Indgående moms', rate: 25, type: 'inclusive' },
  update_tax_code: { taxCodeId: ID, companyId: COMPANY, name: 'Indgående moms', rate: 25, type: 'inclusive' },
  delete_tax_code: { taxCodeId: ID },
  create_bookkeeping_category: { companyId: COMPANY, name: 'Software', categoryGroupId: ID },
  update_bookkeeping_category: { categoryId: ID, name: 'Software', categoryGroupId: ID },
  delete_employee: { employeeId: ID },
  create_vendors: { items: [{ companyId: COMPANY, name: 'Kontorforsyning', defaultCurrency: 'DKK' }] },
  update_vendors: { items: [{ vendorId: ID, country: 'DK' }] },
  create_tags: { items: [{ groupId: ID, code: 'P-101' }] },
  update_tags: { items: [{ tagId: ID, name: 'Nyt lager, fase 3' }] },
  attach_receipts: {
    items: [
      {
        amount: 12500,
        currency: 'DKK',
        cardLastFourDigits: '1234',
        merchantName: 'Kontorforsyning',
        performedAt: '2026-11-20T10:00:00Z',
        receipts: [RECEIPT],
      },
    ],
  },
};

/** The risk of every gateway tool, in catalog order. */
const RISKS: Array<[string, string]> = [
  ['search_capabilities', 'read'],
  ['check_connection', 'read'],
  ['introspect_auth', 'read'],
  ['search_companies', 'read'],
  ['search_employees', 'read'],
  ['search_vendors', 'read'],
  ['list_export_jobs', 'read'],
  ['list_export_items', 'read'],
  ['get_company', 'read'],
  ['get_company_balance', 'read'],
  ['get_employee', 'read'],
  ['get_vendor', 'read'],
  ['search_accounts', 'read'],
  ['search_tax_codes', 'read'],
  ['list_bookkeeping_categories', 'read'],
  ['search_accounting_entries', 'read'],
  ['get_accounting_entry', 'read'],
  ['search_receipts', 'read'],
  ['get_receipt', 'read'],
  ['list_tag_groups', 'read'],
  ['search_tags', 'read'],
  ['get_tag_group_usage', 'read'],
  ['search_teams', 'read'],
  ['get_team', 'read'],
  ['get_export_job', 'read'],
  ['list_export_job_items', 'read'],
  ['get_export_job_item', 'read'],
  ['expense_summary', 'read'],
  ['expense_summary_by_employee', 'read'],
  ['expenses_missing_receipts', 'read'],
  ['month_end_status', 'read'],
  ['create_vendor', 'write'],
  ['update_vendor', 'write'],
  ['archive_vendor', 'write'],
  ['activate_vendor', 'write'],
  ['create_tag_group', 'write'],
  ['update_tag_group', 'write'],
  ['delete_tag_group', 'destructive'],
  ['create_tag', 'write'],
  ['update_tag', 'write'],
  ['archive_tags', 'write'],
  ['delete_tag', 'destructive'],
  ['attach_receipt', 'write'],
  ['create_team', 'write'],
  ['update_team', 'write'],
  ['add_team_members', 'write'],
  ['remove_team_member', 'write'],
  ['delete_team', 'destructive'],
  ['create_export_job', 'write'],
  ['report_export_job', 'write'],
  ['update_export_job_items', 'write'],
  ['create_account', 'write'],
  ['update_account', 'write'],
  ['delete_account', 'destructive'],
  ['create_tax_code', 'write'],
  ['update_tax_code', 'write'],
  ['delete_tax_code', 'destructive'],
  ['create_bookkeeping_category', 'write'],
  ['update_bookkeeping_category', 'write'],
  ['delete_employee', 'destructive'],
  ['create_vendors', 'write'],
  ['update_vendors', 'write'],
  ['create_tags', 'write'],
  ['update_tags', 'write'],
  ['attach_receipts', 'write'],
];

/** Pleo's answers as the change tools read them: a tag names its group, a usage lists no use, a search finds nothing. */
function pleoLike(url: string | URL | Request, init?: RequestInit): Response {
  const path = new URL(String(url)).pathname;
  if (path.endsWith('/usage')) return jsonResponse({ data: { usages: [{ id: ID, count: 0 }] } });
  // One record read by id: it names itself, its company and its group, as the deletions check.
  if ((init?.method ?? 'GET') === 'GET' && new RegExp(`/${ID}$`).test(path)) {
    return jsonResponse({ data: { id: ID, companyId: COMPANY, groupId: ID, code: 'P-100', archived: false } });
  }
  return jsonResponse({ data: [] });
}

describe('Pleo gateway surface', () => {
  it('keeps the tool set: reads enabled by default, changes not', () => {
    expect(pleoGatewayTools.map(tool => [tool.name, tool.riskLevel])).toEqual(RISKS);
    for (const tool of pleoGatewayTools) expect(tool.enabledByDefault, tool.name).toBe(tool.riskLevel === 'read');
    expect(Object.keys(MINIMAL_INPUT)).toEqual(pleoGatewayTools.map(tool => tool.name));
  });

  it('has a deeply frozen catalog with the upstream requests and the broad mark', () => {
    expect(Object.isFrozen(pleoToolCatalog)).toBe(true);
    for (const entry of pleoToolCatalog) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry.inputSchema)).toBe(true);
      expect(Object.isFrozen(entry.upstream)).toBe(true);
      for (const op of entry.upstream) expect(Object.isFrozen(op)).toBe(true);
      expect(entry.broad).toBe(false);
      expect(entry.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    }
    expect(pleoToolCatalog.map(entry => entry.name)).toEqual(pleoGatewayTools.map(tool => tool.name));
    expect(pleoToolCatalog.map(entry => [entry.name, entry.upstream.map(op => `${op.method} ${op.path}`)]).slice(0, 8)).toEqual([
      ['search_capabilities', []],
      ['check_connection', ['GET /v1/introspect']],
      ['introspect_auth', ['GET /v1/introspect']],
      ['search_companies', ['GET /v1/companies']],
      ['search_employees', ['GET /v2/employees']],
      ['search_vendors', ['POST /v1/vendors:search']],
      ['list_export_jobs', ['GET /v3/export-jobs']],
      ['list_export_items', ['GET /v3/export-items']],
    ]);
    // Every tool but the search calls Pleo, and only a change makes a request that is not a read.
    for (const entry of pleoToolCatalog.slice(1)) {
      expect(entry.upstream.length, entry.name).toBeGreaterThan(0);
      if (entry.riskLevel === 'read') {
        for (const op of entry.upstream) expect(op.method === 'GET' || op.path.endsWith(':search'), entry.name).toBe(true);
      }
    }
    expect(() => {
      (pleoToolCatalog[0] as { broad: boolean }).broad = true;
    }).toThrow();
    expect(() => {
      (pleoToolCatalog[1]!.upstream as unknown as GatewayJsonObject[]).push({ method: 'GET', path: '/v1/expenses' });
    }).toThrow();
  });

  it('matches the registered handlers: every catalog entry is a registered MCP tool', () => {
    const registered = new Set<string>();
    registerPleoTools(
      { registerTool: (name: string) => void registered.add(name) } as never,
      new PleoClient({ apiKey: 'schema-only-key', credentialEnv: {}, timeoutMs: 1 }),
    );
    for (const entry of pleoToolCatalog) expect(registered.has(`pleo_${entry.name}`), entry.name).toBe(true);
    // The free REST read and the prepare/commit pair are registered on the MCP server but are not in the gateway.
    for (const name of ['rest_read', 'prepare_request', 'commit_prepared_request']) {
      expect(registered.has(`pleo_${name}`)).toBe(true);
      expect(pleoToolCatalog.map(entry => entry.name)).not.toContain(name);
    }
    const vendors = pleoToolCatalog.find(entry => entry.name === 'search_vendors')!;
    expect(vendors.inputSchema).toMatchObject({ required: ['companyId'] });
    expect(Object.keys(vendors.inputSchema.properties as object)).toEqual(
      expect.arrayContaining(['companyId', 'name', 'codes', 'states', 'limit', 'after']),
    );
  });
});

describe('Pleo gateway credentials', () => {
  it('requires apiKey and never reads PLEO_API_KEY or PLEO_ACCESS_TOKEN', () => {
    expect(() => createPleoGateway({} as never)).toThrow(GatewayConfigError);
    expect(() => createPleoGateway(undefined as never)).toThrow(/requires options\.apiKey/);
    expect(() => createPleoGateway({ apiKey: '   ' })).toThrow(GatewayConfigError);
  });

  it('admits keys only of printable ASCII and at least 16 characters, before anything is sent', () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(() => createPleoGateway({ apiKey: 'short7!', fetchImpl })).toThrow(/key was refused/);
    expect(() => createPleoGateway({ apiKey: '123456789012345', fetchImpl })).toThrow(/key was refused/);
    expect(() => createPleoGateway({ apiKey: 'Zq7pX2vK9mWb4TnRé', fetchImpl })).toThrow(/key was refused/);
    expect(() => createPleoGateway({ apiKey: 'Zq7pX2 vK9mWb4TnR8y', fetchImpl })).toThrow(/key was refused/);
    expect(() => createPleoGateway({ apiKey: 'Zq7pXsearch_vendors2vK', fetchImpl })).toThrow(/key was refused/);
    expect(() => createPleoGateway({ apiKey: '1234567890123456', fetchImpl })).not.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses with a fixed text that holds no piece of the key, as a sealed error', () => {
    const key = 'Zq7pXsearch_vendors2vK';
    let caught: Error | undefined;
    try {
      createPleoGateway({ apiKey: key });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeInstanceOf(GatewayConfigError);
    expect(caught!.stack).toBe(`${caught!.name}: ${caught!.message}`);
    expect((caught as { cause?: unknown }).cause).toBeUndefined();
    for (let i = 0; i + 6 <= key.length; i += 1) expect(caught!.message).not.toContain(key.slice(i, i + 6));
  });

  it('uses the Pleo API with Basic auth of its own key, never the PLEO_* environment', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ authMethod: 'API_KEY' }));
    const gateway = createPleoGateway({ apiKey: KEY, fetchImpl });

    const result = await gateway.callTool('check_connection');

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: true, introspection: { authMethod: 'API_KEY' } });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('https://external.pleo.io/v1/introspect');
    expect(init?.headers).toMatchObject({ Authorization: basic(KEY) });
    expect(JSON.stringify(init?.headers)).not.toContain('Bearer');
  });

  it('drops an access token a host passes anyway: the gateway has no OAuth path', async () => {
    const fetchImpl = okFetch();
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl, accessToken: 'host-oauth-token-000' } as never);
    await gateway.callTool('search_companies');
    expect(fetchImpl.mock.calls[0]![1]?.headers).toMatchObject({ Authorization: basic(KEY) });
  });

  it('accepts names with or without the prefix', async () => {
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl: okFetch() });
    await expect(gateway.callTool('pleo_check_connection')).resolves.not.toHaveProperty('isError');
  });
});

describe('Pleo gateway upstream requests', () => {
  it('sends only the requests the catalog declares for each tool', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      seen.push(`${init?.method ?? 'GET'} ${decodeURIComponent(new URL(String(url)).pathname)}`);
      return pleoLike(url, init);
    });
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl, policy: { enableWrites: true } });

    for (const entry of pleoToolCatalog) {
      seen.length = 0;
      const result = await gateway.callTool(entry.name, MINIMAL_INPUT[entry.name]);
      expect(result.isError, entry.name).toBeUndefined();
      const declared = entry.upstream.map(op => `${op.method} ${op.path}`);
      // A tool with a fixed answer form makes the requests its data needs (names only for what it found); every other
      // tool makes each declared request once.
      if (entry.outputSchema) expect(seen.length, entry.name).toBeGreaterThan(0);
      else expect(seen.length, entry.name).toBe(declared.length);
      for (const request of seen) expect(declared, entry.name).toContain(request.replace(new RegExp(`${ID}|${COMPANY}`, 'g'), ':id'));
    }
  });

  it('lists only the tools the instance offers in search_capabilities', async () => {
    const gateway = createPleoGateway({
      apiKey: KEY,
      baseUrl: BASE,
      fetchImpl: vi.fn<typeof fetch>(),
      policy: { disabledTools: ['list_export_items'] },
    });
    const result = await gateway.callTool('search_capabilities', { limit: 100 });
    const ids = (result.structuredContent as Array<{ id: string }>).map(entry => entry.id).sort();
    expect(ids).toEqual(
      pleoGatewayTools
        .map(tool => `pleo_${tool.name}`)
        .filter(name => name !== 'pleo_list_export_items')
        .sort(),
    );
  });
});

describe('Pleo gateway input', () => {
  it('validates input with the tool schema before anything is sent, and refuses unknown fields', async () => {
    const fetchImpl = okFetch();
    const { records, audit } = sink();
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl, policy: { audit } });

    for (const [tool, input] of [
      ['search_vendors', {}],
      ['search_vendors', { companyId: 'not-a-uuid' }],
      ['search_employees', { apiKey: 'smuggled' }],
      ['check_connection', { anything: true }],
      ['list_export_jobs', { status: 'whatever' }],
    ] as const) {
      const result = await gateway.callTool(tool, input as never);
      expect(result.isError, tool).toBe(true);
      expect(result.content[0]?.text, tool).toMatch(/^Invalid input for /);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(records.map(record => [record.action, record.reason])).toEqual(
      Array.from({ length: 5 }, () => ['rejected', 'invalid input']),
    );
  });

  it('returns an error for unsupported tools, also for MCP server tools outside the gateway', async () => {
    const fetchImpl = okFetch();
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl });

    await expect(gateway.callTool('unknown_tool')).resolves.toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'Unsupported Pleo gateway tool.' }],
    });
    for (const name of ['rest_read', 'prepare_request', 'commit_prepared_request', 'get_company']) {
      const result = await gateway.callTool(name, { path: '/v1/companies' });
      expect(result.isError, name).toBe(true);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('Pleo gateway policy', () => {
  it('under a host policy reads no policy or audit variables', async () => {
    const auditFile = join(dir, 'audit.jsonl');
    vi.stubEnv('PLEO_ENABLE_WRITES', 'true');
    vi.stubEnv('PLEO_AUDIT_LOG', auditFile);
    vi.stubEnv('PLEO_POLICY_PATH', join(dir, 'missing-policy.json'));
    const { records, audit } = sink();
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl: okFetch(), policy: { audit } });

    const result = await gateway.callTool('search_companies', {}, { caller: 'person-1', requestId: 'call-1' });

    expect(result.isError).toBeUndefined();
    expect(existsSync(auditFile)).toBe(false);
    // The caller only as a pseudonym, and the request id our own, the same for the call's records.
    expect(records.map(record => [record.tool, record.action, record.caller])).toEqual([
      ['pleo_search_companies', 'start', callerPseudonym('person-1')],
      ['pleo_search_companies', 'finish', callerPseudonym('person-1')],
    ]);
    expect(records[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(records[1]?.requestId).toBe(records[0]?.requestId);
    expect(JSON.stringify(records)).not.toMatch(/person-1|call-1/);
  });

  it('without a host policy uses the environment, like the MCP server', async () => {
    const auditFile = join(dir, 'audit.jsonl');
    vi.stubEnv('PLEO_AUDIT_LOG', auditFile);
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl: okFetch() });
    await gateway.callTool('search_companies');
    expect(existsSync(auditFile)).toBe(true);
  });

  it('leaves out and refuses the tools the host disables, and refuses an unknown tool in the policy', async () => {
    const fetchImpl = okFetch();
    const { records, audit } = sink();
    const gateway = createPleoGateway({
      apiKey: KEY,
      baseUrl: BASE,
      fetchImpl,
      policy: { disabledTools: ['check_connection', 'pleo_list_export_items'], audit },
    });

    expect(gateway.tools.map(tool => tool.name)).not.toContain('check_connection');
    expect(gateway.tools.map(tool => tool.name)).not.toContain('list_export_items');
    expect(gateway.tools).toHaveLength(pleoGatewayTools.length - 2);
    const result = await gateway.callTool('check_connection');
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('disabled on this instance by the embedding host');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(records.map(record => record.action)).toEqual(['policy_denied']);

    expect(() => createPleoGateway({ apiKey: KEY, policy: { disabledTools: ['rest_read'] } })).toThrow(
      GatewayConfigError,
    );
    expect(() => createPleoGateway({ apiKey: KEY, policy: { enableWrites: 'yes' as never } })).toThrow(
      GatewayConfigError,
    );
    expect(() => createPleoGateway({ apiKey: KEY, policy: { audit: 'file' as never } })).toThrow(GatewayConfigError);
  });

  it('does not run a tool whose start record the sink refuses', async () => {
    const fetchImpl = okFetch();
    const gateway = createPleoGateway({
      apiKey: KEY,
      baseUrl: BASE,
      fetchImpl,
      policy: {
        audit: () => {
          throw new Error('sink down');
        },
      },
    });
    const result = await gateway.callTool('search_companies');
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('Pleo gateway results', () => {
  it('puts the summary, then the data as compact JSON, in the text block, exactly the structured content', async () => {
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl: okFetch() });
    const result = await gateway.callTool('search_companies', { limit: 5 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ data: [{ id: 'c1', name: 'Testfirma ApS' }] });
    expect(result.content).toHaveLength(1);
    const [summary, data, ...rest] = result.content[0]!.text.split('\n\n');
    expect(summary).toBe('Pleo companies.');
    expect(rest).toEqual([]);
    expect(data).toBe(JSON.stringify(result.structuredContent));
  });

  it('redacts the key from values, object keys, numbers and the Basic credential, in text and data', async () => {
    const numeric = '8273645190827364';
    const echo = (key: string) =>
      vi.fn<typeof fetch>(async () =>
        jsonResponse({
          data: [
            { id: 'e1', note: `key ${key}`, [`k-${key}`]: 'value', header: basic(key), piece: key.slice(3, 12) },
            { id: 'e2', number: Number(key) },
          ],
        }),
      );
    for (const key of [KEY, numeric]) {
      const gateway = createPleoGateway({ apiKey: key, baseUrl: BASE, fetchImpl: echo(key) });
      const result = await gateway.callTool('search_employees');
      expect(result.isError, key).toBeUndefined();
      const everything = JSON.stringify(result);
      for (const secret of [key, key.slice(3, 12), basic(key).slice(6)]) expect(everything, key).not.toContain(secret);
      expect(everything).toContain('‹redacted›');
      const [, data] = result.content[0]!.text.split('\n\n');
      expect(JSON.parse(data!)).toEqual(result.structuredContent);
    }
  });

  it('reduces failures nested in a successful answer to the status and our own text', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: [
          { id: 'j1', status: 'completed' },
          { id: 'j2', error: { message: 'Vendor diagnostic text' } },
          { id: 'j3', status: 502, detail: 'Vendor diagnostic text' },
        ],
        errors: [{ code: 'Vendor diagnostic text', status: 409 }],
      }),
    );
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl });
    const result = await gateway.callTool('list_export_jobs');
    expect(result.structuredContent).toEqual({
      data: [
        { id: 'j1', status: 'completed' },
        { error: 'Pleo reported a failure.' },
        { status: 502, error: 'Pleo reported a failure with HTTP 502.' },
      ],
      errors: [{ status: 409, message: 'Pleo reported a failure with HTTP 409.' }],
    });
    expect(JSON.stringify(result)).not.toContain('Vendor diagnostic');
  });
});

describe('Pleo gateway errors', () => {
  it('starts with the HTTP status in our own text and never carries the Pleo body', async () => {
    for (const [status, hint] of [
      [400, undefined],
      [401, 'The Pleo API key was rejected'],
      [403, 'no access'],
      [404, 'Pleo found nothing'],
      [429, 'throttling'],
      [500, undefined],
    ] as const) {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        jsonResponse({ message: `Vendor diagnostic for ${KEY}`, errors: ['Vendor diagnostic'] }, status, {
          'retry-after': '12',
          'x-request-id': 'vendor-request-id',
        }),
      );
      const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl });
      const result = await gateway.callTool('search_companies');
      expect(result.isError, String(status)).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      const text = result.content[0]!.text;
      expect(text.startsWith(`Pleo API request failed with HTTP ${status}`), text).toBe(true);
      if (hint) expect(text).toContain(hint);
      expect(text).toContain('retry-after=12s');
      expect(text).not.toContain('Vendor diagnostic');
      expect(text).not.toContain('vendor-request-id');
      expect(text).not.toContain(KEY);
    }
  });

  it('refuses redirects and network failures in our own words, without the address or the cause', async () => {
    const redirect = createPleoGateway({
      apiKey: KEY,
      baseUrl: BASE,
      fetchImpl: vi.fn<typeof fetch>(
        async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/x' } }),
      ),
    });
    const redirected = await redirect.callTool('search_companies');
    expect(redirected.content[0]!.text).toMatch(/^Pleo API responded with a redirect \(HTTP 302\)/);
    expect(redirected.content[0]!.text).not.toContain('elsewhere');

    const network = createPleoGateway({
      apiKey: KEY,
      baseUrl: BASE,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error(`connect to ${BASE} failed`), { code: 'ECONNREFUSED' }),
        });
      }),
    });
    const failed = await network.callTool('search_companies');
    expect(failed.content[0]!.text).toBe('Network error calling the Pleo API (GET) (ECONNREFUSED).');
  });

  it('does not quote a refused base URL', () => {
    let caught: Error | undefined;
    try {
      createPleoGateway({ apiKey: KEY, baseUrl: 'http://pleo.example.test/secret-path' });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeInstanceOf(GatewayConfigError);
    expect(caught!.message).not.toContain('secret-path');
  });
});

describe('Pleo gateway redaction and call scopes', () => {
  it('redacts the key from every audit record field', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(`key ${KEY} rejected`, { status: 401 }));
    const { records, audit } = sink();
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl, policy: { audit } });

    const result = await gateway.callTool('check_connection', {}, { caller: `person ${KEY}`, requestId: KEY });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(records.length).toBeGreaterThan(0);
    expect(JSON.stringify(records)).not.toContain(KEY);
    expect(records[0]?.caller).toMatch(/^hmac:[0-9a-f]{16}$/);
  });

  it('redacts an unknown tool name before cutting it short, so no part of the key is left', async () => {
    const { records, audit } = sink();
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl: okFetch(), policy: { audit } });

    const result = await gateway.callTool(`${'x'.repeat(90)}${KEY}`);

    const everything = JSON.stringify([result, records]);
    for (const piece of [KEY, KEY.slice(0, 10), KEY.slice(0, 8)]) expect(everything).not.toContain(piece);
    expect(records.map(record => [record.action, record.reason])).toEqual([['rejected', 'unsupported tool']]);
  });

  it('keeps no process-wide registry: an instance key is not redacted outside its calls', async () => {
    const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl: okFetch() });
    await gateway.callTool('check_connection');
    expect(redactSecrets(`plain ${KEY}`)).toBe(`plain ${KEY}`);
  });

  it('keeps two tenants apart when they call at the same time', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const seen: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const authorization = String((init?.headers as Record<string, string>).Authorization);
      seen.push(authorization);
      await gate;
      // Pleo echoing the credential it received, in the data.
      return jsonResponse({
        data: [{ received: authorization, key: Buffer.from(authorization.slice(6), 'base64').toString() }],
      });
    });
    const a = sink();
    const b = sink();
    const gatewayA = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl, policy: { audit: a.audit } });
    const gatewayB = createPleoGateway({ apiKey: OTHER, baseUrl: BASE, fetchImpl, policy: { audit: b.audit } });

    const both = Promise.all([
      gatewayA.callTool('search_companies', {}, { caller: 'a' }),
      gatewayB.callTool('search_companies', {}, { caller: 'b' }),
    ]);
    for (let i = 0; i < 50 && seen.length < 2; i += 1) await new Promise(resolve => setImmediate(resolve));
    expect(seen.sort()).toEqual([basic(KEY), basic(OTHER)].sort());
    release();
    const [ra, rb] = await both;

    for (const [result, own] of [
      [ra, KEY],
      [rb, OTHER],
    ] as const) {
      expect(result.isError).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(own);
      expect(JSON.stringify(result)).not.toContain(basic(own).slice(6));
    }
    expect(a.records.every(record => record.caller === callerPseudonym('a'))).toBe(true);
    expect(b.records.every(record => record.caller === callerPseudonym('b'))).toBe(true);
    expect(JSON.stringify(a.records)).not.toContain(KEY);
    expect(JSON.stringify(b.records)).not.toContain(OTHER);
  });

  it('runs a call made from inside another instance’s sink under its own scope, not the outer policy', async () => {
    const outer = sink();
    const innerFetch = okFetch();
    const inner = createPleoGateway({ apiKey: OTHER, baseUrl: BASE, fetchImpl: innerFetch });
    let innerResult: unknown;
    const gateway = createPleoGateway({
      apiKey: KEY,
      baseUrl: BASE,
      fetchImpl: okFetch(),
      policy: {
        disabledTools: ['search_companies'],
        audit: async record => {
          outer.audit(record);
          if (record.action === 'start' && innerResult === undefined) {
            innerResult = 'pending';
            innerResult = await inner.callTool('search_companies', {}, { caller: 'inner' });
          }
        },
      },
    });

    await gateway.callTool('check_connection', {}, { caller: 'outer' });

    // The inner instance has no policy: search_companies, disabled on the outer one, runs there.
    expect(innerResult).toMatchObject({ structuredContent: { data: [{ id: 'c1' }] } });
    expect(innerFetch).toHaveBeenCalledOnce();
    expect(outer.records.map(record => record.caller)).toEqual([callerPseudonym('outer'), callerPseudonym('outer')]);
  });
});
