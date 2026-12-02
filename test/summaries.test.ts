// The summarising tools and the fixed answer form of search_accounting_entries, against a fake Pleo with made-up data.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPleoGateway, pleoToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { PleoClient } from '../src/pleo/client.js';
import { createServer } from '../src/server.js';
import { humanAmount } from '../src/tools/pleo-summaries.js';

const KEY = 'tenant-a-key-0123456789abcdef';
const BASE = 'https://pleo.example.test';
const COMPANY = '3f1c2a4e-5b6d-4c7e-8f90-1a2b3c4d5e6f';
const ZERO = '00000000-0000-0000-0000-000000000000';

const id = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ACCOUNT_TRAVEL = id('aaaaaaaa', 1);
const ACCOUNT_OFFICE = id('aaaaaaaa', 2);
const TEAM_SALES = id('bbbbbbbb', 1);
const TEAM_OPS = id('bbbbbbbb', 2);
const IDA = id('cccccccc', 1);
const BO = id('cccccccc', 2);
const GONE = id('cccccccc', 3);
const PROJECTS = id('dddddddd', 1);
const HARBOUR = id('dddddddd', 2);
const JOB = id('eeeeeeee', 1);
const VAT_FULL = id('abababab', 1);

type Row = Record<string, unknown>;
let counter = 0;

function entry(fields: Row = {}): Row {
  counter += 1;
  const minors = typeof fields.minors === 'number' ? fields.minors : 10_000;
  const { minors: _minors, ...rest } = fields;
  return {
    id: id('ffffffff', counter),
    companyId: COMPANY,
    family: 'CARD_PURCHASE',
    subFamily: 'ONLINE',
    status: 'COMPLETED',
    reviewStatus: 'OK',
    exportStatus: 'EXPORTED',
    performedAt: '2026-10-05T10:00:00Z',
    bookkeepingDate: '2026-10-05T00:00:00Z',
    settledAt: '2026-10-06T00:00:00Z',
    transactionValue: { minors, currency: 'DKK' },
    totalBillValue: { minors, currency: 'DKK' },
    merchant: { name: 'Togbutikken' },
    employeeId: IDA,
    teamId: TEAM_SALES,
    accountId: ACCOUNT_TRAVEL,
    receiptIds: [id('99999999', counter)],
    tags: [],
    splitItems: [],
    attendees: [],
    createdAt: '2026-10-05T10:00:00Z',
    updatedAt: '2026-10-05T10:00:00Z',
    ...rest,
  };
}

function json(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function within(value: unknown, start: unknown, end: unknown): boolean {
  if (typeof value !== 'string') return false;
  const at = Date.parse(value);
  return (typeof start !== 'string' || at >= Date.parse(start)) && (typeof end !== 'string' || at <= Date.parse(end));
}

/** Pleo's search as far as these tests need it: the filters the tools send, and cursor pages. */
function matches(row: Row, body: Row): boolean {
  const has = (list: unknown, value: unknown) => !Array.isArray(list) || list.includes(value);
  if (body.performedAtStart || body.performedAtEnd) {
    if (!within(row.performedAt, body.performedAtStart, body.performedAtEnd)) return false;
  }
  if (body.bookkeepingDateStart || body.bookkeepingDateEnd) {
    if (!within(row.bookkeepingDate, body.bookkeepingDateStart, body.bookkeepingDateEnd)) return false;
  }
  if (body.hasBookkeepingDate === false && typeof row.bookkeepingDate === 'string') return false;
  if (!has(body.status, row.status) || !has(body.reviewStatus, row.reviewStatus) || !has(body.families, row.family)) return false;
  if (!has(body.teamIds, row.teamId) || !has(body.exportStatus, row.exportStatus)) return false;
  if (Array.isArray(body.tagRowIds) && !(row.tags as Row[]).some(tag => (body.tagRowIds as unknown[]).includes(tag.tagId))) return false;
  return true;
}

function page(rows: Row[], url: URL): Response {
  const limit = Number(url.searchParams.get('limit') ?? 20);
  const start = Number(url.searchParams.get('after') ?? 0);
  const slice = rows.slice(start, start + limit);
  const more = start + limit < rows.length;
  return json({ data: slice, pagination: { hasNextPage: more, hasPreviousPage: start > 0, endCursor: more ? String(start + limit) : undefined } });
}

interface Fake {
  entries?: Row[];
  jobs?: Row[];
  failedItems?: Row[];
  /** Answers a request before the fake does, for throttling and odd answers. */
  before?: (method: string, path: string) => Response | undefined;
}

function fakePleo(fake: Fake) {
  const calls: Array<{ method: string; path: string; url: URL; body: Row }> = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname);
    const body = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
    calls.push({ method, path, url, body });
    const early = fake.before?.(method, path);
    if (early) return early;
    if (method === 'POST' && path === '/v1/accounting-entries:search') {
      return page((fake.entries ?? []).filter(row => matches(row, body)), url);
    }
    if (method === 'GET' && path === '/v2/employees') {
      return page(
        [
          { id: IDA, companyId: COMPANY, firstName: 'Ida', lastName: 'Testesen', email: 'ida@firma.example', isDeleted: false },
          { id: BO, companyId: COMPANY, firstName: 'Bo', lastName: 'Prøvesen', email: 'bo@firma.example', isDeleted: false },
          { id: GONE, companyId: COMPANY, firstName: 'Tidligere', lastName: 'Ansat', email: '__x1__old@firma.example', isDeleted: true },
        ],
        url,
      );
    }
    if (method === 'GET' && path === '/v1/teams') {
      return page([{ id: TEAM_SALES, name: 'Salg' }, { id: TEAM_OPS, name: 'Drift' }], url);
    }
    if (method === 'POST' && path === '/v0/tags:search') {
      return page([{ id: HARBOUR, groupId: PROJECTS, code: 'P-12', name: 'Havnegade 12', archived: false }], url);
    }
    if (method === 'GET' && path === '/v0/tag-groups') {
      return page([{ id: PROJECTS, companyId: COMPANY, code: 'PRJ', name: 'Projekter', archived: false }], url);
    }
    if (method === 'POST' && path === '/v0/tax-codes:search') {
      return page([{ id: VAT_FULL, companyId: COMPANY, code: 'I25', name: 'Købsmoms 25 %', rate: 0.25, archived: false }], url);
    }
    if (method === 'POST' && path === '/v1/chart-of-accounts:search') {
      const all = [
        { id: ACCOUNT_TRAVEL, name: 'Rejser', code: '6110', externalId: '6110', companyId: COMPANY, archived: false },
        { id: ACCOUNT_OFFICE, name: 'Kontorartikler', code: '6200', externalId: '6200', companyId: COMPANY, archived: false },
      ];
      return page(all.filter(a => !Array.isArray(body.ids) || body.ids.includes(a.id)), url);
    }
    if (method === 'GET' && path === '/v3/export-jobs') return page(fake.jobs ?? [], url);
    if (method === 'GET' && path === `/v3/export-jobs/${JOB}/items`) return page(fake.failedItems ?? [], url);
    return json({ message: 'not in the fake' }, 404);
  });
  const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl });
  return { gateway, calls, fetchImpl };
}

async function call(fake: ReturnType<typeof fakePleo>, tool: string, input: GatewayJsonObject) {
  const result = await fake.gateway.callTool(tool, input);
  if (result.isError) throw new Error(result.content[0]?.text);
  return { text: result.content[0]!.text, data: result.structuredContent as Record<string, any> };
}

beforeEach(() => {
  counter = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('search_accounting_entries', () => {
  it("sends every filter by Pleo's name and answers in the fixed form", async () => {
    const fake = fakePleo({
      entries: [
        entry({ accountId: ZERO, receiptIds: [], note: 'Kundemøde', tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] }),
        entry({ transactionValue: { minors: 5000, currency: 'EUR' }, totalBillValue: { minors: 37_300, currency: 'DKK' } }),
      ],
    });
    const { data } = await call(fake, 'search_accounting_entries', {
      companyId: COMPANY,
      settled: true,
      settledAtStart: '2026-10-01T00:00:00Z',
      settledAtEnd: '2026-10-31T23:59:59Z',
      teamIds: [TEAM_SALES],
      tagIds: [HARBOUR],
      tagGroupIdsUnset: [PROJECTS],
      taxCodeIds: [ACCOUNT_OFFICE],
      transactionValueCurrencies: ['EUR'],
      subFamilies: ['REIMBURSEMENT_TO_EMPLOYEE', 'ONLINE'],
      status: ['PENDING', 'COMPLETED'],
      reviewStatus: ['WAITING_FOR_REVIEWER'],
      sortingKeys: ['performedAt'],
      sortingOrder: ['DESC'],
      limit: 100,
    });
    const sent = fake.calls[0]!;
    expect(sent.body).toMatchObject({
      settled: true,
      settledAtStart: '2026-10-01T00:00:00Z',
      settledAtEnd: '2026-10-31T23:59:59Z',
      teamIds: [TEAM_SALES],
      tagRowIds: [HARBOUR],
      tagGroupIdsUnset: [PROJECTS],
      taxCodeIds: [ACCOUNT_OFFICE],
      transactionValueCurrencies: ['EUR'],
      subFamilies: ['REIMBURSEMENT_TO_EMPLOYEE', 'ONLINE'],
      status: ['PENDING', 'COMPLETED'],
      reviewStatus: ['WAITING_FOR_REVIEWER'],
      includeDeleted: false,
    });
    expect(sent.url.searchParams.get('limit')).toBe('100');
    expect(sent.url.searchParams.getAll('sorting_keys')).toEqual(['performedAt']);
    expect(sent.url.searchParams.getAll('sorting_order')).toEqual(['DESC']);
    expect(data).toEqual({ entries: [], hasNextPage: false, nextCursor: null });
  });

  it('gives each entry in the compact form, an all-zero account as null, and the next cursor', async () => {
    const rows = Array.from({ length: 3 }, (_, n) =>
      entry({ accountId: n === 0 ? ZERO : ACCOUNT_TRAVEL, receiptIds: n === 0 ? [] : [id('99999999', n)], note: n === 0 ? 'Kundemøde' : undefined, tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] }),
    );
    const fake = fakePleo({ entries: rows });
    const { data, text } = await call(fake, 'search_accounting_entries', { companyId: COMPANY, limit: 2 });
    expect(data.hasNextPage).toBe(true);
    expect(data.nextCursor).toBe('2');
    expect(text).toContain('2 accounting entries');
    expect(data.entries[0]).toEqual({
      id: rows[0]!.id,
      family: 'CARD_PURCHASE',
      subFamily: 'ONLINE',
      status: 'COMPLETED',
      reviewStatus: 'OK',
      exportStatus: 'EXPORTED',
      performedAt: '2026-10-05T10:00:00Z',
      settledAt: '2026-10-06T00:00:00Z',
      bookkeepingDate: '2026-10-05T00:00:00Z',
      amount: { minors: 10_000, currency: 'DKK' },
      companyAmount: { minors: 10_000, currency: 'DKK' },
      merchant: 'Togbutikken',
      employeeId: IDA,
      teamId: TEAM_SALES,
      accountId: null,
      taxCodeId: null,
      tagIds: [HARBOUR],
      receiptCount: 0,
      hasNote: true,
    });
    expect(data.entries[1].accountId).toBe(ACCOUNT_TRAVEL);
  });

  it('with withNames gives the names behind the ids, looked up only for what the page holds', async () => {
    const rows = [
      entry({ taxCodeId: VAT_FULL, tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] }),
      entry({
        employeeId: GONE,
        teamId: id('bbbbbbbb', 9),
        accountId: ZERO,
        splitItems: [{ id: id('12121212', 1), accountId: ACCOUNT_OFFICE, tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] }],
      }),
      entry({ employeeId: undefined, teamId: undefined }),
    ];
    const fake = fakePleo({ entries: rows });
    const { data } = await call(fake, 'search_accounting_entries', { companyId: COMPANY, withNames: true });
    expect(data.entries[0].names).toEqual({
      employee: 'Ida Testesen',
      team: 'Salg',
      account: '6110 Rejser',
      taxCode: 'I25 Købsmoms 25 %',
      tags: [{ tagId: HARBOUR, tagGroupId: PROJECTS, tagGroup: 'Projekter', name: 'Havnegade 12' }],
    });
    // A split entry: its tags come from the split items; an unknown team and no account.
    expect(data.entries[1].names).toEqual({
      employee: 'Tidligere Ansat',
      team: 'Unknown team',
      account: null,
      taxCode: null,
      tags: [{ tagId: HARBOUR, tagGroupId: PROJECTS, tagGroup: 'Projekter', name: 'Havnegade 12' }],
    });
    expect(data.entries[2].names).toMatchObject({ employee: null, team: null, tags: [] });
    expect(data.entries[0]).toMatchObject({ employeeId: IDA, accountId: ACCOUNT_TRAVEL });
    const accountsCall = fake.calls.find(c => c.path === '/v1/chart-of-accounts:search')!;
    expect(accountsCall.body.ids).toEqual([ACCOUNT_TRAVEL]);
    expect(fake.calls.find(c => c.path === '/v0/tags:search')!.body).toMatchObject({ tagIds: [HARBOUR], includeArchived: true });
  });

  it('without withNames asks Pleo for the entries only, and looks up nothing for an entry without ids', async () => {
    const plain = fakePleo({ entries: [entry({ tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] })] });
    const { data } = await call(plain, 'search_accounting_entries', { companyId: COMPANY });
    expect(data.entries[0]).not.toHaveProperty('names');
    expect(plain.calls.map(c => c.path)).toEqual(['/v1/accounting-entries:search']);

    const bare = fakePleo({ entries: [entry({ employeeId: undefined, teamId: undefined, accountId: ZERO })] });
    const named = await call(bare, 'search_accounting_entries', { companyId: COMPANY, withNames: true });
    expect(named.data.entries[0].names).toEqual({ employee: null, team: null, account: null, taxCode: null, tags: [] });
    expect(bare.calls.map(c => c.path)).toEqual(['/v1/accounting-entries:search']);
  });

  it('refuses unknown values, a page over 100 and mismatched sorting before calling Pleo', async () => {
    const fake = fakePleo({});
    const inputs: GatewayJsonObject[] = [
      { companyId: COMPANY, reviewStatus: ['MAYBE'] },
      { companyId: COMPANY, status: ['DONE'] },
      { companyId: COMPANY, subFamilies: ['TELEPORT'] },
      { companyId: COMPANY, sortingKeys: ['amount'] },
      { companyId: COMPANY, limit: 101 },
      { companyId: COMPANY, transactionValueCurrencies: ['kroner'] },
      { companyId: COMPANY, sortingKeys: ['performedAt', 'id'], sortingOrder: ['DESC'] },
      { companyId: COMPANY, before: 'A', after: 'B' },
    ];
    for (const input of inputs) {
      const result = await fake.gateway.callTool('search_accounting_entries', input);
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('expense_summary', () => {
  it('groups by account with names, an unassigned line, other currencies, split items and every page', async () => {
    const rows = [
      // 120 travel entries of 100.00 DKK: two pages.
      ...Array.from({ length: 120 }, () => entry({ minors: 10_000 })),
      entry({ minors: 2_500, accountId: ACCOUNT_OFFICE, merchant: { name: 'Papirhuset' } }),
      entry({ minors: 4_000, accountId: ZERO }),
      // Split: 300.00 on travel, 200.00 on office.
      entry({
        minors: 50_000,
        accountId: ZERO,
        splitItems: [
          { id: id('12121212', 1), accountId: ACCOUNT_TRAVEL, tags: [], totalBillValue: { minors: 30_000, currency: 'DKK' } },
          { id: id('12121212', 2), accountId: ACCOUNT_OFFICE, tags: [], totalBillValue: { minors: 20_000, currency: 'DKK' } },
        ],
      }),
      // No bill value, paid in EUR: counted apart, never added to DKK.
      entry({ totalBillValue: undefined, transactionValue: { minors: 9_900, currency: 'EUR' } }),
      // Left out: cancelled, and outside the period.
      entry({ status: 'CANCELLED', minors: 99_999 }),
      entry({ performedAt: '2026-09-30T23:59:59Z', minors: 77_777 }),
    ];
    const fake = fakePleo({ entries: rows });
    const { data, text } = await call(fake, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['account'] });

    const searches = fake.calls.filter(c => c.path === '/v1/accounting-entries:search');
    expect(searches).toHaveLength(2);
    expect(searches[0]!.body).toMatchObject({
      performedAtStart: '2026-10-01T00:00:00.000Z',
      performedAtEnd: '2026-10-31T23:59:59.999Z',
      status: ['DRAFT', 'PENDING', 'COMPLETED', 'COMPLETED_EXTERNALLY', 'ERROR'],
      includeDeleted: false,
    });
    expect(data.currency).toBe('DKK');
    expect(data.total).toBe(120 * 10_000 + 2_500 + 4_000 + 50_000);
    expect(data.count).toBe(123);
    expect(data.groups).toEqual([
      { key: ACCOUNT_TRAVEL, name: '6110 Rejser', total: 120 * 10_000 + 30_000, count: 121 },
      { key: ACCOUNT_OFFICE, name: '6200 Kontorartikler', total: 2_500 + 20_000, count: 2 },
    ]);
    expect(data.unassigned).toEqual({ total: 4_000, count: 1 });
    expect(data.otherCurrencies).toEqual([{ currency: 'EUR', total: 9_900, count: 1 }]);
    expect(data.complete).toBe(true);
    expect(text).toContain('12,565.00 DKK');
    // No line per employee anywhere in the answer.
    expect(JSON.stringify(data)).not.toContain(IDA);
    expect(fake.calls.some(c => c.path === '/v2/employees')).toBe(false);
  });

  it('reads only the period asked for and has no comparison with the period before', async () => {
    const fake = fakePleo({
      entries: [
        entry({ minors: 30_000, performedAt: '2026-11-10T09:00:00Z', teamId: TEAM_SALES }),
        entry({ minors: 10_000, performedAt: '2026-11-11T09:00:00Z', teamId: TEAM_OPS }),
        entry({ minors: 20_000, performedAt: '2026-10-15T09:00:00Z', teamId: TEAM_SALES }),
      ],
    });
    const { data, text } = await call(fake, 'expense_summary', { companyId: COMPANY, from: '2026-11-01', to: '2026-11-30', groupBy: ['team', 'month'] });
    expect(fake.calls.filter(c => c.path === '/v1/accounting-entries:search')).toHaveLength(1);
    expect(data.total).toBe(40_000);
    expect(data.groups).toEqual([
      { key: TEAM_SALES, name: 'Salg', total: 30_000, count: 1, subgroups: [{ key: '2026-11', name: '2026-11', total: 30_000, count: 1 }] },
      { key: TEAM_OPS, name: 'Drift', total: 10_000, count: 1, subgroups: [{ key: '2026-11', name: '2026-11', total: 10_000, count: 1 }] },
    ]);
    expect(Object.keys(data)).not.toContain('previousTotal');
    expect(Object.keys(data)).not.toContain('previousPeriod');
    expect(text).not.toContain('period before');
    for (const name of ['expense_summary', 'expense_summary_by_employee']) {
      const catalogEntry = pleoToolCatalog.find(e => e.name === name)!;
      expect(Object.keys((catalogEntry.inputSchema as Record<string, any>).properties), name).not.toContain('compareWithPrevious');
      expect(JSON.stringify(catalogEntry.outputSchema), name).not.toMatch(/previous/i);
    }
  });

  it('groups by a project tag and by merchant and family', async () => {
    const fake = fakePleo({
      entries: [
        entry({ minors: 1_000, tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }], merchant: { name: 'Byggemarked' }, family: 'OUT_OF_POCKET' }),
        entry({ minors: 2_000, tags: [], merchant: { name: 'byggemarked ' } }),
      ],
    });
    const byTag = await call(fake, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['tag'], tagGroupId: PROJECTS, tagIds: [HARBOUR] });
    expect(fake.calls.find(c => c.path === '/v1/accounting-entries:search')!.body.tagRowIds).toEqual([HARBOUR]);
    expect(byTag.data.groups).toEqual([{ key: HARBOUR, name: 'Havnegade 12', total: 1_000, count: 1 }]);
    const byMerchant = await call(fake, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['merchant', 'family'] });
    expect(byMerchant.data.groups[0]).toMatchObject({ key: 'byggemarked', name: 'Byggemarked', total: 3_000, count: 2 });
    expect(byMerchant.data.groups[0].subgroups.map((s: Row) => s.name)).toEqual(['Card purchase', 'Out-of-pocket expense']);
  });

  it('refuses employee grouping, a tag grouping without its group and an inverted period', async () => {
    const fake = fakePleo({ entries: [entry()] });
    const asks = [
      { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['employee'] },
      { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['tag'] },
      { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['team', 'team'] },
      { companyId: COMPANY, from: '2026-10-31', to: '2026-10-01', groupBy: ['team'] },
      { companyId: COMPANY, from: '1. oktober', to: '2026-10-31', groupBy: ['team'] },
    ];
    for (const input of asks) {
      const result = await fake.gateway.callTool('expense_summary', input as GatewayJsonObject);
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    const schema = pleoToolCatalog.find(e => e.name === 'expense_summary')!.inputSchema as Record<string, any>;
    expect(schema.properties.groupBy.items.enum).not.toContain('employee');
  });

  it('stops at the ceiling and says the totals are a floor', async () => {
    const fake = fakePleo({
      before: (method, path) =>
        method === 'POST' && path === '/v1/accounting-entries:search'
          ? json({ data: [entry({ minors: 100 })], pagination: { hasNextPage: true, endCursor: 'NEXT' } })
          : undefined,
    });
    const { data, text } = await call(fake, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['family'] });
    expect(fake.calls.filter(c => c.path === '/v1/accounting-entries:search')).toHaveLength(50);
    expect(data.complete).toBe(false);
    expect(data.count).toBe(50);
    expect(text).toContain('the totals are a floor');
  });

  it('asks again when Pleo throttles, and fails when it keeps doing so', async () => {
    let throttled = 0;
    const once = fakePleo({
      entries: [entry()],
      before: (method, path) => {
        if (path !== '/v1/accounting-entries:search' || throttled > 0) return undefined;
        throttled += 1;
        return json({}, 429, { 'retry-after': '0' });
      },
    });
    const { data } = await call(once, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['family'] });
    expect(data.total).toBe(10_000);
    expect(once.calls.filter(c => c.path === '/v1/accounting-entries:search')).toHaveLength(2);

    const always = fakePleo({ before: () => json({}, 429, { 'retry-after': '0' }) });
    const result = await always.gateway.callTool('expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['family'] });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('HTTP 429');
    expect(result.failure).toEqual({ httpStatus: 429 });
    expect(always.calls).toHaveLength(3);
  });
});

describe('expense_summary_by_employee', () => {
  it('gives each employee with name and total, split further by family', async () => {
    const fake = fakePleo({
      entries: [
        entry({ minors: 42_000, family: 'MILEAGE', employeeId: IDA }),
        entry({ minors: 18_000, family: 'PER_DIEM', employeeId: IDA }),
        entry({ minors: 9_000, family: 'MILEAGE', employeeId: BO }),
      ],
    });
    const { data } = await call(fake, 'expense_summary_by_employee', {
      companyId: COMPANY,
      from: '2026-10-01',
      to: '2026-10-31',
      families: ['MILEAGE', 'PER_DIEM'],
      thenBy: 'family',
    });
    expect(data.groupBy).toEqual(['employee', 'family']);
    expect(data.groups).toEqual([
      {
        key: IDA,
        name: 'Ida Testesen',
        total: 60_000,
        count: 2,
        subgroups: [
          { key: 'MILEAGE', name: 'Mileage', total: 42_000, count: 1 },
          { key: 'PER_DIEM', name: 'Per diem', total: 18_000, count: 1 },
        ],
      },
      { key: BO, name: 'Bo Prøvesen', total: 9_000, count: 1, subgroups: [{ key: 'MILEAGE', name: 'Mileage', total: 9_000, count: 1 }] },
    ]);
  });
});

describe('expenses_missing_receipts', () => {
  it('lists expenses without a receipt per employee, oldest first, with names and emails', async () => {
    const fake = fakePleo({
      entries: [
        entry({ receiptIds: [], employeeId: IDA, performedAt: '2026-11-20T10:00:00Z', minors: 1_000 }),
        entry({ receiptIds: [], employeeId: BO, performedAt: '2026-10-01T10:00:00Z', minors: 2_000, family: 'OUT_OF_POCKET' }),
        entry({ receiptIds: [], employeeId: BO, performedAt: '2026-11-01T10:00:00Z', minors: 3_000 }),
        entry({ receiptIds: [], employeeId: GONE, performedAt: '2026-11-25T10:00:00Z', minors: 500 }),
        // Has a receipt, is cancelled, or is a family that needs none.
        entry({ employeeId: IDA, performedAt: '2026-11-21T10:00:00Z' }),
        entry({ receiptIds: [], status: 'CANCELLED', performedAt: '2026-11-22T10:00:00Z' }),
        entry({ receiptIds: [], family: 'WALLET', performedAt: '2026-11-22T10:00:00Z' }),
      ],
    });
    const { data, text } = await call(fake, 'expenses_missing_receipts', { companyId: COMPANY });
    const search = fake.calls.find(c => c.path === '/v1/accounting-entries:search')!;
    expect(search.body).toMatchObject({ families: ['CARD_PURCHASE', 'OUT_OF_POCKET'], performedAtStart: '2026-09-01T00:00:00.000Z' });
    expect(data.count).toBe(4);
    expect(data.total).toBe(6_500);
    expect(data.currency).toBe('DKK');
    expect(data.byEmployee.map((e: Row) => [e.name, e.email, e.count, e.total, e.oldestDays])).toEqual([
      ['Bo Prøvesen', 'bo@firma.example', 2, 5_000, 60],
      ['Ida Testesen', 'ida@firma.example', 1, 1_000, 10],
      ['Tidligere Ansat', null, 1, 500, 5],
    ]);
    expect(data.byEmployee[0].entries.map((e: Row) => e.ageDays)).toEqual([60, 29]);
    expect(data.byEmployee[0].entries[0]).toMatchObject({ merchant: 'Togbutikken', amount: 2_000, currency: 'DKK' });
    expect(text).toContain('4 expenses without a receipt');

    const older = await call(fake, 'expenses_missing_receipts', { companyId: COMPANY, olderThanDays: 20 });
    expect(older.data.byEmployee.map((e: Row) => [e.name, e.count])).toEqual([['Bo Prøvesen', 2]]);
  });

  it('does not count an expense whose receipt is marked as lost in Pleo', async () => {
    // Pleo's Lost Receipt feature attaches a generated receipt (source LOST_RECEIPT), so the entry has a receipt id.
    const lost = entry({ receiptIds: [id('99999999', 500)], employeeId: BO, performedAt: '2026-11-02T10:00:00Z', minors: 7_000 });
    const fake = fakePleo({
      entries: [lost, entry({ receiptIds: [], employeeId: IDA, performedAt: '2026-11-03T10:00:00Z', minors: 1_000 })],
    });
    const { data } = await call(fake, 'expenses_missing_receipts', { companyId: COMPANY });
    expect(data.count).toBe(1);
    expect(data.byEmployee.map((e: Row) => e.name)).toEqual(['Ida Testesen']);
    expect(JSON.stringify(data)).not.toContain(String(lost.id));
    // The month-end check counts it the same way.
    const monthEnd = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-11-01', to: '2026-11-30', dateField: 'performedAt' });
    expect(monthEnd.data.checks.find((c: Row) => c.check === 'missing_receipt').count).toBe(1);
  });
});

describe('month_end_status', () => {
  it('counts every check with example expenses, and is not ready', async () => {
    const day = (d: number) => `2026-10-${String(d).padStart(2, '0')}T10:00:00Z`;
    const failedEntry = entry({ exportStatus: 'NOT_EXPORTED', performedAt: day(9), bookkeepingDate: day(9) });
    const fake = fakePleo({
      entries: [
        entry({ performedAt: day(2), bookkeepingDate: day(2) }),
        entry({ exportStatus: 'NOT_EXPORTED', performedAt: day(3), bookkeepingDate: day(3), minors: 1_000, tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] }),
        entry({ accountId: ZERO, performedAt: day(4), bookkeepingDate: day(4), minors: 2_000 }),
        entry({ receiptIds: [], performedAt: day(5), bookkeepingDate: day(5), minors: 3_000 }),
        entry({ tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }], performedAt: day(6), bookkeepingDate: day(6) }),
        entry({ reviewStatus: 'WAITING_FOR_TEAM_REVIEWER', performedAt: day(7), bookkeepingDate: day(7), minors: 4_000 }),
        entry({ reviewStatus: 'NOT_OK', performedAt: day(8), bookkeepingDate: day(8), minors: 5_000 }),
        failedEntry,
        // No bookkeeping date yet: found by its purchase date.
        entry({ bookkeepingDate: undefined, exportStatus: 'NOT_CREATED', performedAt: day(10), minors: 6_000, tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] }),
        // Another month.
        entry({ exportStatus: 'NOT_EXPORTED', performedAt: '2026-11-03T10:00:00Z', bookkeepingDate: '2026-11-03T10:00:00Z' }),
      ],
      jobs: [
        { id: JOB, companyId: COMPANY, status: 'completed_with_errors', createdAt: '2026-11-01T08:00:00Z' },
        { id: id('eeeeeeee', 2), companyId: COMPANY, status: 'failed', createdAt: '2026-08-01T08:00:00Z' },
      ],
      failedItems: [{ accountingEntryId: failedEntry.id, exportJobId: JOB, status: 'failed' }],
    });
    const { data, text } = await call(fake, 'month_end_status', {
      companyId: COMPANY,
      from: '2026-10-01',
      to: '2026-10-31',
      requiredTagGroupIds: [PROJECTS],
    });
    const counts = Object.fromEntries(data.checks.map((c: Row) => [c.check, c.count]));
    expect(counts).toEqual({
      not_exported: 3,
      missing_account: 1,
      missing_receipt: 1,
      missing_tag: 6,
      waiting_for_review: 1,
      rejected: 1,
      export_failed: 1,
    });
    expect(data.entries).toBe(9);
    expect(data.readyForExport).toBe(false);
    expect(data.exported).toBe(false);
    // Of the three not exported: the failed one is in the way, the other two can go.
    expect(data.exportable).toEqual({ count: 2, total: 1_000 + 6_000 });
    expect(data.onTheWay).toEqual({ count: 0, total: 0 });
    expect(data).not.toHaveProperty('ready');
    const notExported = data.checks.find((c: Row) => c.check === 'not_exported');
    expect(notExported.total).toBe(1_000 + 10_000 + 6_000);
    expect(notExported.searchFilter).toEqual({ exportStatus: ['CREATED', 'EXPORTING', 'NOT_CREATED', 'NOT_EXPORTED', 'QUEUED'] });
    expect(notExported.examples[0]).toEqual({ accountingEntryId: expect.any(String), performedAt: day(3), merchant: 'Togbutikken', amount: 1_000, currency: 'DKK' });
    expect(data.checks.find((c: Row) => c.check === 'missing_tag').searchFilter).toEqual({ tagGroupIdsUnset: [PROJECTS] });
    expect(JSON.stringify(data)).not.toContain(IDA);
    // Only the job created in or after the period is looked into, for its failed items.
    const itemCalls = fake.calls.filter(c => c.path.endsWith('/items'));
    expect(itemCalls).toHaveLength(1);
    expect(itemCalls[0]!.url.searchParams.get('status')).toBe('failed');
    const jobsCall = fake.calls.find(c => c.path === '/v3/export-jobs')!;
    expect(jobsCall.url.searchParams.getAll('statuses')).toEqual(['failed', 'completed_with_errors']);
    expect(jobsCall.url.searchParams.get('sorting_keys')).toBe('createdAt');
    expect(jobsCall.url.searchParams.get('sorting_order')).toBe('DESC');
    expect(text).toContain('Not ready for export 2026-10-01 to 2026-10-31: 2 of 3 entries not yet exported can be exported, 70.00 DKK; in the way:');
    expect(text).toContain('1 export failed');
    expect(text).not.toContain('not exported');
  });

  it('is exported when every entry is exported, and leaves the tag check out without tag groups', async () => {
    const fake = fakePleo({ entries: [entry(), entry({ family: 'WALLET', receiptIds: [], accountId: ZERO })] });
    const { data, text } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' });
    expect(data.exported).toBe(true);
    expect(data.readyForExport).toBe(true);
    expect(data.exportable).toEqual({ count: 0, total: 0 });
    expect(data.onTheWay).toEqual({ count: 0, total: 0 });
    expect(data.checks.find((c: Row) => c.check === 'missing_tag')).toMatchObject({ checked: false, count: 0 });
    expect(text).toContain('Everything in 2026-10-01 to 2026-10-31 is exported');
  });

  it('is ready for export before anything is exported, when nothing is in the way', async () => {
    const fake = fakePleo({
      entries: [
        entry({ exportStatus: 'NOT_EXPORTED', minors: 12_000 }),
        entry({ exportStatus: 'QUEUED', minors: 3_000 }),
        // Exported already, but without a receipt: still shown, not in the way of the export.
        entry({ receiptIds: [], minors: 500 }),
      ],
    });
    const { data, text } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' });
    expect(data.readyForExport).toBe(true);
    expect(data.exported).toBe(false);
    expect(data.exportable).toEqual({ count: 1, total: 12_000 });
    expect(data.onTheWay).toEqual({ count: 1, total: 3_000 });
    expect(data.checks.find((c: Row) => c.check === 'not_exported').count).toBe(2);
    expect(data.checks.find((c: Row) => c.check === 'missing_receipt').count).toBe(1);
    expect(text).toContain('Ready for export: the 1 entry in 2026-10-01 to 2026-10-31 not yet exported, 120.00 DKK, has nothing in the way.');
    expect(text).toContain('1 more is already on their way in an export job.');
    expect(text).toContain('Already exported, still open: 1 missing receipt.');
  });

  it('counts entries already in an export job as on their way, never as exportable or exported', async () => {
    const fake = fakePleo({
      entries: [
        entry({ exportStatus: 'QUEUED', minors: 1_000 }),
        entry({ exportStatus: 'EXPORTING', minors: 2_000 }),
        entry({ exportStatus: 'CREATED', minors: 4_000 }),
        entry({ exportStatus: 'NOT_CREATED', minors: 8_000 }),
        entry({ exportStatus: 'NOT_EXPORTED', minors: 16_000 }),
        // On its way, but waiting for review: not in the way, because it is already in an export job.
        entry({ exportStatus: 'QUEUED', reviewStatus: 'WAITING_FOR_REVIEWER', minors: 32_000 }),
      ],
    });
    const { data, text } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' });
    expect(data.exportable).toEqual({ count: 2, total: 8_000 + 16_000 });
    expect(data.onTheWay).toEqual({ count: 4, total: 1_000 + 2_000 + 4_000 + 32_000 });
    expect(data.exported).toBe(false);
    expect(data.readyForExport).toBe(true);
    expect(data.checks.find((c: Row) => c.check === 'not_exported').count).toBe(6);
    expect(text).toContain('4 more are already on their way in an export job.');
  });

  it('says nothing is left to export when every entry not yet exported is on its way', async () => {
    const fake = fakePleo({
      entries: [entry(), entry({ exportStatus: 'QUEUED', minors: 1_000 }), entry({ exportStatus: 'EXPORTING', minors: 2_000 })],
    });
    const { data, text } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' });
    expect(data.readyForExport).toBe(true);
    expect(data.exported).toBe(false);
    expect(data.exportable).toEqual({ count: 0, total: 0 });
    expect(data.onTheWay).toEqual({ count: 2, total: 3_000 });
    expect(text).toContain('Nothing left to export 2026-10-01 to 2026-10-31: 2 entries are on their way in an export job.');
    expect(text).not.toContain('Ready for export');
  });

  it('says there are no entries in an empty period, and is neither ready nor exported', async () => {
    const fake = fakePleo({ entries: [] });
    const { data, text } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' });
    expect(data.entries).toBe(0);
    expect(data.complete).toBe(true);
    expect(data.readyForExport).toBeNull();
    expect(data.exported).toBeNull();
    expect(data.exportable).toEqual({ count: 0, total: 0 });
    expect(data.onTheWay).toEqual({ count: 0, total: 0 });
    expect(text).toContain('No entries in 2026-10-01 to 2026-10-31: nothing to export.');
    expect(text).not.toContain('is exported');
  });

  it('is not ready for export while an entry not yet exported waits for review', async () => {
    const fake = fakePleo({
      entries: [
        entry({ exportStatus: 'NOT_EXPORTED', minors: 12_000 }),
        entry({ exportStatus: 'NOT_EXPORTED', reviewStatus: 'WAITING_FOR_REVIEWER', minors: 3_000 }),
      ],
    });
    const { data } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' });
    expect(data.readyForExport).toBe(false);
    expect(data.exported).toBe(false);
    expect(data.exportable).toEqual({ count: 1, total: 12_000 });
  });

  it('stops reading export jobs, newest first, at jobs created before the period', async () => {
    let pages = 0;
    const fake = fakePleo({
      entries: [entry()],
      before: (_method, path) => {
        if (path !== '/v3/export-jobs') return undefined;
        pages += 1;
        // A long list: the second page reaches a job from before the period.
        const job = pages === 1 ? { id: JOB, status: 'failed', createdAt: '2026-11-02T08:00:00Z' } : { id: id('eeeeeeee', 9), status: 'failed', createdAt: '2026-09-01T08:00:00Z' };
        return json({ data: [job], pagination: { hasNextPage: true, endCursor: String(pages) } });
      },
    });
    const { data } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', dateField: 'performedAt' });
    expect(pages).toBe(2);
    expect(fake.calls.filter(c => c.path.endsWith('/items'))).toHaveLength(1);
    expect(data.complete).toBe(true);
    expect(data.exported).toBe(true);
  });

  it('is not ready when it could not read everything', async () => {
    const fake = fakePleo({
      entries: [entry()],
      before: (_method, path) =>
        path === '/v3/export-jobs' ? json({ data: [], pagination: { hasNextPage: true, endCursor: 'X' } }) : undefined,
    });
    const { data } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', dateField: 'performedAt' });
    expect(data.complete).toBe(false);
    expect(data.readyForExport).toBe(false);
    expect(data.exported).toBe(false);
  });
});

describe('review_queue', () => {
  it('is gone: search_accounting_entries with reviewStatus and month_end_status cover it', async () => {
    expect(pleoToolCatalog.map(catalogEntry => catalogEntry.name)).not.toContain('review_queue');
    const fake = fakePleo({});
    const result = await fake.gateway.callTool('review_queue', { companyId: COMPANY });
    expect(result.isError).toBe(true);
    expect(fake.calls).toEqual([]);
  });
});

describe('fixed answer form', () => {
  it('declares an output schema for the summaries in the catalog', () => {
    const withSchema = pleoToolCatalog.filter(entry => entry.outputSchema).map(entry => entry.name);
    expect(withSchema).toEqual([
      'search_accounting_entries',
      'expense_summary',
      'expense_summary_by_employee',
      'expenses_missing_receipts',
      'month_end_status',
      // Changes in batch answer in a fixed form too: counts and one outcome per row.
      'create_vendors',
      'update_vendors',
      'create_tags',
      'update_tags',
      'attach_receipts',
    ]);
    expect(pleoToolCatalog.find(e => e.name === 'month_end_status')!.outputSchema).toMatchObject({
      type: 'object',
      required: expect.arrayContaining(['period', 'readyForExport', 'exported', 'exportable', 'checks', 'complete']),
    });
  });

  it('answers over MCP with structuredContent that the output schema accepts', async () => {
    const { fetchImpl } = fakePleo({
      entries: [entry({ receiptIds: [], taxCodeId: VAT_FULL, tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] }), entry({ reviewStatus: 'WAITING_FOR_REVIEWER' })],
    });
    const server = createServer({ client: new PleoClient({ apiKey: KEY, baseUrl: BASE, fetchImpl, credentialEnv: {} }) });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
    const listed = await mcp.listTools();
    const names = ['pleo_search_accounting_entries', 'pleo_expense_summary', 'pleo_expense_summary_by_employee', 'pleo_expenses_missing_receipts', 'pleo_month_end_status'];
    expect(listed.tools.map(t => t.name)).not.toContain('pleo_review_queue');
    for (const name of names) expect(listed.tools.find(t => t.name === name)?.outputSchema, name).toBeDefined();
    const asks: Array<[string, Record<string, unknown>]> = [
      ['pleo_search_accounting_entries', { companyId: COMPANY }],
      ['pleo_search_accounting_entries', { companyId: COMPANY, withNames: true }],
      ['pleo_expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['account', 'month'] }],
      ['pleo_expense_summary_by_employee', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' }],
      ['pleo_expenses_missing_receipts', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' }],
      ['pleo_month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' }],
    ];
    for (const [name, args] of asks) {
      const result = await mcp.callTool({ name, arguments: args });
      expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBeFalsy();
      expect(result.structuredContent, name).toBeDefined();
      const textBlock = (result.content as Array<{ text: string }>)[0]!.text;
      expect(JSON.parse(textBlock.slice(textBlock.indexOf('\n\n') + 2))).toEqual(result.structuredContent);
    }
    await mcp.close();
  });

  it('writes amounts for people with the currency\'s own decimals', () => {
    expect(humanAmount(1_234_550, 'DKK')).toBe('12,345.50 DKK');
    expect(humanAmount(1_500, 'ISK')).toBe('1,500 ISK');
    expect(humanAmount(-250, 'EUR')).toBe('-2.50 EUR');
  });
});
